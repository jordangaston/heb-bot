/**
 * Remove-from-cart action: take a product out of the signed-in account's cart by
 * driving HEB's own cart controls, then verifying the line is actually gone.
 *
 * Why the cart page (not the product page): the cart is where every line exposes
 * the quantity stepper, and where a `productUrl` maps to a concrete line. So this
 * composes with the cart scraper — feed it a `productUrl` and the matching line
 * is removed.
 *
 * Why decrement-then-confirm (not the "Remove" button): removing the last unit
 * is gated behind an inline confirmation. The quantity `cartQuantityCounterDecrement`
 * reliably fires the `cartItemV2` mutation while quantity > 1 (count drops, no
 * prompt); when the quantity would hit zero it instead reveals an inline
 * confirmation whose "Remove" is `itemConfirmRemove` — clicking that commits the
 * removal. So we decrement repeatedly and, whenever the confirmation appears,
 * complete it, which clears the whole line regardless of its starting quantity.
 * Verified on Browserbase: decrements return `cartItemV2=200`, and the qty-1
 * confirmation removes the line. (The row's own `removeItemButton` is avoided —
 * its click does not drive the mutation under automation.)
 *
 * Why match by product id, not URL path: the cart's product link uses a different
 * slug than the search/product URL for the same item (e.g. `…-2-milk/314125` vs
 * `…-2-milk-1-gal/314125`), but the trailing numeric id is identical — so we key
 * off the id.
 *
 * Same Browserbase requirement and honesty as add-to-cart: we report `removed`
 * only when the line disappeared or the cart count dropped, `blocked` when a
 * mutation was rejected (Imperva 401), never a silent no-op.
 */
import type { Locator, Page } from 'playwright-core';
import {
  CART_SETTLE_TIMEOUT_MS,
  clickWithCascade,
  gotoWithRetry,
  readCartCount,
  watchCartMutation,
} from './cartCommon.js';

/** The signed-in shopping cart. */
const CART_URL = 'https://www.heb.com/cart';

const VERIFY_TIMEOUT_MS = CART_SETTLE_TIMEOUT_MS;
const VERIFY_POLL_MS = 500;

/** Hard cap on decrement clicks per line, so a stuck stepper can never loop forever. */
const MAX_DECREMENTS = 25;

/**
 * Priority list of the per-line quantity-decrement control, most specific first.
 * At quantity 1 this same control removes the line ("Remove product").
 */
export const DECREMENT_SELECTORS: readonly string[] = [
  '[data-qe-id="cartQuantityCounterDecrement"]',
  'button[aria-label="Remove product"]',
  'button[aria-label^="Decrement" i]',
];

/** The "Remove" button of the inline confirmation shown when a line hits quantity 0. */
const CONFIRM_REMOVE_SELECTOR = '[data-qe-id="itemConfirmRemove"]';

/** How long to wait for the removal confirmation to appear after a decrement. */
const CONFIRM_APPEAR_MS = 3_000;

/** How a remove attempt turned out. */
export type RemoveFromCartStatus =
  | 'removed' // verified: the line is gone and/or the cart count dropped to it being absent
  | 'not-in-cart' // no cart line matched the product id
  | 'blocked' // a decrement fired but the API rejected it (bot/auth — Imperva 401)
  | 'unknown' // clicked, but the line stalled and no clear rejection was seen
  | 'error'; // navigation failed or no usable control was found

/** Result of one remove attempt. Mirrors `AddToCartResult`. */
export interface RemoveFromCartResult {
  /** The product URL acted on, when the caller supplied one. */
  productUrl?: string;
  status: RemoveFromCartStatus;
  /** Human-readable explanation, for logs and reports. */
  detail: string;
  /** Cart item count before removal, when it could be read. */
  cartCountBefore?: number;
  /** Cart item count after removal, when it could be read. */
  cartCountAfter?: number;
  /** The selector used for the decrement/remove control, when one matched. */
  selectorUsed?: string;
}

/**
 * Remove a product from the cart by opening the cart, finding the line whose
 * product link carries `productUrl`'s id, and decrementing it to zero. Never
 * throws — every failure comes back as a typed result.
 *
 * @param page - The live page (a Browserbase session, for the cart API to accept the write)
 * @param productUrl - Absolute HEB product URL whose trailing id identifies the cart line
 * @returns A typed result describing the outcome (removed/not-in-cart/blocked/unknown/error)
 */
export async function removeProductFromCart(page: Page, productUrl: string): Promise<RemoveFromCartResult> {
  const id = productId(productUrl);
  if (!id) {
    return { productUrl, status: 'error', detail: `could not parse a product id from ${productUrl}` };
  }

  const navigated = await gotoWithRetry(page, CART_URL, 'li[data-qe-id="itemRow"]');
  if (!navigated) {
    return { productUrl, status: 'error', detail: 'could not load the cart page' };
  }

  const before = await readCartCount(page);
  if ((await rowForProduct(page, id).count()) === 0) {
    return {
      productUrl,
      status: 'not-in-cart',
      detail: `no cart line matches product id ${id}`,
      cartCountBefore: before ?? undefined,
    };
  }

  const watch = watchCartMutation(page);
  let selectorUsed: string | undefined;
  try {
    for (let clicks = 0; clicks < MAX_DECREMENTS; clicks++) {
      if ((await rowForProduct(page, id).count()) === 0) break; // line gone

      const control = await findDecrement(rowForProduct(page, id).first());
      if (!control) {
        return {
          productUrl,
          status: 'error',
          detail: 'matched the cart line but found no decrement control in it',
          cartCountBefore: before ?? undefined,
          selectorUsed,
        };
      }
      selectorUsed = control.selector;

      const countBeforeClick = await readCartCount(page);
      if (!(await clickWithCascade(control.locator))) {
        return {
          productUrl,
          status: 'error',
          detail: 'found the decrement control but every click strategy failed',
          selectorUsed,
          cartCountBefore: before ?? undefined,
        };
      }

      // Removing the last unit reveals an inline confirmation — complete it.
      const confirm = page.locator(CONFIRM_REMOVE_SELECTOR).first();
      if (await appearsWithin(confirm, CONFIRM_APPEAR_MS)) {
        selectorUsed = CONFIRM_REMOVE_SELECTOR;
        await clickWithCascade(confirm);
      }

      const progressed = await waitForProgress(page, id, countBeforeClick);
      if (!progressed) break; // stalled — a click that changed nothing (blocked)
    }

    const gone = (await rowForProduct(page, id).count()) === 0;
    const after = await readCartCount(page);
    return { ...classify(gone, before, after, watch.status(), selectorUsed), productUrl };
  } finally {
    watch.stop();
  }
}

/**
 * Turn the observed evidence into a typed result.
 *
 * @param rowGone - Whether the cart line is no longer present
 * @param before - Cart item count read before removal (null if unreadable)
 * @param after - Cart item count read after removal (null if unreadable)
 * @param mutationStatus - HTTP status of the cart-mutation GraphQL response (0 if none seen)
 * @param selector - The selector used for the decrement/remove control (undefined if none matched)
 * @returns The classified result, minus the `productUrl` the caller attaches
 */
function classify(
  rowGone: boolean,
  before: number | null,
  after: number | null,
  mutationStatus: number,
  selector: string | undefined,
): Omit<RemoveFromCartResult, 'productUrl'> {
  const base = {
    selectorUsed: selector,
    cartCountBefore: before ?? undefined,
    cartCountAfter: after ?? undefined,
  };
  if (rowGone) {
    return { ...base, status: 'removed', detail: 'cart line removed' };
  }
  if (mutationStatus === 401 || mutationStatus === 403) {
    return {
      ...base,
      status: 'blocked',
      detail: `cart mutation rejected (HTTP ${mutationStatus}) — bot/auth block; run on Browserbase`,
    };
  }
  if (before !== null && after !== null && after < before) {
    return { ...base, status: 'unknown', detail: `cart shrank ${before} → ${after} but the line remains` };
  }
  return {
    ...base,
    status: 'unknown',
    detail: `clicked decrement but the line remained (before=${before}, after=${after}, mutation=${mutationStatus || 'none'})`,
  };
}

/**
 * The cart line whose product link carries this product id.
 *
 * @param page - The live page holding the cart
 * @param id - The product id to match in cart-line product links
 * @returns A locator for the matching cart line
 */
function rowForProduct(page: Page, id: string): Locator {
  const needle = page.locator(`a[href*="/product-detail/"][href*="/${id}"]`);
  const scoped = page.locator('[data-qe-id="cartItems"] li[data-qe-id="itemRow"]').filter({ has: needle });
  // Fall back to every item row if the `cartItems` wrapper isn't present (mirrors
  // the cart scraper's fallback), still matching by id.
  return page.locator('li[data-qe-id="itemRow"]').filter({ has: needle }).or(scoped);
}

/**
 * First visible decrement control in `row`, trying selectors in priority order.
 *
 * @param row - The cart-line locator to search within
 * @returns The matching control's locator and the selector that found it, or null when none is visible
 */
async function findDecrement(row: Locator): Promise<{ locator: Locator; selector: string } | null> {
  for (const selector of DECREMENT_SELECTORS) {
    const matches = row.locator(selector);
    const count = await matches.count();
    for (let i = 0; i < count; i++) {
      const candidate = matches.nth(i);
      if (await candidate.isVisible().catch(() => false)) {
        return { locator: candidate, selector };
      }
    }
  }
  return null;
}

/**
 * Whether `locator` becomes visible within `timeoutMs` (polled, never throws).
 *
 * @param locator - The element to wait for
 * @param timeoutMs - How long to wait for visibility, in milliseconds
 * @returns True if it became visible in time, false otherwise
 */
async function appearsWithin(locator: Locator, timeoutMs: number): Promise<boolean> {
  return locator
    .waitFor({ state: 'visible', timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
}

/**
 * Wait for a single decrement to take effect: the line vanishes or the count drops.
 *
 * @param page - The live page holding the cart
 * @param id - The product id whose cart line is being decremented
 * @param countBeforeClick - The cart count read just before the decrement (null if unreadable)
 * @returns True once the line is gone or the count dropped, false if it stalled past the budget
 */
async function waitForProgress(page: Page, id: string, countBeforeClick: number | null): Promise<boolean> {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await rowForProduct(page, id).count()) === 0) return true;
    const now = await readCartCount(page);
    if (countBeforeClick !== null && now !== null && now < countBeforeClick) return true;
    await page.waitForTimeout(VERIFY_POLL_MS);
  }
  return false;
}

/**
 * Trailing numeric id of a product URL (the segment shared by search and cart links).
 *
 * @param url - The product URL to parse
 * @returns The trailing numeric id, or null when the URL carries none or is unparseable
 */
function productId(url: string): string | null {
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const digits = last.match(/\d+/);
    return digits ? digits[0] : null;
  } catch {
    return null;
  }
}
