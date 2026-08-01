# Order History DB — WI-2: Bound the scrape to the last 90 days

## Background

Milestone 1 of the [order-history-db design](order-history-db-design.md) persists recent orders.
The scrape's cost is dominated by enrichment — every order's detail page and every unique
product's page (~1k navigations across full history). We only need recent orders, so bounding the
scrape to the **last 90 days** collapses that cost to a handful of orders. This is WI-2; it depends
on WI-1 only for the shared `parseOrderDate` util.

Current behaviour (`src/agent/orders.ts`): `collectOrderList(page)` walks order-history pages
newest-first (`?page=N`), stopping when a page yields no new orders or at the `MAX_PAGES` cap, then
`enrichOrdersWithItems` and `enrichItemsWithProductDetails` run over **all** collected orders. Each
order card exposes its date via the `orderDetailsDate` QA hook, already read into
`OrderRecord.date` (e.g. `"Jul 22, 2026, 3:30–4:00pm"`).

Because enrichment runs over whatever `collectOrderList` returns, bounding the list is enough — no
change to the enrichment passes is needed.

## Objective

Bound `collectOrderList` to orders from the last 90 days: parse each order's date, keep only
in-window orders, and stop paging once the list crosses the cutoff. Orders whose date will not
parse are kept (never a premature stop), so the window can only over-include, never silently drop a
recent order. Extract the window decision into a pure, unit-testable helper.

## Acceptance Criteria

1. **Window constant.** `src/agent/orders.ts` defines `WINDOW_DAYS = 90`; the cutoff is
   `now − WINDOW_DAYS`.
2. **Pure partition helper.** A pure function — `partitionByWindow(pageOrders, cutoff)` → `{ keep,
   reachedCutoff }` — keeps orders whose parsed date is on/after `cutoff` **or** whose date does
   not parse, and reports `reachedCutoff = true` when any order has a parsed date strictly before
   `cutoff`. It uses `parseOrderDate` (from WI-1).
3. **Early stop.** `collectOrderList` accumulates `keep` from each page and stops paging after the
   first page where `reachedCutoff` is true (still deduping by `detailUrl`, still backstopped by
   `MAX_PAGES`).
4. **Only in-window orders enriched.** The orders returned from `collectOrderList` — and therefore
   the orders enriched and returned by `fetchOrderHistory` — contain no order with a parsed date
   before the cutoff.
5. **Unparseable dates retained.** An order whose `date` does not parse is present in the result
   and does not by itself stop paging.
6. **Tests green.** `npm test` and `npm run typecheck` both pass.

## Test Cases

### Test Case 1: `partitionByWindow` keeps in-window and flags the cutoff (AC-2)

**Preconditions:** `partitionByWindow` is exported from `src/agent/orders.ts` (or a sibling util).

**Steps:** Unit test (`src/agent/orders.test.ts`) with a cutoff of `2026-05-01` and a page of
orders dated `Jun 10 2026`, `May 2 2026`, and `Apr 20 2026`.

**Expected Outcomes:** `keep` contains the Jun and May orders, not the Apr one; `reachedCutoff` is
`true`.

### Test Case 2: Unparseable date is kept and does not trip the cutoff (AC-5)

**Preconditions:** As above.

**Steps:** Call `partitionByWindow` with a page containing one order dated `Jun 10 2026` and one
with `date` = `"processing"` (unparseable), cutoff `2026-05-01`.

**Expected Outcomes:** Both orders are in `keep`; `reachedCutoff` is `false`.

### Test Case 3: All-in-window page does not stop paging (AC-3)

**Preconditions:** As above.

**Steps:** Call `partitionByWindow` with a page all dated within the window.

**Expected Outcomes:** Every order is in `keep`; `reachedCutoff` is `false` (so `collectOrderList`
would continue to the next page).

### Test Case 4: `collectOrderList` stops at the boundary (AC-3, AC-4)

**Preconditions:** `extractOrdersPage` is stubbed to return, per page, a descending-date list that
crosses the 90-day cutoff on page 2.

**Steps:** Unit test that injects the stub and runs `collectOrderList`.

**Expected Outcomes:** Page 3 is never requested; the returned list contains only in-window orders;
no order with a parsed date before the cutoff is present.

## Test Run

_To be filled in during execution._

## Deployment Strategy

Direct commit to the feature branch. The change only narrows what the existing `orders` command
scrapes; no schema, no interface change. `WINDOW_DAYS` is a hard-coded constant for now (Q-05);
promoting it to an env/flag is a later change if a run ever needs a different window.

## Production Verification

### Production Verification 1: A live scrape returns only recent orders

**Preconditions:** A logged-in session (`.heb-profile` authenticated, or Browserbase).

**Steps:** Run `npm run orders > orders.json` and inspect the dates in the output array.

**Expected Outcomes:** Every order's `date` is within the last ~90 days; the run visits far fewer
order/product pages than a full-history scrape (visible in the stderr progress counts), and
finishes materially faster.

## Production Verification Run

_To be filled in during execution._
