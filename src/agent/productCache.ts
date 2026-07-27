/**
 * Persistent, cross-run cache of product details, keyed by HEB product id.
 *
 * Why: a product's page (description, ingredients, nutrition) is effectively
 * static, and the same products recur across orders and across nightly runs.
 * Fetching every unique product on every run is the slowest part of the scrape
 * (~1k navigations), so we persist what we've read and only navigate to products
 * we haven't seen before. Nothing cached here is price- or stock-sensitive (the
 * per-order price lives on the order row, not the product page), so entries never
 * expire on their own — delete `.heb-cache/products.json` to force a refresh.
 *
 * Writes are atomic (temp file + rename) so a crash mid-run can never leave a
 * half-written cache behind.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ProductDetails } from './orders.js';

/** Where the cache lives. Sibling of `.heb-profile`; gitignored. */
const CACHE_FILE = resolve('.heb-cache/products.json');

/** In-memory view of the cache: product id → its details. */
export type ProductCache = Map<string, ProductDetails>;

/**
 * Load the on-disk cache; an empty map when it is absent or unreadable.
 *
 * @returns The product cache read from disk, or an empty map on any failure
 */
export function loadProductCache(): ProductCache {
  try {
    if (!existsSync(CACHE_FILE)) return new Map();
    const raw = JSON.parse(readFileSync(CACHE_FILE, 'utf8')) as Record<string, ProductDetails>;
    return new Map(Object.entries(raw));
  } catch {
    return new Map();
  }
}

/**
 * Persist the cache atomically, creating the directory on first write.
 *
 * @param cache - The in-memory product cache to write to disk
 */
export function saveProductCache(cache: ProductCache): void {
  mkdirSync(dirname(CACHE_FILE), { recursive: true });
  const obj: Record<string, ProductDetails> = {};
  for (const [id, details] of cache) obj[id] = details;
  const tmp = `${CACHE_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  renameSync(tmp, CACHE_FILE);
}

/**
 * HEB product id from a product URL: the trailing numeric path segment (matching
 * the in-page `productId` the extractor records). Undefined when the URL carries
 * no numeric id, so such products are simply never cached.
 *
 * @param productUrl - The product URL to read the id from
 * @returns The trailing numeric id, or undefined when the URL has none
 */
export function productIdFromUrl(productUrl: string): string | undefined {
  try {
    const segments = new URL(productUrl).pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const digits = last.match(/\d+/);
    return digits ? digits[0] : undefined;
  } catch {
    return undefined;
  }
}
