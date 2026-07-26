/**
 * Order-history scraper: walk the signed-in account's "Your Orders" pages and
 * return them as structured records.
 *
 * Why deterministic (no LLM): the orders list is stable, structured DOM behind a
 * login — the only hard part is *being* signed in, which `ensureLoggedIn` already
 * owns. Once authenticated, reading the list is a plain DOM extraction, so we do
 * it in-page (mirroring `extractInPage` / `probeLoginSignals`) rather than
 * spending agent steps and tokens on something a query selector answers exactly.
 *
 * Why `detailUrl` is the one guaranteed field: every order in the list is a link
 * to its detail page, so that anchor is always present and unambiguous. The other
 * fields are read from HEB's stable `data-qe-id` QA hooks on each order card, and
 * omitted when a hook is absent for a given order — we never invent a value. If
 * the card hooks ever disappear, extraction degrades to links-only rather than
 * failing outright.
 *
 * Why a second pass for items: the listing card names an order but not what was in
 * it — that lives on each order's detail page. So after the full list is
 * collected, we open every `detailUrl` and read its item rows (`itemRow` QA hooks),
 * again as a plain in-page DOM extraction. The detail rows render eagerly (verified
 * live), so no scroll/pagination is needed. One detail page failing only empties
 * that order's `items`; it never aborts the run — a partial enrichment still beats
 * losing the whole scrape.
 */
import type { Page } from 'playwright-core';
import { ensureLoggedIn } from './login.js';
import type { AgentContext } from './types.js';

/** First page of the order history; later pages bump the `page` query param. */
const ORDERS_URL_BASE = 'https://www.heb.com/my-account/your-orders';

/** How long to let each SPA-rendered orders page settle before extracting. */
const SETTLE_TIMEOUT_MS = 8_000;

/** Hard cap on pages walked, so a mis-behaving pager can never loop forever. */
const MAX_PAGES = 50;

/**
 * One item within an order, read from the order's detail page. Only `productUrl`
 * is guaranteed present; every other field appears only when it was reliably
 * printed on the row — we never invent a value.
 */
export interface OrderItem {
  /** Absolute URL of the item's product page. Always present. */
  productUrl: string;
  /** Item name as printed, when present. */
  name?: string;
  /** Quantity ordered, when the page states it. */
  quantity?: number;
  /** Per-item price as printed, currency symbol included (e.g. "$3.42"), when present. */
  price?: string;
}

/**
 * One order from the account's history. Only `detailUrl` is guaranteed present;
 * every other field appears only when it was reliably found on the page.
 */
export interface OrderRecord {
  /** Absolute URL of this order's detail page. Always present. */
  detailUrl: string;
  /** HEB order number/id, derived from the detail link when it carries one. */
  orderId?: string;
  /** Order date/slot exactly as printed (e.g. "Jul 22, 2026, 3:30–4:00pm"). */
  date?: string;
  /** Fulfilment status as printed (e.g. "Picked up", "Delivered"). */
  status?: string;
  /** Order total as printed, currency symbol included (e.g. "$176.79"). */
  total?: string;
  /** Number of items in the order, when the card states it. */
  itemCount?: number;
  /** Fulfilment header as printed (e.g. "Curbside at Parmer and Mopac H-E-B"). */
  fulfillment?: string;
  /** Items in this order. Always present; empty when the detail page yields none or fails. */
  items: OrderItem[];
}

/**
 * Ensure we're signed in, then walk every order-history page and return all
 * orders as one array. Throws if login could not be established — the caller
 * (the CLI) turns that into a non-zero exit — so a returned array always
 * reflects a genuinely authenticated scrape.
 */
export async function fetchOrderHistory(ctx: AgentContext): Promise<OrderRecord[]> {
  const outcome = await ensureLoggedIn(ctx);
  console.error(`[orders] login: ${outcome.status} — ${outcome.detail}`);
  if (outcome.status === 'failed') {
    throw new Error(`Cannot fetch orders — not signed in: ${outcome.detail}`);
  }

  const { page } = ctx;
  const orders: OrderRecord[] = [];
  // Dedupe across pages by detail URL: if the pager clamps out-of-range pages to
  // the last real one (SPAs often do), a repeat page yields only-seen orders and
  // we stop, instead of appending the same orders forever.
  const seen = new Set<string>();

  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const url = `${ORDERS_URL_BASE}?page=${pageNum}`;
    const pageOrders = await extractOrdersPage(page, url);
    const fresh = pageOrders.filter((o) => !seen.has(o.detailUrl));
    console.error(`[orders] page ${pageNum}: ${pageOrders.length} found, ${fresh.length} new`);

    if (fresh.length === 0) break;

    for (const order of fresh) {
      seen.add(order.detailUrl);
      orders.push(order);
    }

    if (pageNum === MAX_PAGES) {
      console.error(`[orders] hit the ${MAX_PAGES}-page safety cap; stopping (there may be more).`);
    }
  }

  console.error(`[orders] list done: ${orders.length} orders collected; fetching items…`);

  // Second pass: enrich each order with its items. Sequential and reusing the one
  // persistent-context page — the context has a single page, so parallel detail
  // fetches would fight over it. A single detail page failing (timeout, nav error,
  // zero rows) only empties that order's items; it must not abort the run.
  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    try {
      order.items = await fetchOrderItems(page, order.detailUrl);
      console.error(`[orders] items ${i + 1}/${orders.length}: ${order.items.length} items`);
    } catch (err) {
      order.items = [];
      console.error(`[orders] items ${i + 1}/${orders.length}: FAILED — ${(err as Error).message.split('\n')[0]}`);
    }
  }

  console.error(`[orders] done: ${orders.length} orders enriched`);
  return orders;
}

/** Navigate to one order's detail page, let it settle, and extract its items. */
async function fetchOrderItems(page: Page, detailUrl: string): Promise<OrderItem[]> {
  console.error(`[orders] goto ${detailUrl}`);
  await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // Same settle pattern as the listing pages / login: the detail view is
  // SPA-rendered, so give the network a moment to quiesce but don't fail if it
  // never fully idles.
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  return page.evaluate(extractItemsInPage);
}

/** Navigate to one orders page, let the SPA settle, and extract its orders. */
async function extractOrdersPage(page: Page, url: string): Promise<OrderRecord[]> {
  console.error(`[orders] goto ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // The list is SPA-rendered; give the network a moment to quiesce, but don't
  // fail the scrape if it never fully idles (mirrors login's gotoAndDetect).
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  return page.evaluate(extractOrdersInPage);
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module
 * scope, only DOM globals (mirrors `extractInPage` / `probeLoginSignals`).
 */
function extractOrdersInPage(): OrderRecord[] {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  /** An anchor points at a specific order's detail page (not the list itself). */
  function isOrderDetailHref(href: string): boolean {
    try {
      const parsed = new URL(href, location.origin);
      if (!parsed.hostname.toLowerCase().endsWith('heb.com')) return false;
      const path = parsed.pathname.toLowerCase();
      if (!path.includes('order')) return false;
      // The listing page itself is not an order.
      if (path.replace(/\/+$/, '') === '/my-account/your-orders') return false;
      // A detail link carries an order identifier (a path segment with a digit)
      // or an explicit "detail" segment.
      return /\/[a-z0-9._-]*\d[a-z0-9._-]*\/?$/.test(path) || path.includes('detail');
    } catch {
      return false;
    }
  }

  /** The id segment of the detail URL, when it looks like an order id. */
  function orderIdFrom(detailUrl: string): string | undefined {
    try {
      const segments = new URL(detailUrl).pathname.split('/').filter(Boolean);
      const last = segments[segments.length - 1];
      return last && /\d/.test(last) ? last : undefined;
    } catch {
      return undefined;
    }
  }

  /** Absolute URL of the first order-detail link inside `root`, if any. */
  function detailUrlIn(root: ParentNode): string | undefined {
    for (const anchor of Array.from(root.querySelectorAll('a[href]'))) {
      const href = anchor.getAttribute('href');
      if (!href || !isOrderDetailHref(href)) continue;
      try {
        return new URL(href, location.origin).href;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  /** Cleaned text of the QA-hook element with this `data-qe-id`, or ''. */
  function qeText(root: ParentNode, id: string): string {
    const el = root.querySelector(`[data-qe-id="${id}"]`);
    return el ? clean(el.textContent) : '';
  }

  /**
   * Amount and item count from the total hook. That element also carries the
   * status line ("Total: $176.79, 33 items Status: Picked up"), so cut at
   * "Status:" first to keep the status text out of the amount/count parse.
   */
  function totalAndItems(root: ParentNode): { total?: string; itemCount?: number } {
    const el = root.querySelector('[data-qe-id="orderDetailsTotal"]');
    if (!el) return {};
    let text = clean(el.textContent);
    const statusAt = text.toLowerCase().indexOf('status:');
    if (statusAt !== -1) text = text.slice(0, statusAt);
    const money = text.match(/\$\s?\d[\d,]*\.\d{2}/);
    const items = text.match(/\b(\d+)\s*items?\b/i);
    const out: { total?: string; itemCount?: number } = {};
    if (money) out.total = money[0].replace(/\s+/g, '');
    if (items) out.itemCount = Number(items[1]);
    return out;
  }

  const orders: OrderRecord[] = [];
  const seen = new Set<string>();

  const cards = Array.from(document.querySelectorAll('[data-qe-id="orderDetailsCard"]'));
  if (cards.length > 0) {
    for (const card of cards) {
      const detailUrl = detailUrlIn(card);
      if (!detailUrl || seen.has(detailUrl)) continue;
      seen.add(detailUrl);

      const record: OrderRecord = { detailUrl, items: [] };
      const orderId = orderIdFrom(detailUrl);
      if (orderId) record.orderId = orderId;
      const date = qeText(card, 'orderDetailsDate');
      if (date) record.date = date;
      const status = qeText(card, 'orderDetailsStatus');
      if (status) record.status = status;
      const fulfillment = qeText(card, 'orderDetailsHeader');
      if (fulfillment) record.fulfillment = fulfillment;
      const { total, itemCount } = totalAndItems(card);
      if (total) record.total = total;
      if (itemCount !== undefined) record.itemCount = itemCount;

      orders.push(record);
    }
    return orders;
  }

  // Fallback: order cards not found — still return every order-detail link.
  for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
    const href = anchor.getAttribute('href');
    if (!href || !isOrderDetailHref(href)) continue;
    let detailUrl: string;
    try {
      detailUrl = new URL(href, location.origin).href;
    } catch {
      continue;
    }
    if (seen.has(detailUrl)) continue;
    seen.add(detailUrl);
    const record: OrderRecord = { detailUrl, items: [] };
    const orderId = orderIdFrom(detailUrl);
    if (orderId) record.orderId = orderId;
    orders.push(record);
  }
  return orders;
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module
 * scope, only DOM globals (mirrors `extractOrdersInPage`). Returns every item on
 * the current order-detail page, each with an absolute `productUrl`.
 */
function extractItemsInPage(): OrderItem[] {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  /** Resolve a possibly-relative href to an absolute URL, or undefined if unusable. */
  function absUrl(href: string | null | undefined): string | undefined {
    if (!href) return undefined;
    try {
      return new URL(href, location.origin).href;
    } catch {
      return undefined;
    }
  }

  /** The product-page link for a row: the named item link, else any product link. */
  function productUrlIn(row: ParentNode): string | undefined {
    const named = absUrl(row.querySelector('[data-qe-id="itemRowDetailsName"]')?.getAttribute('href'));
    if (named) return named;
    for (const anchor of Array.from(row.querySelectorAll('a[href*="/product-detail/"], a[href*="/product"]'))) {
      const url = absUrl(anchor.getAttribute('href'));
      if (url) return url;
    }
    return undefined;
  }

  function nameIn(row: ParentNode): string | undefined {
    const el = row.querySelector('[data-qe-id="itemRowDetailsName"]');
    if (!el) return undefined;
    const text = clean(el.textContent) || clean(el.getAttribute('title')) || clean(el.getAttribute('aria-label'));
    return text || undefined;
  }

  /** Numeric quantity from the "Qty: N" hook (N may be fractional for weighed items). */
  function quantityIn(row: ParentNode): number | undefined {
    const el = row.querySelector('[data-qe-id="orderItemQty"]');
    if (!el) return undefined;
    const match = clean(el.textContent).match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }

  function priceIn(row: ParentNode): string | undefined {
    const el = row.querySelector('[data-qe-id="checkoutItemPrice"]');
    if (!el) return undefined;
    const money = clean(el.textContent).match(/\$\s?\d[\d,]*\.\d{2}/);
    return money ? money[0].replace(/\s+/g, '') : undefined;
  }

  // Order items are `li[data-qe-id="itemRow"]` inside the order category sections.
  // Scope to those sections so the page's reorder mini-cart (which renders its own
  // rows) is never counted as an order item; fall back to every item row only if
  // the section wrappers are absent.
  let rows = Array.from(
    document.querySelectorAll('section[data-testid^="order_details_group"] li[data-qe-id="itemRow"]'),
  );
  if (rows.length === 0) {
    rows = Array.from(document.querySelectorAll('li[data-qe-id="itemRow"]'));
  }

  const items: OrderItem[] = [];
  for (const row of rows) {
    const productUrl = productUrlIn(row);
    if (!productUrl) continue; // productUrl is the one required field — skip a row without it
    const item: OrderItem = { productUrl };
    const name = nameIn(row);
    if (name) item.name = name;
    const quantity = quantityIn(row);
    if (quantity !== undefined) item.quantity = quantity;
    const price = priceIn(row);
    if (price) item.price = price;
    items.push(item);
  }
  return items;
}
