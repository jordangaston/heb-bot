# Order History DB — WI-1: Persistence layer (schema, zod domain, client, `saveOrders`)

## Background

We are adding state in SQLite so the shopping flow can eventually prefer products we have already
bought. This is milestone 1 of the [order-history-db design](order-history-db-design.md), split
into three work items; this is the first and the foundation for the other two.

Today `fetchOrderHistory(ctx)` (`src/agent/orders.ts`) scrapes orders into `OrderRecord[]` (with
`OrderItem[]` and `ProductDetails`), and nothing is persisted. This work item introduces the
database layer: the Drizzle schema, zod domain schemas that map the raw scrape into validated
domain objects, a libSQL client with migrations, and an idempotent `saveOrders` write. It does
**not** change the scraper or the CLI — those are WI-2 and WI-3.

Key existing facts a developer needs:
- The project is ESM TypeScript run via `tsx`; tests run on `vitest` (`src/pantry.test.ts`,
  `src/selectProduct.test.ts` are the existing pattern). `zod` is already a dependency and is the
  codebase's validate-before-trust tool (`src/normalizeIngredients.ts`, `src/selectProduct.ts`).
- Raw scrape shapes to map from live in `src/agent/orders.ts`: `OrderRecord`, `OrderItem`,
  `ProductDetails`, `Nutrient`. Money is printed text (`total: "$176.79"`, `price: "$3.42"`);
  dates are printed text (`date: "Jul 22, 2026, 3:30–4:00pm"`).
- `productIdFromUrl(url)` in `src/agent/productCache.ts` already extracts the HEB numeric product
  id from a product URL — reuse it, do not reimplement.

Per the design's decisions: money is stored as integer **minor units** plus an ISO-4217
`currency` (on the order, since an order is single-currency); `ingredients`/`allergens` stay
freeform `text` and only `nutrition` is a JSON blob; persistence is idempotent (upsert parents,
delete-replace an order's items in one transaction).

## Objective

Build `src/db/` — Drizzle schema, zod domain schemas with a `parseOrders` mapping, a `openDb()`
client that applies migrations, and `saveOrders(db, orders)` — plus the shared `parseOrderDate`
util, wired through with unit and integration tests. After this work item, given an
`OrderRecord[]` in memory a developer can parse, validate, and idempotently persist it to a local
SQLite database; the scraper and CLI are untouched.

## Acceptance Criteria

1. **Dependencies installed.** `drizzle-orm` and `@libsql/client` are runtime deps; `drizzle-kit`
   is a dev dep. `npm run typecheck` passes.
2. **`parseMoney`** maps `"$176.79"` → `{ amountCents: 17679, currency: "USD" }` and `"$3.42"` →
   `{ amountCents: 342, currency: "USD" }`; returns `undefined` for missing or unparseable input
   (never `0`). Cents come from rounding, so `"$3.42"` is exactly `342`, not `341`.
3. **`parseOrderDate`** (`src/parseOrderDate.ts`) parses the leading date of
   `"Jul 22, 2026, 3:30–4:00pm"` to a `Date`; returns `undefined` for input with no parseable date.
4. **`parseOrders(records)`** maps `OrderRecord[]` → domain `Order[]`: money strings become
   `Money`, `date` becomes `orderedAt` (best effort) with the raw `date` retained, and each item's
   `details` becomes a `Product`. The result is validated with `OrderSchema`; a record that
   violates the schema throws rather than persisting bad data.
5. **`openDb()`** against a fresh `file::memory:` (or a temp file) URL returns a Drizzle db whose
   `products`, `orders`, `order_items` tables and the `idx_order_items_order` index exist (created
   by `migrate()`).
6. **`saveOrders(db, orders)` is idempotent.** Persisting the same `Order[]` twice yields identical
   row counts in all three tables. Re-persisting an order whose item line changed (price differs,
   a line removed) reconciles to the new state — no duplicate or stale rows — and updates changed
   `orders`/`products` columns in place.
7. **Money round-trips.** An order persisted with `total { amountCents: 17679, currency: "USD" }`
   reads back from the DB as the same `Money`; an item's `price` reads back from `price_cents`
   plus the order's `currency`.
8. **Tests green.** `npm test` and `npm run typecheck` both pass.

## Test Cases

### Test Case 1: Money parsing (AC-2)

**Preconditions:** `src/db/domain.ts` exports `parseMoney`.

**Steps:** Unit test (`src/db/domain.test.ts`) calling `parseMoney` with `"$176.79"`, `"$3.42"`,
`"$1,234.50"`, `""`, `undefined`, and `"free"`.

**Expected Outcomes:** `17679`/`342`/`123450` cents with `currency: "USD"`; `undefined` for the
last three. No case returns `0` for absent money.

### Test Case 2: Date parsing (AC-3)

**Preconditions:** `src/parseOrderDate.ts` exports `parseOrderDate`.

**Steps:** Unit test with `"Jul 22, 2026, 3:30–4:00pm"`, `"Jul 22, 2026"`, `""`, and `"pending"`.

**Expected Outcomes:** The first two return a `Date` at Jul 22 2026; the last two return
`undefined`.

### Test Case 3: `parseOrders` validation (AC-4)

**Preconditions:** `parseOrders` and the zod schemas exist.

**Steps:** Build an `OrderRecord[]` fixture (one order, two items, one item carrying `details`);
call `parseOrders`. Then call it on a record with a non-URL `detailUrl`.

**Expected Outcomes:** The valid fixture returns an `Order[]` with `total: Money`, `orderedAt: Date`,
raw `date` retained, and the detailed item carrying a `Product`. The invalid record throws a zod
validation error.

### Test Case 4: Migrations create the schema (AC-5)

**Preconditions:** `openDb()` and a `createTestDb()` helper exist; migrations generated into
`drizzle/`.

**Steps:** Integration test that calls `createTestDb()` against an in-memory url, then queries
`sqlite_master` for the three table names and the index.

**Expected Outcomes:** All three tables and `idx_order_items_order` are present.

### Test Case 5: Idempotent persistence (AC-6)

**Preconditions:** In-memory db from `createTestDb()`; an `Order[]` fixture.

**Steps:** Call `saveOrders(db, orders)` twice; count rows in each table. Then mutate one order
(remove an item, change another item's `price`), call `saveOrders` a third time, and re-count.

**Expected Outcomes:** Counts after the second call equal counts after the first. After the mutated
third call, the order's item rows reflect the new set exactly (removed line gone, changed price
updated); no duplicate `orders`/`products` rows.

### Test Case 6: Money round-trip (AC-7)

**Preconditions:** In-memory db; an order with a known `total` and item `price`.

**Steps:** `saveOrders`, then read the `orders` and `order_items` rows back and reconstruct `Money`.

**Expected Outcomes:** `total_cents`/`currency` and `price_cents` + order `currency` reconstruct the
original `Money` values exactly.

## Test Run

_To be filled in during execution: commands run, output, pass/fail per test case._

## Deployment Strategy

Direct commit to the feature branch — this is a local developer tool with no running service. The
schema migration is additive (new tables only), so it is backwards-compatible: existing commands
that never touch `src/db/` are unaffected. The generated migration SQL under `drizzle/` is
committed. `.gitignore` gains `.heb-cache/heb.db*` so the local database file is never committed.

## Production Verification

"Production" here is a local run against the developer's machine.

### Production Verification 1: Fresh database is created and migrated

**Preconditions:** No `.heb-cache/heb.db` present.

**Steps:** From a small script or REPL, call `openDb()` then `saveOrders(db, fixtureOrders)` with a
hand-built `Order[]`. Inspect `.heb-cache/heb.db` with `sqlite3` (or a follow-up `openDb` read).

**Expected Outcomes:** The file exists, the three tables are populated, money columns hold integer
cents, and a second `saveOrders` of the same fixture leaves row counts unchanged.

## Production Verification Run

_To be filled in during execution._
