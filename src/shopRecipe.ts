/**
 * Shopping orchestrator: take a parsed `Recipe` and shop its ingredients into the
 * signed-in HEB cart, returning a `ShoppingReport` that accounts for every
 * ingredient.
 *
 * The flow is deterministic code over the existing primitives (`ensureLoggedIn`,
 * `fetchCart`, `fetchSearchResults`, `addProductToCart`); the only fuzzy step is
 * `selectProduct`, the one model call. It plans each ingredient (optional / pantry
 * / to-shop), ensures login once up front (a failed login returns early with no
 * adds), reads the baseline cart, then per to-shop ingredient searches, selects,
 * dedupes against the cart and this run, and adds. On the first `blocked` add it
 * stops hitting HEB — Imperva rate limiting is volume-based, so further attempts
 * would only be blocked too — and marks the rest `blocked`. A final cart read
 * verifies each add; an add HEB later disagrees with becomes `add-unverified`.
 */
import type { AgentContext } from './agent/types.js';
import type { Recipe } from './recipe.js';
import type { Ingredient } from './normalizeIngredients.js';
import type { SearchItem } from './agent/search.js';
import type { CartItem } from './agent/cart.js';
import type { AddToCartResult } from './agent/addToCart.js';
import { ensureLoggedIn } from './agent/login.js';
import { fetchCart } from './agent/cart.js';
import { fetchSearchResults } from './agent/search.js';
import { addProductToCart } from './agent/addToCart.js';
import { isPantryStaple } from './pantry.js';
import { selectProduct } from './selectProduct.js';

/** The disposition of one recipe ingredient after a shopping run. */
export type IngredientStatus =
  | 'added'
  | 'already-in-cart'
  | 'skipped-pantry'
  | 'skipped-optional'
  | 'no-candidate' // search returned nothing
  | 'no-match' // results existed, none was the ingredient
  | 'blocked' // cart write rejected by bot mitigation
  | 'error'
  | 'add-unverified'; // add reported success, cart disagrees

/** What happened to one ingredient, with the evidence behind it. */
export interface IngredientResult {
  ingredient: Ingredient;
  status: IngredientStatus;
  /** The chosen product, when one was selected. */
  product?: SearchItem;
  /** Selection reason or failure detail. */
  reason?: string;
  /** Pass-through of the add primitive's verdict, when an add was attempted. */
  addResult?: AddToCartResult;
}

/** The full account of a shopping run: per-ingredient results, cart snapshots, and totals. */
export interface ShoppingReport {
  recipe: { name: string; url?: string };
  results: IngredientResult[];
  cartBefore: CartItem[];
  cartAfter: CartItem[];
  summary: {
    added: number;
    alreadyInCart: number;
    skippedPantry: number;
    skippedOptional: number;
    unmet: number;
  };
}

/**
 * Shop a parsed recipe into the signed-in cart and report on every ingredient.
 * Assigns exactly one `IngredientStatus` per ingredient. Returns early (no adds)
 * when login fails. Stops adding after the first `blocked` write. Does not throw
 * for expected failures — they surface as ingredient statuses and cart snapshots.
 *
 * @param context - The run context; its `page` is signed in and driven
 * @param recipe - The parsed recipe to shop (already normalized upstream)
 * @returns The shopping report accounting for every ingredient
 */
export async function shopRecipe(context: AgentContext, recipe: Recipe): Promise<ShoppingReport> {
  const results: PlannedResult[] = recipe.ingredients.map(plan);

  const login = await ensureLoggedIn(context);
  if (login.status === 'failed') {
    for (const result of results) {
      if (result.status === 'shopPending') {
        result.status = 'error';
        result.reason = login.detail;
      }
    }
    return buildReport(recipe, results, [], []);
  }

  const cartBefore = await fetchCart(context);
  // Product keys known to be in the cart: the baseline, plus anything this run
  // adds. Dedupes both against the pre-existing cart and against earlier
  // ingredients in this same run that resolved to the same product. Keyed by
  // product id (not full URL) so a search card and a cart line for the same
  // product match despite differing slugs/query strings.
  const cartKeys = new Set(cartBefore.map((item) => productKey(item.productUrl)));
  let blocked = false;

  for (const result of results) {
    if (result.status !== 'shopPending') continue;

    if (blocked) {
      result.status = 'blocked';
      result.reason = 'skipped after an earlier cart write was blocked';
      continue;
    }

    // A transient search/selection failure (a model or network error) should sink
    // this one ingredient to `error`, not throw and abandon the rest of the run —
    // this function's contract is to report every ingredient, never throw.
    try {
      const searchResults = await searchIngredient(context, result.ingredient);
      if (searchResults.length === 0) {
        result.status = 'no-candidate';
        result.reason = 'search returned no results';
        continue;
      }

      const selection = await selectProduct(result.ingredient, searchResults);
      if (selection.index === null) {
        result.status = 'no-match';
        result.reason = selection.reason;
        continue;
      }
      // selectProduct guarantees a non-null index is in range, so this is a real result.
      const product = searchResults[selection.index];
      result.product = product;

      if (cartKeys.has(productKey(product.productUrl))) {
        result.status = 'already-in-cart';
        result.reason = selection.reason;
        continue;
      }

      const addResult = await addProductToCart(context.page, product.productUrl);
      result.addResult = addResult;
      result.reason = addResult.detail;
      if (addResult.status === 'added') {
        result.status = 'added';
        cartKeys.add(productKey(product.productUrl));
      } else if (addResult.status === 'blocked') {
        result.status = 'blocked';
        blocked = true;
      } else {
        result.status = 'error';
      }
    } catch (err) {
      result.status = 'error';
      result.reason = (err as Error).message;
    }
  }

  // Final verification read. If the session died mid-run (an ephemeral remote
  // browser can close under us), keep the per-ingredient results we already have
  // rather than throwing away the whole report — the adds we did make stand on the
  // add primitive's own cart-count evidence; we just can't re-verify them here.
  let cartAfter: CartItem[] = [];
  try {
    cartAfter = await fetchCart(context);
    const finalKeys = new Set(cartAfter.map((item) => productKey(item.productUrl)));
    for (const result of results) {
      if (result.status === 'added' && result.product && !finalKeys.has(productKey(result.product.productUrl))) {
        result.status = 'add-unverified';
      }
    }
  } catch (err) {
    console.error(`[shop] final cart read failed (${(err as Error).message}); reporting without re-verification`);
  }

  return buildReport(recipe, results, cartBefore, cartAfter);
}

/**
 * A result while the run is in progress: its status may still be the internal
 * `shopPending` placeholder. Every result carries a final `IngredientStatus` by the
 * time the report is built.
 */
type PlannedResult = Omit<IngredientResult, 'status'> & { status: IngredientStatus | 'shopPending' };

/**
 * Plan an ingredient's starting disposition: optional lines are skipped, pantry
 * staples are skipped, everything else is queued to shop.
 *
 * @param ingredient - The recipe ingredient
 * @returns The initial result, its status either skipped or pending a shop
 */
function plan(ingredient: Ingredient): PlannedResult {
  if (ingredient.optional) return { ingredient, status: 'skipped-optional' };
  if (isPantryStaple(ingredient)) return { ingredient, status: 'skipped-pantry' };
  return { ingredient, status: 'shopPending' };
}

/**
 * Stable key for matching the same product across surfaces (a search card vs a
 * cart line). HEB product URLs are `/product-detail/<slug>/<id>`; the trailing
 * numeric id is stable, while the slug and any query string can differ between the
 * two surfaces — so comparing full URLs misses real matches. Falls back to the
 * full pathname when no numeric id is present, and to the raw string when the URL
 * won't parse.
 *
 * @param productUrl - The product URL from either a search result or a cart line
 * @returns The product id when present, else the pathname, else the raw URL
 */
export function productKey(productUrl: string): string {
  try {
    const path = new URL(productUrl).pathname.replace(/\/+$/, '');
    const lastSegment = path.slice(path.lastIndexOf('/') + 1);
    return /^\d+$/.test(lastSegment) ? lastSegment : path;
  } catch {
    return productUrl;
  }
}

/**
 * Search the ingredient's terms in order and return the first non-empty result
 * set, or an empty array when every term found nothing.
 *
 * @param context - The run context to search within
 * @param ingredient - The ingredient whose search terms are tried in order
 * @returns The first non-empty result set, or `[]` when none matched
 */
async function searchIngredient(context: AgentContext, ingredient: Ingredient): Promise<SearchItem[]> {
  for (const term of ingredient.searchTerms) {
    // `shopRecipe` already ensured login once up front, so skip the per-search
    // login round-trip — on an ephemeral remote session those re-checks are the
    // difference between finishing the batch and burning the session on them.
    const results = await fetchSearchResults(context, { query: term, page: 1 }, { skipLogin: true });
    if (results.length > 0) return results;
  }
  return [];
}

/**
 * Assemble the final report, tallying the summary counts from the results.
 *
 * @param recipe - The shopped recipe (for the report's recipe stub)
 * @param results - The per-ingredient results, each with a final status
 * @param cartBefore - The baseline cart snapshot
 * @param cartAfter - The post-run cart snapshot
 * @returns The complete shopping report
 */
function buildReport(
  recipe: Recipe,
  results: PlannedResult[],
  cartBefore: CartItem[],
  cartAfter: CartItem[],
): ShoppingReport {
  const count = (status: IngredientStatus) => results.filter((r) => r.status === status).length;
  const unmet =
    count('no-candidate') + count('no-match') + count('blocked') + count('error') + count('add-unverified');

  // Every result carries a final IngredientStatus by now — the shopPending
  // placeholder is resolved during the run — so this narrowing is sound.
  const finalResults = results as IngredientResult[];

  return {
    recipe: { name: recipe.name, url: recipe.url },
    results: finalResults,
    cartBefore,
    cartAfter,
    summary: {
      added: count('added'),
      alreadyInCart: count('already-in-cart'),
      skippedPantry: count('skipped-pantry'),
      skippedOptional: count('skipped-optional'),
      unmet,
    },
  };
}
