/**
 * Recipe extractor: pull a recipe's structured data from a recipe page and return
 * it as a typed record — the front of the "shop a recipe" flow, whose ingredient
 * list feeds search.
 *
 * Why schema.org JSON-LD (no LLM, no DOM walking): virtually every recipe site
 * embeds a `<script type="application/ld+json">` block carrying a `Recipe` object
 * (name, ingredients, steps, times, yield) — it's what Google reads for rich
 * results, so sites keep it accurate. Reading that block is exact and free, so we
 * do it rather than scraping visible HTML or spending agent tokens guessing which
 * text is an ingredient. A site without a `Recipe` block throws, distinctly.
 *
 * Two phases, kept apart: `parseRecipeFromHtml` is a pure, deterministic
 * string→`ExtractedRecipe` function (testable with a fixture, no network) whose
 * ingredients are the raw source lines. `fetchRecipe` GETs the page, parses it,
 * then hands those lines to `normalizeIngredients` (the one LLM call) and
 * constructs the domain `Recipe` once, when both halves are in hand — the raw
 * `string[]` never escapes as a public shape. The fetch sends a browser-ish
 * User-Agent because some recipe hosts 403 an unadorned client.
 *
 * What we normalize and what we leave alone: HTML entities are decoded and
 * whitespace collapsed. Raw ingredient lines come straight from `recipeIngredient`
 * verbatim; turning them into structured `Ingredient`s is the LLM's job, isolated
 * in `normalizeIngredients`. Steps are the `recipeInstructions` texts as-authored
 * — we deliberately do NOT try to re-split a site that mashed all steps into one
 * blob, since that heuristic is fragile and step order isn't what shopping needs.
 */
import { normalizeIngredients } from './normalizeIngredients.js';
import type { Ingredient } from './normalizeIngredients.js';

/** The `application/ld+json` block(s), pulled from the page for `Recipe` discovery. */
const LD_JSON_RE = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

/** A browser-like UA; some recipe hosts 403 an unadorned fetch client. */
const FETCH_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/**
 * The metadata shared by a freshly-extracted recipe and the finished domain
 * recipe. Only `name` is guaranteed; every other field appears when the source's
 * `Recipe` object carried it — we never invent a value.
 */
interface RecipeMeta {
  /** Recipe title, as authored. Always present. */
  name: string;
  /** Canonical recipe URL, when the source provided one. */
  url?: string;
  /** Short description, when present. */
  description?: string;
  /** Primary image URL (the first, when the source lists several), when present. */
  image?: string;
  /** Servings/yield as printed (e.g. "8"), when present. */
  recipeYield?: string;
  /** Prep time as an ISO-8601 duration (e.g. "PT15M"), when present. */
  prepTime?: string;
  /** Cook time as an ISO-8601 duration, when present. */
  cookTime?: string;
  /** Total time as an ISO-8601 duration, when present. */
  totalTime?: string;
  /** Instruction step texts as authored (entities decoded), when present. */
  instructions?: string[];
  /** Calories per serving as printed (e.g. "525 kcal"), when present. */
  calories?: string;
  /** Aggregate rating, when the source carried one. */
  rating?: { value: string; count?: string };
}

/**
 * The deterministic extraction result: recipe metadata plus the raw ingredient
 * lines exactly as `recipeIngredient` printed them, before any LLM normalization.
 * This is what `parseRecipeFromHtml` returns; `fetchRecipe` turns it into a
 * `Recipe`.
 */
export interface ExtractedRecipe extends RecipeMeta {
  /** Ingredient lines verbatim from `recipeIngredient` (entities decoded). */
  ingredientLines: string[];
}

/**
 * The domain recipe: the same metadata, with ingredients normalized into
 * structured `Ingredient`s (search terms, measurements, optional flag). This is
 * the public shape the shopping flow consumes.
 */
export interface Recipe extends RecipeMeta {
  /** Structured, normalized ingredients — the payload the shopping flow consumes. */
  ingredients: Ingredient[];
}

/**
 * Fetch a recipe page and return the normalized domain `Recipe`: extract the
 * schema.org data deterministically, normalize its ingredient lines with one LLM
 * call, then construct the `Recipe` once from both halves. Throws on a non-OK HTTP
 * response or when the page carries no parseable `Recipe` block — the caller turns
 * either into a clear failure rather than shopping an empty list.
 *
 * @param url - The recipe page URL to fetch
 * @returns The domain recipe, with structured `Ingredient`s
 * @throws If the page can't be fetched (non-2xx) or has no `Recipe` JSON-LD
 */
export async function fetchRecipe(url: string): Promise<Recipe> {
  const response = await fetch(url, { headers: { 'user-agent': FETCH_USER_AGENT } });
  if (!response.ok) {
    throw new Error(`Cannot fetch recipe — HTTP ${response.status} ${response.statusText} for ${url}`);
  }
  const html = await response.text();

  // Two independent phases, then a single construction: parse the page's raw data,
  // normalize the ingredient lines, and build the Recipe once when both are ready.
  // The extracted lines are never mutated into the result — `meta` and
  // `ingredients` are assembled fresh here.
  const { ingredientLines, ...meta } = parseRecipeFromHtml(html, url);
  const ingredients = await normalizeIngredients(ingredientLines);
  return { ...meta, ingredients };
}

/**
 * Extract an `ExtractedRecipe` from a page's HTML. Pure (no network, no LLM), so
 * it can be tested against a saved fixture. Scans every `application/ld+json`
 * block, walks each for a `Recipe` object (including inside a `@graph`), and maps
 * the first one found; ingredients come back as the raw source lines.
 *
 * @param html - The full page HTML
 * @param sourceUrl - The page's URL, used only in the not-found error message
 * @returns The extracted recipe (metadata plus raw ingredient lines)
 * @throws If no block parses into a `Recipe` object
 */
export function parseRecipeFromHtml(html: string, sourceUrl = ''): ExtractedRecipe {
  for (const match of html.matchAll(LD_JSON_RE)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      // A malformed block isn't fatal — a page can carry several, and only one
      // needs to hold the Recipe. Skip this one and keep scanning.
      continue;
    }
    const node = findRecipeNode(parsed);
    if (node) return mapRecipe(node);
  }
  throw new Error(`No schema.org Recipe found${sourceUrl ? ` on ${sourceUrl}` : ''}`);
}

/**
 * Depth-first search for a `Recipe` node in parsed JSON-LD. Handles the three
 * shapes sites use: a bare `Recipe` object, an array of objects, and a
 * `@graph`-wrapped collection.
 *
 * @param node - A parsed JSON-LD value (object, array, or primitive)
 * @returns The first `Recipe`-typed object found, or null
 */
function findRecipeNode(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findRecipeNode(child);
      if (found) return found;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (hasType(record['@type'], 'Recipe')) return record;
    if ('@graph' in record) return findRecipeNode(record['@graph']);
  }
  return null;
}

/**
 * Whether a JSON-LD `@type` value matches `wanted`. `@type` is a string on most
 * nodes but an array on some, so we accept either.
 *
 * @param type - The raw `@type` value from a node
 * @param wanted - The type name to match (e.g. "Recipe")
 * @returns True when `type` is, or includes, `wanted`
 */
function hasType(type: unknown, wanted: string): boolean {
  if (type === wanted) return true;
  return Array.isArray(type) && type.includes(wanted);
}

/**
 * Map a raw `Recipe` JSON-LD node onto an `ExtractedRecipe`, decoding entities and
 * omitting any field the source didn't carry. `name` and `ingredientLines` default
 * to `''`/`[]` so the shape is stable even on a sparse source.
 *
 * @param node - The raw `Recipe` JSON-LD object
 * @returns The extracted recipe (metadata plus raw ingredient lines)
 */
function mapRecipe(node: Record<string, unknown>): ExtractedRecipe {
  const recipe: ExtractedRecipe = {
    name: decode(asString(node.name)) || '',
    ingredientLines: asStringArray(node.recipeIngredient).map(decode),
  };

  const url = asString(node.mainEntityOfPage) || asString(node['@id']);
  if (url) recipe.url = url;

  const description = decode(asString(node.description));
  if (description) recipe.description = description;

  const image = firstImageUrl(node.image);
  if (image) recipe.image = image;

  const recipeYield = decode(asString(firstOf(node.recipeYield)));
  if (recipeYield) recipe.recipeYield = recipeYield;

  const prepTime = asString(node.prepTime);
  if (prepTime) recipe.prepTime = prepTime;
  const cookTime = asString(node.cookTime);
  if (cookTime) recipe.cookTime = cookTime;
  const totalTime = asString(node.totalTime);
  if (totalTime) recipe.totalTime = totalTime;

  const instructions = mapInstructions(node.recipeInstructions);
  if (instructions.length > 0) recipe.instructions = instructions;

  const nutrition = node.nutrition;
  if (nutrition && typeof nutrition === 'object') {
    const calories = decode(asString((nutrition as Record<string, unknown>).calories));
    if (calories) recipe.calories = calories;
  }

  const rating = node.aggregateRating;
  if (rating && typeof rating === 'object') {
    const value = asString((rating as Record<string, unknown>).ratingValue);
    if (value) {
      recipe.rating = { value };
      const count = asString((rating as Record<string, unknown>).ratingCount);
      if (count) recipe.rating.count = count;
    }
  }

  return recipe;
}

/**
 * Map `recipeInstructions` to plain step texts. Steps come as strings, as
 * `HowToStep` objects (with a `text` field), or as `HowToSection`s that nest an
 * `itemListElement` array — we flatten all three into a decoded string list.
 *
 * @param raw - The raw `recipeInstructions` value
 * @returns The step texts in order (empty when none)
 */
function mapInstructions(raw: unknown): string[] {
  const steps: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value === 'string') {
      const text = decode(value);
      if (text) steps.push(text);
      return;
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.itemListElement)) {
        visit(record.itemListElement);
        return;
      }
      const text = decode(asString(record.text) || asString(record.name));
      if (text) steps.push(text);
    }
  };
  visit(raw);
  return steps;
}

/**
 * The first usable image URL from a schema.org `image` value, which is a string,
 * an array of strings, or an `ImageObject` with a `url` field.
 *
 * @param image - The raw `image` value
 * @returns The first image URL, or undefined when none is usable
 */
function firstImageUrl(image: unknown): string | undefined {
  const first = firstOf(image);
  if (typeof first === 'string') return first || undefined;
  if (first && typeof first === 'object') {
    return asString((first as Record<string, unknown>).url) || undefined;
  }
  return undefined;
}

/**
 * The first element of an array value, or the value itself when it isn't an array.
 * Schema.org fields (`recipeYield`, `image`, …) are sometimes a scalar and
 * sometimes a single-element array.
 *
 * @param value - The possibly-array value
 * @returns The first element, or the value unchanged
 */
function firstOf(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Coerce a JSON-LD scalar to a string; anything non-scalar becomes ''.
 *
 * @param value - The value to coerce
 * @returns The string form, or '' when the value isn't a string/number
 */
function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

/**
 * Coerce a JSON-LD value to an array of non-empty strings, tolerating a single
 * string (wrapped) or a mixed array (non-strings dropped).
 *
 * @param value - The value to coerce
 * @returns The string elements (empty when none)
 */
function asStringArray(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return [];
}

/** Named HTML entities common in recipe text; numeric entities are handled generically. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  deg: '°',
  frac12: '½',
  frac13: '⅓',
  frac14: '¼',
  frac34: '¾',
};

/**
 * Decode HTML entities and collapse whitespace in a text value. Recipe JSON-LD
 * routinely carries `&#039;`, `&amp;`, `&deg;` and stray double-spacing, so we
 * normalize both. Decodes numeric (`&#39;`, `&#x27;`) and the common named
 * entities; unknown named entities are left as-is rather than guessed.
 *
 * @param value - The raw text
 * @returns The decoded, whitespace-collapsed, trimmed text
 */
function decode(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (whole, name) => NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn a Unicode code point into its character, leaving invalid points empty so a
 * bad entity can never throw mid-decode.
 *
 * @param codePoint - The parsed code point
 * @returns The character, or '' when the code point is out of range
 */
function safeCodePoint(codePoint: number): string {
  if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return '';
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return '';
  }
}
