/**
 * Pantry staples: a curated set of shelf-stable basics a cook almost always
 * already has, so the shopping flow can skip them rather than search HEB for
 * "water" or "salt". Kept conservative — only truly shelf-stable items, never
 * perishables like butter, cream, milk, or eggs, which a run should still shop.
 *
 * A curated static set (not an LLM call) keeps the plan step predictable and
 * cheap: the same recipe skips the same staples every run.
 */
import type { Ingredient } from './normalizeIngredients.js';

/** Shelf-stable basics to skip, each in the same normalized form `normalize` produces. */
const STAPLES: ReadonlySet<string> = new Set([
  'salt',
  'kosher salt',
  'sea salt',
  'pepper',
  'black pepper',
  'sugar',
  'granulated sugar',
  'brown sugar',
  'flour',
  'all-purpose flour',
  'water',
  'baking soda',
  'baking powder',
  'vanilla extract',
  'olive oil',
  'vegetable oil',
  'canola oil',
  'cooking spray',
  'cinnamon',
  'cumin',
  'paprika',
  'garlic powder',
  'onion powder',
  'chili powder',
  'oregano',
  'basil',
  'thyme',
  'nutmeg',
]);

/**
 * Whether an ingredient is a pantry staple the run can skip. True when any of the
 * ingredient's search terms, normalized, matches the curated staples set.
 *
 * @param ingredient - The recipe ingredient to test
 * @returns True when a normalized search term is a curated staple
 */
export function isPantryStaple(ingredient: Ingredient): boolean {
  return ingredient.searchTerms.some((term) => STAPLES.has(normalize(term)));
}

/**
 * Normalize a search term for staple matching: lowercase, trim, and collapse
 * internal whitespace, so "  All-Purpose  Flour " matches "all-purpose flour".
 *
 * @param term - The raw search term
 * @returns The normalized form
 */
function normalize(term: string): string {
  return term.toLowerCase().trim().replace(/\s+/g, ' ');
}
