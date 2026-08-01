---
title: Order History in SQLite — Technical Design
type: design
feature: order-history-db
milestone: 1 (state — persist orders)
status: proposed
created: 2026-07-31
updated: 2026-07-31
related:
  - src/agent/orders.ts
  - src/orders.ts
---

# Order History in SQLite — Technical Design

# Reviews

| Reviewer | Status | Feedback |
|---|---|---|
| Jordan Gaston | in_progress | v3: 90-day window; money in minor units + currency; dropped purchase stats; `saveOrders`; zod domain schemas; durable execution deferred |

---

## Summary

Persist the account's scraped H-E-B orders into a local SQLite database (libSQL, queried through
Drizzle ORM). This is the first slice of "state in SQLite." Eventually the shopping flow will
prefer products we have already bought; **this milestone only persists the orders** — the
preference query is explicitly deferred (see §Decisions).

Today `fetchOrderHistory(ctx)` scrapes the full history — orders, their items, and each product's
details — and the `orders` CLI prints it as JSON to stdout (product details are cached to
`.heb-cache/products.json`). Nothing is queryable. This design adds:

1. **A bounded scrape** — only the **last 90 days** of orders (the expensive part is per-item /
   per-product enrichment; the window keeps it small).
2. **Zod domain schemas** (`Order`, `OrderItem`, `Product`, `Money`) as the source of truth for the
   shapes we persist, and a mapping that parses the raw scrape (printed money strings, printed
   dates) into validated domain objects.
3. **Three Drizzle tables** — `orders`, `order_items`, `products`.
4. **`saveOrders(db, orders)`** — an idempotent write (a re-scrape must not duplicate).
5. Wiring the `orders` CLI to persist after scraping.

**Out of scope (later milestones):** querying purchase preference; using it inside `selectProduct`;
a durable-execution framework (DBOS / OpenWorkflow) for crash-resumable enrichment — deliberately
deferred while these stay small local tools (see §Decisions).

## Use cases covered

- **F-01 — Persist recent orders.** Scrape the last 90 days of orders, validate them, and write
  every order, item, and product into SQLite, idempotently.
- **O-01 — Provide a migrated database.** Open the libSQL database and apply pending migrations
  before first use.

---

# Use Case Implementations

## Persist Orders — Implements F-01

~~~mermaid
sequenceDiagram
    participant CLI as orders CLI
    participant Scraper as fetchOrderHistory
    participant Map as parseOrders (zod)
    participant DB as openDb / migrator
    participant Store as saveOrders
    participant SQLite as SQLite (libSQL)

    rect rgb(238, 244, 246)
    note over CLI,Scraper: Scrape — last 90 days only
    CLI->>Scraper: fetchOrderHistory(ctx)
    note over Scraper: walk pages newest-first;<br/>stop once an order is older than the 90-day cutoff
    Scraper-->>CLI: OrderRecord[] (windowed; raw money/dates)
    end

    rect rgb(245, 240, 230)
    note over CLI,Map: Map + validate
    CLI->>Map: parseOrders(records)
    note over Map: "$176.79" -> { amountCents: 17679, currency: "USD" }<br/>printed date -> orderedAt (best effort)
    Map-->>CLI: Order[] (zod-validated domain)
    end

    rect rgb(227, 239, 236)
    note over CLI,SQLite: Open + migrate (O-01), then persist
    CLI->>DB: openDb()
    DB->>SQLite: migrate(db, ./drizzle)
    CLI->>Store: saveOrders(db, orders)
    loop per order (one transaction)
        Store->>SQLite: upsert products (item details)
        Store->>SQLite: upsert order (by detail_url)
        Store->>SQLite: delete + insert order_items
    end
    Store-->>CLI: SaveSummary { orders, items, products }
    note over CLI: log counts to stderr; still print JSON to stdout
    end
~~~

Idempotency (F-01's guarantee): the scrape always returns the *whole* history, so a persist must
converge, not accumulate. Orders and products are **upserted** by their natural keys
(`detail_url`, `product_id`); an order's items are **deleted and re-inserted** inside the same
transaction, so a changed or removed line reconciles rather than duplicating.

---

# Entities

Domain objects are defined by zod schemas; the classes below are their `z.infer` shapes.

~~~mermaid
classDiagram
    class Money {
        +int amountCents
        +string currency
    }
    class Order {
        +string detailUrl
        +string orderId
        +string date
        +Date orderedAt
        +string status
        +Money total
        +int itemCount
        +string fulfillment
    }
    class OrderItem {
        +string productUrl
        +string productId
        +string name
        +number quantity
        +Money price
    }
    class Product {
        +string productId
        +string productUrl
        +string name
        +string brand
        +string size
        +string description
        +string ingredients
        +string allergens
        +Nutrition nutrition
    }

    Order "1" --> "*" OrderItem : contains
    Order "1" --> "1" Money : total
    OrderItem "1" --> "0..1" Money : price
    OrderItem "*" --> "0..1" Product : refers to
~~~

`Money` is the one new value object. **Invariant:** every `Money` within an order shares the
order's `currency`, so the database stores `currency` once (on `orders`) and amounts as integer
minor units on `orders` and `order_items`; the read path reconstructs each `Money` from the
order's currency. `Order`, `OrderItem`, and `Product` mirror today's `OrderRecord` / `OrderItem` /
`ProductDetails`, with money strings replaced by `Money`.

---

# Tables

## products

Product reference data (mirrors `ProductDetails`). One row per unique H-E-B product.

| Column Name | Type | Constraints | Notes |
|---|---|---|---|
| product_id | text | pk | HEB trailing numeric id (matches `productKey`) |
| product_url | text | not null | Absolute product URL |
| name | text | | |
| brand | text | | |
| size | text | | |
| description | text | | |
| ingredients | text | | Freeform text as printed — **not** JSON (see §Decisions) |
| allergens | text | | Freeform text as printed — **not** JSON |
| nutrition | text | | JSON blob — the one structured field (`text({ mode: 'json' })`) |
| updated_at | integer | not null | Unix timestamp; last upsert |

## orders

One row per scraped order. Natural key is `detail_url` (the one field `OrderRecord` guarantees).

| Column Name | Type | Constraints | Notes |
|---|---|---|---|
| detail_url | text | pk | Always present on `OrderRecord` |
| order_id | text | | Derived from the detail link when it carries one |
| date | text | | Raw as printed ("Jul 22, 2026, 3:30–4:00pm") |
| ordered_at | integer | | Best-effort parsed Unix timestamp; nullable (Q-01) |
| status | text | | Fulfilment status ("Picked up", "Delivered") |
| total_cents | integer | | Order total in **minor units** (cents); nullable |
| currency | text | | ISO-4217 code ("USD"); the order's single currency; nullable |
| item_count | integer | | |
| fulfillment | text | | Raw fulfilment header — method + store as printed ("Curbside at Parmer and Mopac H-E-B"); see Q-03 |
| scraped_at | integer | not null | Unix timestamp of the persisting run |

## order_items

One row per item line within an order. Money is minor units; currency is the parent order's.

| Column Name | Type | Constraints | Notes |
|---|---|---|---|
| id | integer | pk, autoincrement | Surrogate; rows are delete-replaced per order |
| order_detail_url | text | not null, fk | References `orders.detail_url` |
| product_url | text | not null | Always present on `OrderItem` |
| product_id | text | fk | References `products.product_id`; null when the URL has no numeric id |
| name | text | | |
| quantity | real | | Fractional for weighed items |
| price_cents | integer | | Per-item price in **minor units** (cents); currency from the parent order; nullable |

## Indices

| Name | Table | Columns | Unique | Purpose |
|---|---|---|---|---|
| idx_order_items_order | order_items | order_detail_url | no | Delete-replace an order's items on re-persist |

No `product_id` index yet — the purchase-preference query that would need it is deferred. Add it
with that milestone.

---

# Modules

Free functions in the codebase's style (`fetchOrderHistory`, `fetchCart`), not a repository class.

~~~mermaid
flowchart LR
    A[fetchOrderHistory] -->|OrderRecord array| B[parseOrders / zod]
    B -->|Order array| C[saveOrders]
    C -->|rows| D[(SQLite / libSQL)]
    E[openDb] -->|migrated Db| C
~~~

Suggested files:

- `src/db/schema.ts` — the three Drizzle tables.
- `src/db/domain.ts` — zod schemas (`MoneySchema`, `OrderSchema`, `OrderItemSchema`,
  `ProductSchema`), their inferred types, and the mapping `parseOrders(records: OrderRecord[]):
  Order[]` (parses money/date, then `OrderSchema.parse`).
- `src/db/client.ts` — `openDb()`: build the libSQL client, run `migrate()`, return the Drizzle db.
- `src/db/orderStore.ts` — `saveOrders(db, orders: Order[]): SaveSummary`.
- `drizzle.config.ts` (repo root) + `drizzle/` (committed migration SQL).
- Modified: `src/agent/orders.ts` — bound `collectOrderList` to the last 90 days (parse the
  listing date; stop paging past the cutoff). `src/orders.ts` — persist after scraping.
  `.gitignore` — add `.heb-cache/heb.db*`.

### Zod domain schemas (source of truth)

```ts
// src/db/domain.ts
import { z } from 'zod';

export const MoneySchema = z.object({
  amountCents: z.number().int(),
  currency: z.string().length(3), // ISO 4217, e.g. "USD"
});

export const OrderItemSchema = z.object({
  productUrl: z.string().url(),
  productId: z.string().optional(),
  name: z.string().optional(),
  quantity: z.number().optional(),
  price: MoneySchema.optional(),
});

export const OrderSchema = z.object({
  detailUrl: z.string().url(),
  orderId: z.string().optional(),
  date: z.string().optional(),
  orderedAt: z.date().optional(),
  status: z.string().optional(),
  total: MoneySchema.optional(),
  itemCount: z.number().int().optional(),
  fulfillment: z.string().optional(),
  items: z.array(OrderItemSchema),
});

export type Money = z.infer<typeof MoneySchema>;
export type Order = z.infer<typeof OrderSchema>;
export type OrderItem = z.infer<typeof OrderItemSchema>;
```

`parseOrders` maps each raw `OrderRecord` into an `Order`: `parseMoney("$176.79")` →
`{ amountCents: 17679, currency: "USD" }` (the `$` fixes USD), best-effort date parse → `orderedAt`,
then `OrderSchema.parse(...)` so a bad shape throws before it reaches the database — matching the
codebase's zod-validate-before-trust stance (`normalizeIngredients`, `selectProduct`).

### Verified API sketch — client & schema

```ts
// src/db/client.ts
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as schema from './schema.js';

const url = process.env.DATABASE_URL ?? 'file:.heb-cache/heb.db';
const authToken = process.env.DATABASE_AUTH_TOKEN; // remote Turso only

export async function openDb() {
  const db = drizzle({ connection: { url, authToken }, schema });
  await migrate(db, { migrationsFolder: './drizzle' });
  return db;
}
```

```ts
// src/db/schema.ts (excerpt — money as integer minor units, currency on the order)
import { sqliteTable, integer, text, real, index } from 'drizzle-orm/sqlite-core';

export const orders = sqliteTable('orders', {
  detailUrl: text('detail_url').primaryKey(),
  orderId: text('order_id'),
  date: text('date'),
  orderedAt: integer('ordered_at', { mode: 'timestamp' }),
  status: text('status'),
  totalCents: integer('total_cents'),
  currency: text('currency'),
  itemCount: integer('item_count'),
  fulfillment: text('fulfillment'),
  scrapedAt: integer('scraped_at', { mode: 'timestamp' }).notNull(),
});

export const orderItems = sqliteTable('order_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderDetailUrl: text('order_detail_url').notNull().references(() => orders.detailUrl),
  productUrl: text('product_url').notNull(),
  productId: text('product_id').references(() => products.productId),
  name: text('name'),
  quantity: real('quantity'),
  priceCents: integer('price_cents'),
}, (t) => ({ byOrder: index('idx_order_items_order').on(t.orderDetailUrl) }));
```

`saveOrders` wraps the per-order work in `db.transaction(...)`, using `.onConflictDoUpdate(...)` for
the `orders`/`products` upserts and `delete + insert` for the item lines.

---

# APIs

None. A library layer plus a CLI side effect — no HTTP endpoints. The only cross-module contracts
are `parseOrders`, `saveOrders`, and `openDb` in **Modules**.

---

# Testing

## Coverage

| Use Case | Type | Unit | Integration | E2E |
|---|---|---|---|---|
| F-01: Persist orders | Flow | x | x | |
| O-01: Provide a migrated database | Op | | x | |

## Approach

- **Unit — `parseOrders` / `parseMoney`:** `"$176.79"` → `17679` + `"USD"`; `"$3.42"` → `342`;
  missing/garbled money → `undefined` (not `0`); date parse best-effort → `orderedAt` or
  `undefined`; a malformed record fails `OrderSchema.parse` (throws). No database.
- **Integration (in-memory libSQL `:memory:`, real migrations, no stubs):**
  - **Idempotency (F-01):** `saveOrders` twice over the same `Order[]` → identical row counts in
    all three tables; a mutated line reconciles rather than duplicating.
  - **Upsert:** re-persisting a product/order with a changed field updates the existing row.
  - **Money round-trip:** `total_cents` + `currency` read back to the same `Money`.
  - **O-01:** `openDb()` against a fresh url creates all tables.
- **E2E:** manual `npm run orders` against a logged-in session — scrapes, persists, logs non-zero
  counts; a second run leaves counts unchanged.

## Test infrastructure

`createTestDb()` — build an in-memory libSQL Drizzle db and run `migrate()`; the only new tooling.

---

# Deployment

## Migrations

| Order | Type | Description | Backwards-Compatible |
|---|---|---|---|
| 1 | schema | Create `products`, `orders`, `order_items` + index | yes (new tables only) |

Generated with `npx drizzle-kit generate` (SQL committed to `drizzle/`), applied by `openDb()` via
`migrate()` on startup — fine for a single-user local database.

## Rollback Plan

New tables are additive; old code runs unchanged. To reset in development, delete
`.heb-cache/heb.db`; the next run re-creates and re-persists from a fresh scrape.

---

# Monitoring

Local CLI, not a service — no metrics pipeline. Observability is the existing stderr logging in
`orders.ts`.

| Field | Level | Reason |
|---|---|---|
| persisted order / item / product counts | info (stderr) | Confirms F-01 wrote what the scrape found |
| `saveOrders` / `parseOrders` failure detail | error (stderr) | A failed persist or parse must be visible, not silent |

stdout stays reserved for the JSON array so `npm run orders > orders.json` keeps working.

---

# Decisions

## Money: integer minor units + an explicit currency

**Framework:** Direct criterion — correctness of money arithmetic.

Store amounts as integer **minor units** (`total_cents`, `price_cents`) with an ISO-4217
`currency`, not the printed `"$176.79"` string and not a float. Integers avoid binary-float
rounding error; an explicit currency makes the amount self-describing rather than assuming dollars.
Because an order is single-currency, `currency` lives once on `orders`; the domain `Money` value
object still carries it, reconstructed on read.

**Rejected —** *printed string:* not arithmetic-usable, re-parsed at every read. *float dollars:*
`0.1 + 0.2` rounding class of bug in money.

## Scrape bounded to the last 90 days

**Framework:** Direct criterion — cost of enrichment.

The scrape's cost is dominated by per-item and per-product enrichment (order-detail pages and
~1k unique product-page navigations across full history). Bounding to 90 days collapses that to a
handful of orders, and `productCache` already reuses product details across runs. `collectOrderList`
walks pages newest-first and **stops once it sees an order older than the cutoff**; a boundary page
is filtered to the in-window orders. An order whose date won't parse is **kept** (never a premature
stop), so the window can only ever include more, never silently drop recent orders.

**Rejected —** *whole history:* pays the full ~1k-navigation cost every run for data we don't use
yet. *fixed page count:* pages aren't days — a page cap under/over-shoots the real 90-day boundary.

## Durable execution: deferred (kept out of scope)

**Framework:** Direct criterion — match machinery to the stage (early, small, single-user, local).

Crash-resumable enrichment is real value, but every option is heavier than this milestone warrants
right now. With the 90-day window a failed run is cheap to just re-run, and `productCache` already
makes product fetches resume across runs. So we ship no durability framework now and revisit when
these tools stop being small.

**Recorded for when we revisit (research done):**
- **OpenWorkflow** — TypeScript-native; **SQLite backend** (`openworkflow/sqlite`, via `node:sqlite`
  on Node ≥ 22.5 or `bun:sqlite`); `defineWorkflow()` + `step.run()`; single-worker is fine for us.
  The natural fit — composes with our local SQLite choice, no new server.
- **DBOS Transact** — durable workflows, but the **TypeScript** library requires **Postgres** (its
  SQLite system store is Python-only). A second database for bookkeeping; rejected for a TS,
  local-first tool.
- **Homegrown SQLite checkpoint** — a nullable `enriched_at` per order/item and a resumable
  "`WHERE enriched_at IS NULL`" pass. Lightest of all; the fallback if we want *some* resume without
  a dependency.

**Rejected (for now) —** *adopt OpenWorkflow / DBOS this milestone:* architecture ahead of need.

## Purchase preference: deferred, not built now

**Framework:** Direct criterion — milestone scope.

This milestone persists orders only. No `getPurchaseStats`, no `product_id` index, no
`selectProduct` change. The schema keeps `order_items.product_id` (cheap, natural) so the later
preference query is a pure read against existing data — the seam is left free without building
machinery we don't yet need.

**Rejected —** *build the stats read now:* speculative; the consumer isn't being written this
milestone, and its exact signal (count vs quantity-weighted vs recency) is still open (Q-02).

## `ingredients` / `allergens` stay `text`, only `nutrition` is JSON

**Framework:** Direct criterion — model the data as it actually is.

`nutrition` is a structured object (serving size, servings, an array of nutrient rows), so it
serializes as a JSON blob. `ingredients` and `allergens` are each a single freeform string as
printed; there is no reliable structure to model, so `text` is the honest type.

**Rejected —** *JSON for all three (for symmetry):* would wrap plain strings in JSON that buys
nothing; parsing an ingredient statement into a clean list is itself an LLM-grade job, out of scope.

## Storage engine: local libSQL file now, Turso-swappable by env

**Framework:** Direct criterion — local-first fit for an early single-user project.

libSQL uses one client for a `file:` URL locally and a Turso `url` + `authToken` remotely, so
`DATABASE_URL` / `DATABASE_AUTH_TOKEN` select the target with no code change. v1 defaults to
`file:.heb-cache/heb.db`.

**Rejected —** *Turso remote now:* no multi-device need; adds account/secrets/network for zero
present benefit. *better-sqlite3 + raw SQL:* loses Drizzle's typed schema and generated migrations.

## Idempotency: upsert parents, delete-replace children in a transaction

**Framework:** Direct criterion — the scrape returns the full history every run, so persistence
must converge.

Upsert `orders`/`products` by natural key; delete-and-reinsert each order's `order_items` in one
transaction, reconciling removed/changed lines a per-line upsert would leave stale.

**Rejected —** *append-only inserts:* duplicates the whole history on every re-scrape.

### Documentation
- https://orm.drizzle.team/docs/connect-turso
- https://orm.drizzle.team/docs/migrations

---

# Open Questions

| ID | Question | Status | Leaning |
|---|---|---|---|
| Q-01 | Parse the printed order `date` into `ordered_at`? | resolved | **Yes** — the 90-day window requires parsing the listing date, so `ordered_at` is populated from that best-effort parse; `date` is still stored raw. Unparseable dates are kept (never a premature stop). |
| Q-02 | When preference lands (later), weight by line count, `quantity`, or recency? | open | Decide with the `selectProduct` change, not here. |
| Q-03 | Parse `fulfillment` into `method` (curbside/pickup/delivery) + `store`, or keep the raw header? | open | Keep raw for v1; the split is fuzzy and unused so far. |
| Q-04 | Fold `.heb-cache/products.json` (scrape-time fetch dedup) into the `products` table as one source, or keep both? | open | v1 keeps both — JSON is the scrape's fetch-dedup; the table is the store. |
| Q-05 | Make the 90-day window configurable (env / flag), or hard-code the constant? | open | Hard-code a `WINDOW_DAYS = 90` constant for v1; promote to env only if a run needs a different window. |

---

# Appendix A — Changelog

| Date | Author | Change |
|---|---|---|
| 2026-07-31 | Jordan Gaston | Initial draft |
| 2026-07-31 | Jordan Gaston | v2 — money as minor units + currency; dropped purchase stats (deferred); `saveOrders` free function; zod domain schemas; `ingredients`/`allergens` stay text; clarified `fulfillment` |
| 2026-07-31 | Jordan Gaston | v3 — bound the scrape to the last 90 days (Q-01 resolved: parse listing date); durable execution (DBOS / OpenWorkflow) deferred out of scope, research recorded |
</content>
