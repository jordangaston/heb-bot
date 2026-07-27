/**
 * Cart scraper: read the signed-in account's current shopping cart and return
 * its line items as structured records.
 *
 * Why deterministic (no LLM): like the order history, the cart is stable,
 * structured DOM behind a login — the only hard part is *being* signed in, which
 * `ensureLoggedIn` already owns. Once authenticated, reading the cart is a plain
 * DOM extraction, so we do it in-page (mirroring `extractItemsInPage`) rather than
 * spending agent steps and tokens on something a query selector answers exactly.
 *
 * Why `productUrl` and `imageUrl` are the guaranteed fields: every cart line is a
 * product link with a product image, so both are always present and unambiguous.
 * The other fields (name, quantity, price) are read from HEB's stable `data-qe-id`
 * QA hooks on each `itemRow`, and omitted when a hook is absent — we never invent
 * a value. A cart line missing either guaranteed field is skipped (and logged),
 * so a returned row always carries both.
 */
import type { Page } from 'playwright-core';
import { ensureLoggedIn } from './login.js';
import type { AgentContext } from './types.js';

/** The signed-in shopping cart. */
const CART_URL = 'https://www.heb.com/cart';

/** How long to let the SPA-rendered cart settle before extracting. */
const SETTLE_TIMEOUT_MS = 8_000;

/**
 * One line item in the cart. `productUrl` and `imageUrl` are always present; every
 * other field appears only when it was reliably printed on the row — we never
 * invent a value.
 */
export interface CartItem {
  /** Absolute URL of the item's product page. Always present. */
  productUrl: string;
  /** Absolute URL of the item's product image. Always present. */
  imageUrl: string;
  /** Item name as printed, when present. */
  name?: string;
  /** Quantity in the cart, when the page states it (fractional for weighed items). */
  quantity?: number;
  /** Per-item price as printed, currency symbol included (e.g. "$12.40"), when present. */
  price?: string;
}

/**
 * Ensure we're signed in, then read the cart and return its items as one array.
 * Throws if login could not be established — the caller (the CLI) turns that into
 * a non-zero exit — so a returned array always reflects a genuinely authenticated
 * scrape. Returns an empty array when the cart is empty.
 *
 * @param ctx - The run context; its `page` is navigated and its login is ensured
 * @returns The cart line items; empty when the cart is empty
 * @throws If login could not be established
 */
export async function fetchCart(ctx: AgentContext): Promise<CartItem[]> {
  const outcome = await ensureLoggedIn(ctx);
  console.error(`[cart] login: ${outcome.status} — ${outcome.detail}`);
  if (outcome.status === 'failed') {
    throw new Error(`Cannot fetch cart — not signed in: ${outcome.detail}`);
  }

  const { page } = ctx;
  console.error(`[cart] goto ${CART_URL}`);
  await page.goto(CART_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // The cart is SPA-rendered; give the network a moment to quiesce (mirrors the
  // orders/login settle), then wait for the first item row so we read a populated
  // cart rather than an empty shell. Both waits are soft: an empty cart never
  // renders a row, so we fall through after the timeout and return [].
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  await page.waitForSelector('li[data-qe-id="itemRow"]', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});

  const items = await page.evaluate(extractCartInPage);
  console.error(`[cart] extracted ${items.length} item(s)`);
  return items;
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module scope,
 * only DOM globals (mirrors `extractItemsInPage`). Returns every cart line, each
 * with an absolute `productUrl` and `imageUrl`.
 *
 * @returns Every cart line item, each with an absolute `productUrl` and `imageUrl`
 */
function extractCartInPage(): CartItem[] {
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
   * @param row - The cart line's row element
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
   * A src we should not trust as the real image (inline data or a spacer/placeholder).
   *
   * @param src - The image src to test
   * @returns True when the src is inline data or a known placeholder/spacer
   */
  function isPlaceholder(src: string): boolean {
    return src.startsWith('data:') || /1x1|placeholder|blank|spacer|transparent/i.test(src);
  }

  /**
   * Absolute product-image URL for a row. Prefers the resolved `src`, but falls
   * back to lazy-load attributes (`data-src`, then the first `srcset` entry) when
   * `src` is a placeholder — so a not-yet-loaded image still yields a real URL.
   *
   * @param row - The cart-row node to search
   * @returns The absolute image URL, or undefined when none is usable
   */
  function imageUrlIn(row: ParentNode): string | undefined {
    const img =
      row.querySelector('img[data-component="item-row-product-image"]') ?? row.querySelector('img');
    if (!img) return undefined;
    for (const attr of ['src', 'data-src']) {
      const raw = img.getAttribute(attr);
      if (raw && !isPlaceholder(raw)) {
        const url = absUrl(raw);
        if (url) return url;
      }
    }
    const srcset = img.getAttribute('srcset');
    const firstCandidate = srcset?.split(',')[0]?.trim().split(/\s+/)[0];
    if (firstCandidate && !isPlaceholder(firstCandidate)) return absUrl(firstCandidate);
    return undefined;
  }

  /**
   * Item name from the row's name hook (text, else title, else aria-label).
   *
   * @param row - The cart line's row element
   * @returns The item name, or undefined when the row has no name hook/text
   */
  function nameIn(row: ParentNode): string | undefined {
    const el = row.querySelector('[data-qe-id="itemRowDetailsName"]');
    if (!el) return undefined;
    const text = clean(el.textContent) || clean(el.getAttribute('title')) || clean(el.getAttribute('aria-label'));
    return text || undefined;
  }

  /**
   * Quantity from the cart's counter input (N may be fractional for weighed items).
   *
   * @param row - The cart line's row element
   * @returns The quantity, or undefined when the row states none
   */
  function quantityIn(row: ParentNode): number | undefined {
    const el = row.querySelector('[data-qe-id="cartQuantityCounterValue"]');
    if (!el) return undefined;
    const raw = (el as HTMLInputElement).value || el.getAttribute('value') || clean(el.textContent);
    const match = raw.match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }

  /**
   * Per-item price from the row's price hook, as the first "$d.dd" it prints.
   *
   * @param row - The cart line's row element
   * @returns The price as printed, or undefined when the row has no price
   */
  function priceIn(row: ParentNode): string | undefined {
    const el = row.querySelector('[data-qe-id="checkoutItemPrice"]');
    if (!el) return undefined;
    const money = clean(el.textContent).match(/\$\s?\d[\d,]*\.\d{2}/);
    return money ? money[0].replace(/\s+/g, '') : undefined;
  }

  // Cart lines are `li[data-qe-id="itemRow"]` inside the `cartItems` wrapper. Scope
  // to that wrapper so the page's "you may also love" recommendation carousels
  // (which render their own product cards) are never counted as cart items; fall
  // back to every item row only if the wrapper is absent.
  let rows = Array.from(document.querySelectorAll('[data-qe-id="cartItems"] li[data-qe-id="itemRow"]'));
  if (rows.length === 0) {
    rows = Array.from(document.querySelectorAll('li[data-qe-id="itemRow"]'));
  }

  const items: CartItem[] = [];
  for (const row of rows) {
    const productUrl = productUrlIn(row);
    const imageUrl = imageUrlIn(row);
    // productUrl and imageUrl are the two guaranteed fields — skip any row missing
    // either rather than emit a half-identified item.
    if (!productUrl || !imageUrl) continue;
    const item: CartItem = { productUrl, imageUrl };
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
