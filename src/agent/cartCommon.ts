/**
 * Shared helpers for the cart write actions (add / remove). Both drive HEB's own
 * cart controls by deterministic QA hooks and both must run on Browserbase (the
 * local stealth browser is Imperva-blocked on the GraphQL cart API — see
 * `browserbase.ts`), so the mechanics they share live here once.
 */
import type { Locator, Page } from 'playwright-core';

/** How long to let a cart page settle before acting/verifying. */
export const CART_SETTLE_TIMEOUT_MS = 8_000;

/**
 * Item count from the header cart button's aria-label ("N items in your cart").
 *
 * @param page - The live page to read the cart badge from
 * @returns The item count, or null when the badge is absent or unparseable
 */
export async function readCartCount(page: Page): Promise<number | null> {
  return page
    .evaluate(() => {
      (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;
      const label = document.querySelector('[data-qe-id="headerCartButtonDesktop"]')?.getAttribute('aria-label') ?? '';
      const match = label.match(/(\d+)\s+items?\s+in your cart/i);
      return match ? Number(match[1]) : null;
    })
    .catch(() => null);
}

/**
 * Click through a trust cascade (mirrors AutoApply's `clickSubmitWithCascade`):
 * trusted Playwright click, then force (bypass actionability), then a synthetic
 * `el.click()`. Returns whether any strategy landed.
 *
 * @param locator - The element to click
 * @returns Whether any of the click strategies succeeded
 */
export async function clickWithCascade(locator: Locator): Promise<boolean> {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await locator.click({ timeout: 5_000 });
    return true;
  } catch {
    try {
      await locator.click({ timeout: 5_000, force: true });
      return true;
    } catch {
      try {
        await locator.evaluate((el) => (el as HTMLElement).click());
        return true;
      } catch {
        return false;
      }
    }
  }
}

/**
 * Navigate to a cart-related page, retrying the occasional aborted first hit HEB
 * returns, and softly waiting for the network to quiesce and (optionally) a
 * settle selector to appear. Returns whether navigation ultimately succeeded.
 *
 * @param page - The live page to navigate
 * @param url - The cart-related URL to load
 * @param settleSelector - Optional selector to softly wait for after load
 * @returns Whether navigation ultimately succeeded within the retry budget
 */
export async function gotoWithRetry(page: Page, url: string, settleSelector?: string): Promise<boolean> {
  console.log(`[cart] goto ${url}`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForLoadState('networkidle', { timeout: CART_SETTLE_TIMEOUT_MS }).catch(() => {});
      if (settleSelector) {
        await page.waitForSelector(settleSelector, { timeout: CART_SETTLE_TIMEOUT_MS }).catch(() => {});
      }
      return true;
    } catch (err) {
      const msg = (err as Error).message.split('\n')[0];
      if (attempt === 3) {
        console.error(`[cart] goto failed after ${attempt} attempts: ${msg}`);
        return false;
      }
      await page.waitForTimeout(1_000);
    }
  }
  return false;
}

/** A live view of the latest cart-mutation GraphQL status. */
export interface CartMutationWatch {
  /** HTTP status of the most recent cart-mutation response (0 if none seen). */
  status(): number;
  /** Detach the listener. */
  stop(): void;
}

/**
 * Watch the cart-mutation GraphQL responses (`cartItem*`, `removeCartItem`, …) so
 * a bot/auth rejection (Imperva 401/403) can be reported as `blocked` instead of
 * an unexplained no-op. Ignores read ops (e.g. `cartEstimated`).
 *
 * @param page - The live page whose GraphQL responses are watched
 * @returns A watch handle exposing the latest mutation status and a `stop` to detach
 */
export function watchCartMutation(page: Page): CartMutationWatch {
  let status = 0;
  const onResponse = (res: { url(): string; status(): number; request(): { postData(): string | null } }) => {
    if (!/\/graphql/i.test(res.url())) return;
    const operationName = (res.request().postData()?.match(/"operationName"\s*:\s*"([^"]+)"/) ?? [])[1] ?? '';
    if (/cartItem|removeCart|deleteCart/i.test(operationName)) status = res.status();
  };
  page.on('response', onResponse as never);
  return { status: () => status, stop: () => page.off('response', onResponse as never) };
}
