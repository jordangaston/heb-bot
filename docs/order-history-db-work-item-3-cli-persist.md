# Order History DB — WI-3: Persist scraped orders from the `orders` CLI

## Background

WI-1 built the persistence layer (`parseOrders`, `openDb`, `saveOrders`) and WI-2 bounded the
scrape to the last 90 days. This work item wires them into the existing `orders` command so a run
actually writes to the database. It is the thin glue that turns the two prior work items into a
usable end-to-end command, and it is the last work item of milestone 1 of the
[order-history-db design](order-history-db-design.md).

Current behaviour (`src/orders.ts`): the CLI launches a session, calls `fetchOrderHistory(ctx)`,
and writes the resulting `OrderRecord[]` as a JSON array to **stdout**; all progress goes to
stderr so the JSON stays pipeable (`npm run orders > orders.json`). Nothing is persisted.

## Objective

After scraping, parse and persist the orders, then keep the existing JSON-to-stdout behaviour.
Concretely: `fetchOrderHistory` → `parseOrders` → `openDb` → `saveOrders`, log the persisted counts
to stderr, and still print the raw `OrderRecord[]` JSON to stdout. A failed parse or persist must
surface (non-zero exit), not be swallowed.

## Acceptance Criteria

1. **Persists on run.** `npm run orders` writes orders, items, and products to
   `.heb-cache/heb.db` via `saveOrders`, in addition to printing JSON.
2. **stdout unchanged.** stdout still carries only the `OrderRecord[]` JSON array, so
   `npm run orders > orders.json` produces the same parseable output as before. The persisted
   counts (`SaveSummary`) are logged to **stderr**.
3. **Idempotent re-run.** Running the command twice against the same account leaves the database
   row counts unchanged (guaranteed by WI-1's `saveOrders`; verified here end-to-end).
4. **Failures surface.** A parse or persist error is logged to stderr and exits non-zero; it does
   not silently print JSON as if it succeeded. Login failure keeps its current non-zero-exit
   behaviour.
5. **Glue is covered.** The parse-and-persist step is extracted into a small function that an
   integration test drives with a fixture `OrderRecord[]` against an in-memory db (no browser).
6. **Tests green.** `npm test` and `npm run typecheck` both pass.

## Test Cases

### Test Case 1: Parse-and-persist glue (AC-1, AC-5)

**Preconditions:** WI-1 merged. The persist step is a function such as
`persistOrders(records: OrderRecord[]): Promise<SaveSummary>` (or one taking an injected db) so it
can run without a browser.

**Steps:** Integration test builds a fixture `OrderRecord[]`, opens an in-memory db, runs the
glue, and reads the tables back.

**Expected Outcomes:** Rows for the orders/items/products exist; the returned `SaveSummary` counts
match the fixture; a second run leaves counts unchanged.

### Test Case 2: Malformed scrape surfaces (AC-4)

**Preconditions:** As above.

**Steps:** Drive the glue with a record that fails `OrderSchema` (e.g. non-URL `detailUrl`).

**Expected Outcomes:** The call rejects; the CLI path turns that into a stderr error and a
non-zero exit (asserted at the function boundary, since the CLI `main` exits the process).

### Test Case 3: stdout stays pure JSON (AC-2)

**Preconditions:** The CLI can be exercised with a stubbed `fetchOrderHistory` returning a fixture,
or verified manually.

**Steps:** Capture stdout of a run whose scrape is stubbed to a fixture; parse stdout as JSON.

**Expected Outcomes:** stdout parses cleanly to the `OrderRecord[]` fixture; the persisted-count
log lines appear only on stderr.

## Test Run

_To be filled in during execution._

## Deployment Strategy

Direct commit to the feature branch. Behavioural change to one local command; additive (it now also
persists). Rollback is reverting the commit; the database file is disposable
(`rm .heb-cache/heb.db`).

## Production Verification

### Production Verification 1: End-to-end persist against a live account

**Preconditions:** A logged-in session; `.heb-cache/heb.db` deleted for a clean first run.

**Steps:** Run `npm run orders > orders.json`. Note the stderr persisted counts. Inspect
`.heb-cache/heb.db` (via `sqlite3` or a `openDb` read) for order/item/product rows. Run the command
a second time and compare row counts.

**Expected Outcomes:** First run: `orders.json` is valid JSON of the last ~90 days; the database
holds matching rows with money as integer cents. Second run: identical row counts (idempotent).
stderr shows the persisted counts; stdout is pure JSON both times.

## Production Verification Run

_To be filled in during execution._
