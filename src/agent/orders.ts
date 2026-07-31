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
 *
 * Why a third pass for product details: an item row gives the product's link but not
 * its description, ingredients, or nutrition — those live on the product page itself.
 * So after items are collected we follow each item's `productUrl` and read the
 * product page (JSON-LD for brand/description, HEB's stable QA hooks and
 * `product-detail-content` blocks for nutrition/ingredients/allergens). The same
 * product recurs across many orders, so we fetch each *unique* productUrl once and
 * fan the result out to every item that shares it — turning thousands of item rows
 * into far fewer navigations. Those details are also cached to disk (see
 * `productCache`) and reused across runs, so repeat runs re-fetch almost nothing.
 * As with items, one product page failing only leaves those items without
 * `details`; it never aborts the run.
 */
import type { Page } from 'playwright-core';
import { ensureLoggedIn } from './login.js';
import { loadProductCache, productIdFromUrl, saveProductCache } from './productCache.js';
import type { AgentContext } from './types.js';

/** Flush the product cache to disk every N newly-fetched products, for crash safety. */
const CACHE_FLUSH_EVERY = 25;

/** First page of the order history; later pages bump the `page` query param. */
const ORDERS_URL_BASE = 'https://www.heb.com/my-account/your-orders';

/** How long to let each SPA-rendered orders page settle before extracting. */
const SETTLE_TIMEOUT_MS = 8_000;

/** Hard cap on pages walked, so a mis-behaving pager can never loop forever. */
const MAX_PAGES = 50;

/** One row of a product's nutrition-facts panel. `name` is always present. */
export interface Nutrient {
  /** Nutrient name as printed (e.g. "Total Fat", "Calories"). */
  name: string;
  /** Amount as printed, unit included (e.g. "8g"), when present. */
  amount?: string;
  /** % Daily Value as printed (e.g. "10%"), when present. */
  dailyValue?: string;
}

/**
 * Details read from a product's own page. Only `productId` is guaranteed present
 * (it comes from the URL); every other field appears only when the product page
 * reliably printed it — we never invent a value.
 */
export interface ProductDetails {
  /** HEB product id, taken from the product URL's trailing numeric segment. Always present. */
  productId: string;
  /** Product description/marketing copy as printed, when present. */
  description?: string;
  /** Brand as printed, when present. */
  brand?: string;
  /** Package size/unit as printed (e.g. "20 ct", "12 oz"), when present. */
  size?: string;
  /** Ingredients text as printed, when present. */
  ingredients?: string;
  /** Allergen statement as printed, when present. */
  allergens?: string;
  /** Nutrition facts, when the page prints them. */
  nutrition?: {
    /** Serving size as printed (e.g. "1 cup (240 mL)"), when present. */
    servingSize?: string;
    /** Servings per container as printed, when present. */
    servingsPerContainer?: string;
    /** One entry per nutrient row, in page order. */
    nutrients: Nutrient[];
  };
}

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
  /** Details from the product's own page; absent when that page failed or was never fetched. */
  details?: ProductDetails;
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
 *
 * @param ctx - The run context; its `page` is navigated and its login is ensured
 * @returns Every order in the account's history, enriched with items and product details
 * @throws If login could not be established
 */
export async function fetchOrderHistory(ctx: AgentContext): Promise<OrderRecord[]> {
  const outcome = await ensureLoggedIn(ctx);
  console.error(`[orders] login: ${outcome.status} — ${outcome.detail}`);
  if (outcome.status === 'failed') {
    throw new Error(`Cannot fetch orders — not signed in: ${outcome.detail}`);
  }

  const { page } = ctx;
  const orders = await collectOrderList(page);
  await enrichOrdersWithItems(page, orders);
  await enrichItemsWithProductDetails(page, orders);
  return orders;
}

/**
 * Walk every order-history page and return the collected orders (items not yet
 * filled). Stops at the first page that yields no new order — the pager clamps an
 * out-of-range page to the last real one, so a repeat page marks the end — and is
 * backstopped by the MAX_PAGES cap. Dedupes across pages by detail URL.
 *
 * @param page - The shared, persistent-context page walked across order pages
 * @returns The collected orders, each with an empty `items` array not yet filled
 */
async function collectOrderList(page: Page): Promise<OrderRecord[]> {
  const orders: OrderRecord[] = [];
  const seen = new Set<string>();

  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const url = `${ORDERS_URL_BASE}?page=${pageNum}`;
    const pageOrders = await extractOrdersPage(page, url);
    const fresh = pageOrders.filter((order) => !seen.has(order.detailUrl));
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
  return orders;
}

/**
 * Fill each order's `items` from its detail page, mutating `orders` in place.
 * Sequential and reusing the one persistent-context page — the context has a
 * single page, so parallel detail fetches would fight over it. A single detail
 * page failing (timeout, nav error, zero rows) only empties that order's items;
 * it never aborts the run.
 *
 * @param page - The shared, persistent-context page reused for each detail fetch
 * @param orders - The orders to enrich; each order's `items` is set in place
 */
async function enrichOrdersWithItems(page: Page, orders: OrderRecord[]): Promise<void> {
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
  console.error(`[orders] items done; enriching products…`);
}

/**
 * Fill each item's `details` from its product page, mutating the items in
 * `orders` in place. Groups items by `productUrl` so each unique product is
 * fetched exactly once and the result is fanned out to every item that shares it.
 * Serves already-known products from the cross-run disk cache and writes new
 * details back atomically (every CACHE_FLUSH_EVERY fetches), so a crash keeps what
 * it got and the next run resumes almost cold-free. Sequential and reusing the one
 * page, for the same reason as the items pass; one product page failing leaves
 * those items without `details` and never aborts the run.
 *
 * @param page - The shared, persistent-context page reused for each product fetch
 * @param orders - The orders whose items are enriched; each item's `details` is set in place
 */
async function enrichItemsWithProductDetails(page: Page, orders: OrderRecord[]): Promise<void> {
  const itemsByUrl = new Map<string, OrderItem[]>();
  for (const order of orders) {
    for (const item of order.items) {
      const shared = itemsByUrl.get(item.productUrl);
      if (shared) shared.push(item);
      else itemsByUrl.set(item.productUrl, [item]);
    }
  }

  const uniqueUrls = Array.from(itemsByUrl.keys());
  const cache = loadProductCache();
  console.error(
    `[orders] ${uniqueUrls.length} unique products across ${orders.length} orders (${cache.size} already cached)`,
  );
  let hits = 0;
  let fetched = 0;
  let pendingFlush = 0;
  for (let i = 0; i < uniqueUrls.length; i++) {
    const url = uniqueUrls[i];
    const id = productIdFromUrl(url);
    const cached = id ? cache.get(id) : undefined;
    if (cached) {
      for (const item of itemsByUrl.get(url) ?? []) item.details = cached;
      hits++;
      continue;
    }
    try {
      const details = await fetchProductDetails(page, url);
      for (const item of itemsByUrl.get(url) ?? []) item.details = details;
      cache.set(details.productId, details);
      fetched++;
      if (++pendingFlush >= CACHE_FLUSH_EVERY) {
        saveProductCache(cache);
        pendingFlush = 0;
      }
      const nutrients = details.nutrition?.nutrients.length ?? 0;
      console.error(`[orders] product ${i + 1}/${uniqueUrls.length}: ${nutrients} nutrients`);
    } catch (err) {
      console.error(
        `[orders] product ${i + 1}/${uniqueUrls.length}: FAILED — ${(err as Error).message.split('\n')[0]}`,
      );
    }
  }
  if (pendingFlush > 0) saveProductCache(cache);

  console.error(
    `[orders] done: ${orders.length} orders, ${uniqueUrls.length} unique products (${hits} from cache, ${fetched} fetched)`,
  );
}

/**
 * Navigate to one product page, expand its detail accordions so their panels are
 * in the DOM, and extract the product's details. Mirrors the settle pattern used
 * for orders and items.
 *
 * @param page - The shared, persistent-context page navigated to the product
 * @param productUrl - Absolute URL of the product page to read
 * @returns The extracted product details
 */
async function fetchProductDetails(page: Page, productUrl: string): Promise<ProductDetails> {
  console.error(`[orders] goto ${productUrl}`);
  await page.goto(productUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  await revealProductAccordions(page);
  return page.evaluate(extractProductDetailsInPage);
}

/**
 * Expand any collapsed HEB product-detail accordion so its panel (nutrition,
 * ingredients, allergens) is present in the DOM before extraction. No-op when the
 * panels are already open (the common case).
 *
 * @param page - The product page whose detail accordions should be expanded
 */
async function revealProductAccordions(page: Page): Promise<void> {
  const expanded = await page
    .evaluate(() => {
      (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;
      const buttons = document.querySelectorAll(
        'button[id^="accordion-header-productDetailAccordion"][aria-expanded="false"]',
      );
      buttons.forEach((button) => (button as HTMLElement).click());
      return buttons.length;
    })
    .catch(() => 0);
  // Let the newly-expanded panels mount before we read them.
  if (expanded > 0) await page.waitForTimeout(400);
}

/**
 * Navigate to one order's detail page, let it settle, and extract its items.
 *
 * @param page - The shared, persistent-context page navigated to the order
 * @param detailUrl - Absolute URL of the order's detail page
 * @returns The items on that order-detail page
 */
async function fetchOrderItems(page: Page, detailUrl: string): Promise<OrderItem[]> {
  console.error(`[orders] goto ${detailUrl}`);
  await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // Same settle pattern as the listing pages / login: the detail view is
  // SPA-rendered, so give the network a moment to quiesce but don't fail if it
  // never fully idles.
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  return page.evaluate(extractItemsInPage);
}

/**
 * Navigate to one orders page, let the SPA settle, and extract its orders.
 *
 * @param page - The shared, persistent-context page navigated to the list
 * @param url - The order-history page URL (carrying its `page` query param)
 * @returns The orders found on that list page
 */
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
 *
 * @returns Every order found on the current list page (deduped by detail URL)
 */
function extractOrdersInPage(): OrderRecord[] {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  /**
   * Collapse runs of whitespace and trim; null/undefined become ''.
   *
   * @param s - The raw string, or null/undefined
   * @returns The whitespace-collapsed, trimmed string
   */
  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * An anchor points at a specific order's detail page (not the list itself).
   *
   * @param href - The anchor's raw href (relative or absolute)
   * @returns True when the href resolves to an order-detail page
   */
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

  /**
   * The id segment of the detail URL, when it looks like an order id.
   *
   * @param detailUrl - The order's absolute detail URL
   * @returns The last path segment when it contains a digit, else undefined
   */
  function orderIdFrom(detailUrl: string): string | undefined {
    try {
      const segments = new URL(detailUrl).pathname.split('/').filter(Boolean);
      const last = segments[segments.length - 1];
      return last && /\d/.test(last) ? last : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Absolute URL of the first order-detail link inside `root`, if any.
   *
   * @param root - The element/subtree to search for a detail link
   * @returns The first order-detail link's absolute URL, or undefined when none
   */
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

  /**
   * Cleaned text of the QA-hook element with this `data-qe-id`, or ''.
   *
   * @param root - The element/subtree to search within
   * @param id - The `data-qe-id` value to match
   * @returns The element's cleaned text, or '' when no such element exists
   */
  function qeText(root: ParentNode, id: string): string {
    const el = root.querySelector(`[data-qe-id="${id}"]`);
    return el ? clean(el.textContent) : '';
  }

  /**
   * Amount and item count from the total hook. That element also carries the
   * status line ("Total: $176.79, 33 items Status: Picked up"), so cut at
   * "Status:" first to keep the status text out of the amount/count parse.
   *
   * @param root - The order card to read the total hook from
   * @returns The parsed total and item count; either field is absent when unparsed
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
 *
 * @returns Every item on the current order-detail page, each with an absolute `productUrl`
 */
function extractItemsInPage(): OrderItem[] {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  /**
   * Collapse runs of whitespace and trim; null/undefined become ''.
   *
   * @param s - The raw string, or null/undefined
   * @returns The whitespace-collapsed, trimmed string
   */
  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Resolve a possibly-relative href to an absolute URL, or undefined if unusable.
   *
   * @param href - The raw href (relative or absolute), or null/undefined
   * @returns The absolute URL, or undefined when the href is missing or unparseable
   */
  function absUrl(href: string | null | undefined): string | undefined {
    if (!href) return undefined;
    try {
      return new URL(href, location.origin).href;
    } catch {
      return undefined;
    }
  }

  /**
   * The product-page link for a row: the named item link, else any product link.
   *
   * @param row - The order item's row element
   * @returns The item's absolute product URL, or undefined when the row has none
   */
  function productUrlIn(row: ParentNode): string | undefined {
    const named = absUrl(row.querySelector('[data-qe-id="itemRowDetailsName"]')?.getAttribute('href'));
    if (named) return named;
    for (const anchor of Array.from(row.querySelectorAll('a[href*="/product-detail/"], a[href*="/product"]'))) {
      const url = absUrl(anchor.getAttribute('href'));
      if (url) return url;
    }
    return undefined;
  }

  /**
   * Item name from the row's name hook (text, else title, else aria-label).
   *
   * @param row - The order item's row element
   * @returns The item name, or undefined when the row has no name hook/text
   */
  function nameIn(row: ParentNode): string | undefined {
    const el = row.querySelector('[data-qe-id="itemRowDetailsName"]');
    if (!el) return undefined;
    const text = clean(el.textContent) || clean(el.getAttribute('title')) || clean(el.getAttribute('aria-label'));
    return text || undefined;
  }

  /**
   * Numeric quantity from the "Qty: N" hook (N may be fractional for weighed items).
   *
   * @param row - The order item's row element
   * @returns The quantity, or undefined when the row states none
   */
  function quantityIn(row: ParentNode): number | undefined {
    const el = row.querySelector('[data-qe-id="orderItemQty"]');
    if (!el) return undefined;
    const match = clean(el.textContent).match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }

  /**
   * Per-item price from the row's price hook, as the first "$d.dd" it prints.
   *
   * @param row - The order item's row element
   * @returns The price as printed, or undefined when the row has no price
   */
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

/**
 * Runs inside the page. Must stay self-contained: no closures over module scope,
 * only DOM globals (mirrors `extractItemsInPage`). Reads the current product page.
 * `productId` (from the URL) is always set; every other field is filled only when
 * the page reliably prints it — omitted rather than guessed.
 *
 * @returns The current product's details; `productId` always set, other fields when printed
 */
function extractProductDetailsInPage(): ProductDetails {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  /**
   * Collapse runs of whitespace and trim; null/undefined become ''.
   *
   * @param s - The raw string, or null/undefined
   * @returns The whitespace-collapsed, trimmed string
   */
  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Decode HTML entities (JSON-LD strings arrive with `&bull;`, `&amp;`, …).
   *
   * @param s - The entity-encoded string
   * @returns The decoded, cleaned text
   */
  function decodeEntities(s: string): string {
    const el = document.createElement('textarea');
    el.innerHTML = s;
    return clean(el.value);
  }

  /**
   * HEB product id: the trailing numeric segment of the product URL path.
   *
   * @returns The trailing numeric id, or the raw last segment when it has no digits
   */
  function productIdFromPath(): string {
    const segments = location.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const digits = last.match(/\d+/);
    return digits ? digits[0] : last;
  }

  /**
   * brand/description from the page's JSON-LD Product node, when present.
   *
   * @returns The Product node's description/brand, or undefined when there is no Product node
   */
  function productLd(): { description?: string; brand?: string } | undefined {
    for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
      let data: unknown;
      try {
        data = JSON.parse(script.textContent ?? '');
      } catch {
        continue;
      }
      const queue: unknown[] = Array.isArray(data) ? [...data] : [data];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== 'object') continue;
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj['@graph'])) queue.push(...(obj['@graph'] as unknown[]));
        if (obj['@type'] !== 'Product') continue;
        const brandRaw = obj.brand;
        const brand =
          brandRaw && typeof brandRaw === 'object'
            ? (brandRaw as Record<string, unknown>).name
            : brandRaw;
        return {
          description: typeof obj.description === 'string' ? decodeEntities(obj.description) : undefined,
          brand: typeof brand === 'string' ? clean(brand) : undefined,
        };
      }
    }
    return undefined;
  }

  /**
   * Text of the `product-detail-content` block whose heading matches `labelRe`,
   * with the heading label stripped off the front. HEB gives ingredients and
   * allergens their own such block, keyed by a plain heading.
   *
   * @param labelRe - Pattern the block's heading must match
   * @returns The block's text with the heading stripped, or undefined when no block matches
   */
  function contentBlock(labelRe: RegExp): string | undefined {
    for (const block of Array.from(document.querySelectorAll('[data-component="product-detail-content"]'))) {
      const heading = clean(block.querySelector('h1, h2, h3, h4, h5')?.textContent);
      if (!heading || !labelRe.test(heading)) continue;
      let text = clean(block.textContent);
      if (text.toLowerCase().startsWith(heading.toLowerCase())) text = clean(text.slice(heading.length));
      if (text) return text;
    }
    return undefined;
  }

  /**
   * Fallback description: the content following a "Description" heading.
   *
   * @param labelRe - Pattern the heading text must match
   * @returns The text of the elements after the matching heading, or undefined when none
   */
  function headingSection(labelRe: RegExp): string | undefined {
    const heading = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).find(
      (candidate) => labelRe.test(clean(candidate.textContent)) && clean(candidate.textContent).length < 40,
    );
    if (!heading) return undefined;
    let text = '';
    for (let el = heading.nextElementSibling; el && !/^H[1-6]$/.test(el.tagName); el = el.nextElementSibling) {
      text += ` ${el.textContent ?? ''}`;
    }
    return clean(text) || undefined;
  }

  /**
   * Package size parsed from the product title's trailing segment, when it reads as a unit.
   *
   * @returns The size/unit tail of the title, or undefined when the tail isn't a unit
   */
  function sizeFromTitle(): string | undefined {
    const title =
      clean(document.querySelector('[data-qe-id="productTitle"]')?.textContent) ||
      clean(document.querySelector('h1')?.textContent);
    const comma = title.lastIndexOf(',');
    if (comma === -1) return undefined;
    const tail = title.slice(comma + 1).trim();
    const unit = /^[\d./\s-]*\d\s*(ct|count|oz|fl\s?oz|lb|lbs|gal|gallon|kg|mg|ml|l|liter|litre|pk|pack|ea|each|qt|pt|dozen|doz|g)\b/i;
    return unit.test(tail) ? tail : undefined;
  }

  /**
   * The nutrition-facts panel, when the page prints one with at least one row.
   *
   * @returns The parsed nutrition facts, or undefined when the panel is absent or empty
   */
  function extractNutrition(): ProductDetails['nutrition'] {
    const nf = document.querySelector('[data-qe-id="nutritionFacts"]');
    if (!nf) return undefined;

    const headerText = clean(nf.querySelector('header')?.textContent);
    const servingSizeMatch = headerText.match(/serving size\s*(.+)$/i);
    const servingsMatch = headerText.match(/([\d.]+)\s*servings? per container/i);

    const nutrients: Nutrient[] = [];
    const list = nf.querySelector('ul');
    for (const row of list ? Array.from(list.children) : []) {
      // Calories sits in its own row with a "Calories" label span + amount span.
      const caloriesLabel = Array.from(row.querySelectorAll('span')).find(
        (span) => /^calories$/i.test(clean(span.textContent)),
      );
      if (caloriesLabel) {
        const spans = Array.from(row.querySelectorAll('span'));
        const amount = clean(spans[spans.indexOf(caloriesLabel) + 1]?.textContent);
        const calorie: Nutrient = { name: 'Calories' };
        if (amount) calorie.amount = amount;
        nutrients.push(calorie);
        continue;
      }
      // A nutrient row's title is a direct <span>/<i>; divider rows (e.g. "% Daily
      // Value") have neither, so they fall through and are skipped.
      const titleEl = row.querySelector(':scope > span, :scope > i');
      const name = clean(titleEl?.textContent);
      if (!name) continue;
      const values = Array.from(row.querySelectorAll(':scope > ul > li'))
        .map((value) => clean(value.textContent))
        .filter(Boolean);
      const nutrient: Nutrient = { name };
      if (values[0]) nutrient.amount = values[0];
      const dailyValue = values.find((value) => value.includes('%'));
      if (dailyValue && dailyValue !== nutrient.amount) nutrient.dailyValue = dailyValue;
      nutrients.push(nutrient);
    }

    if (nutrients.length === 0) return undefined;
    const nutrition: NonNullable<ProductDetails['nutrition']> = { nutrients };
    if (servingSizeMatch) nutrition.servingSize = clean(servingSizeMatch[1]);
    if (servingsMatch) nutrition.servingsPerContainer = servingsMatch[1];
    return nutrition;
  }

  const details: ProductDetails = { productId: productIdFromPath() };

  const ld = productLd();
  const description = ld?.description ?? headingSection(/^description$/i);
  if (description) details.description = description;
  if (ld?.brand) details.brand = ld.brand;

  const size = sizeFromTitle();
  if (size) details.size = size;

  const ingredients = contentBlock(/^ingredients$/i);
  if (ingredients) details.ingredients = ingredients;

  const allergens = contentBlock(/allergen/i);
  if (allergens) details.allergens = allergens;

  const nutrition = extractNutrition();
  if (nutrition) details.nutrition = nutrition;

  return details;
}
