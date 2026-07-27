/**
 * Add-to-cart action: put a product in the signed-in account's cart by driving
 * HEB's own add-to-cart control, then verifying the cart actually changed.
 *
 * Why deterministic (no LLM): every HEB product card and product page renders an
 * add-to-cart button behind the stable `data-qe-id="addToCart"` QA hook, so the
 * click is a plain selector action — mirroring AutoApply's `submitForm`: find the
 * control by a priority list of selectors, click it through a trust cascade
 * (trusted → force → synthetic), then classify the outcome by evidence rather
 * than trusting the click. The agent is not needed to press a button a selector
 * already identifies exactly; the `add_to_cart` tool just wraps this so the agent
 * can call it.
 *
 * Why verify by the header cart count: the add is a GraphQL `cartItemV2` mutation,
 * so the truthful signal that it worked is the cart growing. We read the count
 * before and after and poll for an increase, and we watch the cart-mutation
 * GraphQL status so a bot/auth rejection (Imperva 401 — see `browserbase.ts`) is
 * reported as `blocked` instead of a silent no-op. We never claim success we
 * didn't observe.
 *
 * Two scopes, per how the caller found the product:
 *  - product page (navigate to a `productUrl`): the buy box is `productDetails`,
 *    which excludes the "related items" carousels that also carry add buttons.
 *  - search results grid: the specific `productCard` whose product link matches
 *    the target `productUrl`.
 */
import type { Locator, Page } from 'playwright-core';
import {
  CART_SETTLE_TIMEOUT_MS,
  clickWithCascade,
  gotoWithRetry,
  readCartCount,
  watchCartMutation,
} from './cartCommon.js';

/** How long to poll for the cart count to reflect the add before giving up. */
const VERIFY_TIMEOUT_MS = CART_SETTLE_TIMEOUT_MS;
const VERIFY_POLL_MS = 500;

/**
 * Priority list of add-to-cart selectors, most specific first. Keyed off HEB's
 * stable QA hook, with generic fallbacks (universal, not layout-specific) — the
 * same defensive shape the read-only extractors use.
 */
export const ADD_TO_CART_SELECTORS: readonly string[] = [
  'button[data-qe-id="addToCart"]',
  'button[data-component="add-to-cart-button-component"]',
  'button[aria-label^="Add to cart" i]',
  'button:has-text("Add to cart")',
];

/** How an add-to-cart attempt turned out. */
export type AddToCartStatus =
  | 'added' // verified: cart count increased and/or the mutation returned 200
  | 'blocked' // the add fired but the API rejected it (bot/auth — e.g. Imperva 401)
  | 'not-found' // no add-to-cart control found in scope (may already be in cart)
  | 'unknown' // clicked, but no observable confirmation and no clear rejection
  | 'error'; // navigation failed or the control could not be clicked

/** Result of one add-to-cart attempt. Mirrors AutoApply's `SubmitResult` shape. */
export interface AddToCartResult {
  /** The product URL acted on, when the caller supplied one. */
  productUrl?: string;
  status: AddToCartStatus;
  /** Human-readable explanation, for logs and reports. */
  detail: string;
  /** Cart item count before the click, when it could be read. */
  cartCountBefore?: number;
  /** Cart item count after the click, when it could be read. */
  cartCountAfter?: number;
  /** The selector that matched the add-to-cart control, when one did. */
  selectorUsed?: string;
}

/**
 * Add a product to the cart by navigating to its product page and clicking the
 * main add-to-cart control. `productUrl` should be an absolute HEB product-detail
 * URL (as emitted by the search/orders/cart scrapers). Never throws — every
 * failure comes back as a typed result.
 *
 * @param page - The live page (a Browserbase session, for the cart API to accept the write)
 * @param productUrl - Absolute HEB product-detail URL to add
 * @returns A typed result describing the outcome (added/blocked/not-found/unknown/error)
 */
export async function addProductToCart(page: Page, productUrl: string): Promise<AddToCartResult> {
  const navigated = await gotoWithRetry(page, productUrl, '[data-qe-id="addToCart"]');
  if (!navigated) {
    return { productUrl, status: 'error', detail: `could not load ${productUrl}` };
  }
  // The buy box is `productDetails`; scoping to it excludes the "related items"
  // carousels on the page, which carry their own add-to-cart buttons.
  const scope = page.locator('[data-qe-id="productDetails"]').first();
  const hasScope = (await scope.count()) > 0;
  const result = await addWithinScope(page, hasScope ? scope : page.locator('body'));
  return { ...result, productUrl };
}

/**
 * Add a product to the cart from a search results grid already open on `page`,
 * by locating the result card whose product link matches `productUrl` and
 * clicking that card's add-to-cart control. Use this when the caller is already
 * on a results page and wants to avoid a per-product navigation.
 *
 * @param page - The live page, already on the search results grid
 * @param productUrl - Absolute product URL identifying which result card to add
 * @returns A typed result; `not-found` when no card matches the URL
 */
export async function addCardToCart(page: Page, productUrl: string): Promise<AddToCartResult> {
  const card = cardForProduct(page, productUrl);
  if ((await card.count()) === 0) {
    return { productUrl, status: 'not-found', detail: 'no result card matched the product URL on this page' };
  }
  const result = await addWithinScope(page, card.first());
  return { ...result, productUrl };
}

/**
 * The result card on the current grid whose product link points at `productUrl`.
 *
 * @param page - The live page holding the results grid
 * @param productUrl - The product URL to match (matched by pathname when parseable)
 * @returns A locator for the matching result card
 */
function cardForProduct(page: Page, productUrl: string): Locator {
  let pathname = productUrl;
  try {
    pathname = new URL(productUrl).pathname;
  } catch {
    /* use the raw string as a fallback needle */
  }
  return page
    .locator('[data-qe-id="productCard"]')
    .filter({ has: page.locator(`a[href*="${pathname}"]`) });
}

/**
 * Find the add-to-cart control within `scope`, click it through the trust
 * cascade, and classify the outcome by whether the cart count grew (with the
 * GraphQL mutation status as corroboration).
 *
 * @param page - The live page, used to read the cart count and watch cart mutations
 * @param scope - The locator to search for the add-to-cart control (buy box or result card)
 * @returns A typed result classifying the outcome
 */
async function addWithinScope(page: Page, scope: Locator): Promise<AddToCartResult> {
  const before = await readCartCount(page);
  const watch = watchCartMutation(page);

  try {
    const found = await findAddButton(scope);
    if (!found) {
      // No add button — often means the item is already in the cart (the control
      // becomes a quantity stepper). Report that distinctly when we can see it.
      const hasStepper = (await scope.locator('[data-qe-id="cartQuantityCounterValue"]').count()) > 0;
      return {
        status: hasStepper ? 'unknown' : 'not-found',
        detail: hasStepper
          ? 'no add-to-cart button (a quantity stepper is present — likely already in the cart)'
          : 'no add-to-cart control found in scope',
        cartCountBefore: before ?? undefined,
      };
    }

    const clicked = await clickWithCascade(found.locator);
    if (!clicked) {
      return {
        status: 'error',
        detail: 'found the add-to-cart control but every click strategy failed',
        selectorUsed: found.selector,
        cartCountBefore: before ?? undefined,
      };
    }

    const after = await pollCartIncrease(page, before);
    return classify(before, after, watch.status(), found.selector);
  } finally {
    watch.stop();
  }
}

/**
 * Turn the observed evidence into a typed result.
 *
 * @param before - Cart item count read before the click (null if unreadable)
 * @param after - Cart item count read after the click (null if unreadable)
 * @param mutationStatus - HTTP status of the cart-mutation GraphQL response (0 if none seen)
 * @param selector - The selector that matched the add-to-cart control
 * @returns The classified add-to-cart result
 */
function classify(
  before: number | null,
  after: number | null,
  mutationStatus: number,
  selector: string,
): AddToCartResult {
  const base = {
    selectorUsed: selector,
    cartCountBefore: before ?? undefined,
    cartCountAfter: after ?? undefined,
  };
  if (before !== null && after !== null && after > before) {
    return { ...base, status: 'added', detail: `cart grew ${before} → ${after}` };
  }
  if (mutationStatus === 200) {
    return { ...base, status: 'added', detail: 'cartItem mutation returned 200' };
  }
  if (mutationStatus === 401 || mutationStatus === 403) {
    return {
      ...base,
      status: 'blocked',
      detail: `cart mutation rejected (HTTP ${mutationStatus}) — bot/auth block; run on Browserbase`,
    };
  }
  return {
    ...base,
    status: 'unknown',
    detail: `clicked add-to-cart but saw no cart change (before=${before}, after=${after}, mutation=${mutationStatus || 'none'})`,
  };
}

/**
 * First visible add-to-cart control in `scope`, trying selectors in priority order.
 *
 * @param scope - The locator to search within
 * @returns The matching control's locator and the selector that found it, or null when none is visible
 */
async function findAddButton(scope: Locator): Promise<{ locator: Locator; selector: string } | null> {
  for (const selector of ADD_TO_CART_SELECTORS) {
    const matches = scope.locator(selector);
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
 * Poll the cart count until it exceeds `before` or the verify budget elapses.
 *
 * @param page - The live page whose cart count is polled
 * @param before - The pre-click cart count to beat (null if it was unreadable)
 * @returns The latest cart count read (the increased value if seen, else the last reading)
 */
async function pollCartIncrease(page: Page, before: number | null): Promise<number | null> {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS;
  let latest = await readCartCount(page);
  while (Date.now() < deadline) {
    if (before !== null && latest !== null && latest > before) return latest;
    await page.waitForTimeout(VERIFY_POLL_MS);
    latest = await readCartCount(page);
  }
  return latest;
}
