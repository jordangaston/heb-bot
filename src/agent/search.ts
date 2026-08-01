/**
 * Product-search scraper: run an HEB search, walk the result pages, and return
 * every result card as a structured record with its product link and photo.
 *
 * Why deterministic (no LLM): like the cart and order history, an HEB search
 * results page is stable, structured DOM behind a login — the only hard part is
 * *being* signed in, which `ensureLoggedIn` already owns. Once authenticated,
 * reading the result grid is a plain DOM extraction, so we do it in-page
 * (mirroring `extractCartInPage`) rather than spending agent steps and tokens on
 * something a query selector answers exactly. The agent is used only for login.
 *
 * Why `productUrl` and `imageUrl` are the guaranteed fields: every result card is
 * a product link wrapped around a product image, so both are always present and
 * unambiguous. The other fields (name, price, size) are read from HEB's stable
 * `data-qe-id`/`data-component` QA hooks on each `productCard`, and omitted when a
 * hook is absent — we never invent a value. A card missing either guaranteed
 * field is skipped (and counted to stderr), so a returned item always carries both.
 *
 * Why URL-driven filters: HEB's search is a plain GET surface — `q`, `sortBy`,
 * `sortDirection`, `page`, plus arbitrary filter params (brand, category,
 * nutrition, …). We build the URL from those verbatim so any filter HEB supports
 * works without a code change; the caller decides which to pass.
 *
 * Why dedup-by-`productUrl` drives paging: the result grid is an SPA that clamps
 * an out-of-range `page` to the last real page, so a naive "bump page until it
 * 404s" loop would spin forever on the final page. Instead we bump `page` and
 * stop the first time a page yields no *new* product URLs — and a `MAX_PAGES`
 * cap backstops even that.
 */
import type { Page } from 'playwright-core';
import { ensureLoggedIn } from './login.js';
import type { AgentContext } from './types.js';

/** HEB's search endpoint; the query and all filters ride in the query string. */
const SEARCH_URL_BASE = 'https://www.heb.com/search';

/** How long to let each SPA-rendered results page settle before extracting. */
const SETTLE_TIMEOUT_MS = 8_000;

/** Hard cap on pages walked, so a mis-behaving pager can never loop forever. */
const MAX_PAGES = 50;

/** How many times to retry a results-page navigation before giving up on it. */
const GOTO_RETRIES = 3;

/**
 * One result card from an HEB search. `productUrl` and `imageUrl` are always
 * present; every other field appears only when the card reliably printed it — we
 * never invent a value.
 */
export interface SearchItem {
  /** Absolute URL of the item's product page. Always present. */
  productUrl: string;
  /** Absolute URL of the item's product image. Always present. */
  imageUrl: string;
  /** Item name as printed, when present. */
  name?: string;
  /** Price as printed, currency symbol included (e.g. "$5.10"), when present. */
  price?: string;
  /** Package size/unit parsed from the title (e.g. "1 gal", "12 oz"), when present. */
  size?: string;
}

/**
 * A search request. Only `query` is required. `page` selects a single page to
 * scrape (and disables walking); leaving it unset walks every page from 1.
 * `filters` is any extra HEB query param (brand, category, nutrition, …), passed
 * through verbatim so new filters need no code change here.
 */
export interface SearchOptions {
  /** The search text (the `q` param). Required. */
  query: string;
  /** HEB `sortBy` key (e.g. "PRICE"), when set. */
  sortBy?: string;
  /** HEB `sortDirection` (e.g. "ASC" / "DESC"), when set. */
  sortDirection?: string;
  /** Arbitrary extra filter params appended to the URL verbatim. */
  filters?: Record<string, string>;
  /** When set, scrape only this one page and stop (no walking). */
  page?: number;
}

/**
 * Ensure we're signed in, then run the search and return its result items as one
 * array. Throws if login could not be established — the caller (the CLI) turns
 * that into a non-zero exit — so a returned array always reflects a genuinely
 * authenticated scrape. Returns an empty array when the search has no results.
 *
 * Pass `skipLogin` when the caller has already established login on this session
 * (e.g. a batch loop that logged in once up front): the per-search `/my-account`
 * round-trip is then skipped, which on an ephemeral remote session is the
 * difference between finishing the batch and burning the session on re-checks.
 *
 * @param ctx - The run context; its `page` is navigated and (unless skipped) its login is ensured
 * @param options - The search request (query plus optional sort/filters/page)
 * @param runOptions - Run controls; `skipLogin` bypasses the login check when already authenticated
 * @returns The result items across all walked pages; empty when there are no results
 * @throws If login could not be established (and `skipLogin` was not set)
 */
export async function fetchSearchResults(
  ctx: AgentContext,
  options: SearchOptions,
  runOptions: { skipLogin?: boolean } = {},
): Promise<SearchItem[]> {
  if (!runOptions.skipLogin) {
    const outcome = await ensureLoggedIn(ctx);
    console.error(`[search] login: ${outcome.status} — ${outcome.detail}`);
    if (outcome.status === 'failed') {
      throw new Error(`Cannot search — not signed in: ${outcome.detail}`);
    }
  }

  const { page } = ctx;
  const items: SearchItem[] = [];
  // Dedupe across pages by product URL: if the pager clamps an out-of-range page
  // to the last real one (SPAs often do), a repeat page yields only-seen items
  // and we stop, instead of appending the same items forever.
  const seen = new Set<string>();

  // A `page` option means "just that page"; otherwise walk from page 1.
  const walk = options.page === undefined;
  const startPage = options.page ?? 1;

  let pagesWalked = 0;
  for (let pageNum = startPage; ; pageNum++) {
    const url = buildSearchUrl(options, pageNum);
    const pageItems = await extractSearchPage(page, url);
    const fresh = pageItems.filter((item) => !seen.has(item.productUrl));
    console.error(`[search] page ${pageNum}: ${pageItems.length} found, ${fresh.length} new`);

    for (const item of fresh) {
      seen.add(item.productUrl);
      items.push(item);
    }
    pagesWalked++;

    if (!walk) break; // single-page mode: one page and done
    if (fresh.length === 0) break; // natural stop: nothing new on this page
    if (pagesWalked >= MAX_PAGES) {
      console.error(`[search] hit the ${MAX_PAGES}-page safety cap; stopping (there may be more).`);
      break;
    }
  }

  console.error(`[search] done: ${items.length} item(s) across ${pagesWalked} page(s)`);
  return items;
}

/**
 * Build a search URL from the options and a page number, encoding every param.
 *
 * @param options - The search request (query, sort keys, and extra filters)
 * @param pageNum - The 1-based page number to request
 * @returns The fully-encoded search URL
 */
function buildSearchUrl(options: SearchOptions, pageNum: number): string {
  const params = new URLSearchParams();
  params.set('q', options.query);
  if (options.sortBy) params.set('sortBy', options.sortBy);
  if (options.sortDirection) params.set('sortDirection', options.sortDirection);
  for (const [key, value] of Object.entries(options.filters ?? {})) params.set(key, value);
  params.set('page', String(pageNum));
  return `${SEARCH_URL_BASE}?${params.toString()}`;
}

/**
 * Navigate to one results page, let the SPA settle, and extract its items. A
 * navigation that aborts (HEB occasionally aborts the first hit to /search) is
 * retried a bounded number of times; if it still fails, this page yields `[]`
 * rather than aborting the whole walk — the caller treats an empty page as the
 * stop condition.
 *
 * @param page - The Playwright page to navigate and extract from
 * @param url - The results-page URL to load
 * @returns The result items on the page; empty when navigation fails or nothing matched
 */
async function extractSearchPage(page: Page, url: string): Promise<SearchItem[]> {
  console.error(`[search] goto ${url}`);
  for (let attempt = 1; attempt <= GOTO_RETRIES; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      break;
    } catch (err) {
      const msg = (err as Error).message.split('\n')[0];
      if (attempt === GOTO_RETRIES) {
        console.error(`[search] goto failed after ${attempt} attempt(s): ${msg}`);
        return [];
      }
      console.error(`[search] goto attempt ${attempt} failed (${msg}); retrying`);
      await page.waitForTimeout(1_000);
    }
  }
  // The grid is SPA-rendered; give the network a moment to quiesce, then wait for
  // the first result card so we read a populated grid rather than an empty shell.
  // Both waits are soft: a no-results search never renders a card, so we fall
  // through after the timeout and return [] (mirrors cart.ts / orders.ts).
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  await page.waitForSelector('[data-qe-id="productCard"]', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});

  const { items, skipped } = await page.evaluate(extractSearchInPage);
  if (skipped > 0) {
    console.error(`[search] skipped ${skipped} card(s) missing productUrl/imageUrl`);
  }
  return items;
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module scope,
 * only DOM globals (mirrors `extractCartInPage`). Returns every result card that
 * carries both guaranteed fields, plus a count of cards skipped for missing one.
 *
 * @returns The extracted `items` plus the `skipped` count of incomplete cards
 */
function extractSearchInPage(): { items: SearchItem[]; skipped: number } {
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
   * A src we should not trust as the real image (inline data or a spacer/placeholder).
   *
   * @param src - The image src to test
   * @returns True when the src is inline data or a known placeholder/spacer
   */
  function isPlaceholder(src: string): boolean {
    return src.startsWith('data:') || /1x1|placeholder|blank|spacer|transparent/i.test(src);
  }

  /**
   * The product-page link for a card: the first product-detail anchor within it.
   *
   * @param card - The result-card node to search
   * @returns The card's absolute product URL, or undefined when none
   */
  function productUrlIn(card: ParentNode): string | undefined {
    for (const anchor of Array.from(card.querySelectorAll('a[href*="/product-detail/"], a[href*="/product"]'))) {
      const url = absUrl(anchor.getAttribute('href'));
      if (url) return url;
    }
    return undefined;
  }

  /**
   * Absolute product-image URL for a card. Prefers the resolved `src`, but falls
   * back to lazy-load attributes (`data-src`, then the first `srcset` entry) when
   * `src` is a placeholder — so a not-yet-loaded image still yields a real URL
   * (mirrors `imageUrlIn` in the cart extractor).
   *
   * @param card - The result-card node to search
   * @returns The absolute image URL, or undefined when none is usable
   */
  function imageUrlIn(card: ParentNode): string | undefined {
    const img =
      card.querySelector('[data-component="product-image-wrapper"] img') ?? card.querySelector('img');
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
   * Item name from the card's title hook (text, else title, else aria-label).
   *
   * @param card - The result-card node to read the title hook from
   * @returns The item name, or undefined when the card has no name hook/text
   */
  function nameIn(card: ParentNode): string | undefined {
    const el = card.querySelector('[data-qe-id="productTitle"]');
    if (!el) return undefined;
    const text = clean(el.textContent) || clean(el.getAttribute('title')) || clean(el.getAttribute('aria-label'));
    return text || undefined;
  }

  /**
   * Price as printed. Prefers the explicit sale/current-price element so a
   * struck-through list price never wins, then falls back to the first money in
   * the whole price block.
   *
   * @param card - The result-card node to search
   * @returns The price as printed (currency included), or undefined when absent
   */
  function priceIn(card: ParentNode): string | undefined {
    const el =
      card.querySelector('[data-component="product-price-sale-price"]') ??
      card.querySelector('[data-qe-id="productPrice"]');
    if (!el) return undefined;
    const money = clean(el.textContent).match(/\$\s?\d[\d,]*\.\d{2}/);
    return money ? money[0].replace(/\s+/g, '') : undefined;
  }

  /**
   * Package size parsed from the title's trailing segment, when it reads as a
   * unit (HEB titles print size after the last comma, e.g. "…, 1 gal"). There is
   * no dedicated size hook on the card, so this is the only reliable source.
   *
   * @param card - The result-card node whose title is parsed
   * @returns The package size/unit, or undefined when the tail isn't a unit
   */
  function sizeIn(card: ParentNode): string | undefined {
    const title = clean(card.querySelector('[data-qe-id="productTitle"]')?.textContent);
    const comma = title.lastIndexOf(',');
    if (comma === -1) return undefined;
    const tail = title.slice(comma + 1).trim();
    const unit = /^[\d./\s-]*\d\s*(ct|count|oz|fl\s?oz|lb|lbs|gal|gallon|kg|mg|ml|l|liter|litre|pk|pack|ea|each|qt|pt|dozen|doz|g)\b/i;
    return unit.test(tail) ? tail : undefined;
  }

  // Result cards are `[data-qe-id="productCard"]` inside the `productCardContainer`
  // results grid. Scope to that grid so any recommendation/carousel cards outside
  // it are never counted as results; fall back to every card only if the grid
  // wrapper is absent.
  let cards = Array.from(
    document.querySelectorAll('[data-qe-id="productCardContainer"] [data-qe-id="productCard"]'),
  );
  if (cards.length === 0) {
    cards = Array.from(document.querySelectorAll('[data-qe-id="productCard"]'));
  }

  const items: SearchItem[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const card of cards) {
    const productUrl = productUrlIn(card);
    const imageUrl = imageUrlIn(card);
    // productUrl and imageUrl are the two guaranteed fields — skip (and count) any
    // card missing either rather than emit a half-identified item.
    if (!productUrl || !imageUrl) {
      skipped++;
      continue;
    }
    if (seen.has(productUrl)) continue; // guard against a product rendering twice in one grid
    seen.add(productUrl);

    const item: SearchItem = { productUrl, imageUrl };
    const name = nameIn(card);
    if (name) item.name = name;
    const price = priceIn(card);
    if (price) item.price = price;
    const size = sizeIn(card);
    if (size) item.size = size;
    items.push(item);
  }
  return { items, skipped };
}
