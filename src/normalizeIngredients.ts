/**
 * Ingredient normalization: turn a recipe's raw ingredient lines (e.g.
 * "1 tablespoon, plus 1 teaspoon vanilla extract") into structured `Ingredient`s
 * carrying a clean search query, integer-friendly measurements, and an optional
 * flag — the bridge between recipe extraction and product search.
 *
 * Why an LLM (unlike the rest of this codebase): everywhere we read a *structured*
 * surface (the search grid, the cart, JSON-LD) we do it deterministically, because
 * structure makes the answer exact. Ingredient lines are the opposite — free-text
 * prose where quantity, unit, product, prep note, and marketing adjective run
 * together, one line can name two products ("whipped cream and maple syrup"), and
 * a good search term means dropping some words but keeping others ("whole" milk
 * stays, "high quality" jam goes). That judgement is what an LLM is for; a regex
 * gets the easy 80% and mangles exactly this tail. So we isolate the one model
 * call here and keep `recipe.ts` deterministic around it.
 *
 * One batched call: the whole line list goes in a single request (temperature 0,
 * JSON response), so normalization costs one round-trip per recipe, not one per
 * ingredient. The result is validated against a zod schema before it's trusted —
 * a malformed reply throws rather than flowing bad data into the cart.
 */
import { z } from 'zod';
import { AGENT_MODEL, brainModelConfig } from './agent/models.js';

/** One amount of an ingredient: a numeric quantity paired with a normalized unit. */
export interface Measurement {
  /**
   * The amount as a number. Whole where it reduces cleanly (1 tbsp + 1 tsp → 4
   * teaspoon); a decimal for irreducible fractions (1/2 teaspoon → 0.5).
   */
  quantity: number;
  /**
   * The unit, singular and lowercased (e.g. "teaspoon", "cup", "ounce"), or
   * "count" for countable items with no cooking unit (eggs, croissants).
   */
  unit: string;
}

/**
 * A recipe ingredient, normalized for shopping. A single raw line can yield more
 * than one `Ingredient` — a line naming two products ("whipped cream and maple
 * syrup") splits into one per product, each keeping the same `raw`.
 */
export interface Ingredient {
  /** The source line verbatim, kept for the run report. */
  raw: string;
  /**
   * Grocery search terms for this one ingredient, ordered most-specific/preferred
   * first with broader fallbacks after (e.g. `["St. Germain", "elderflower liqueur"]`),
   * so search can try the exact product and fall back on budget/availability.
   * Usually a single term; every term names the same ingredient, not a substitute.
   */
  searchTerms: string[];
  /** The amounts to buy; usually one, an array only when units can't be combined, empty when the line gives none. */
  measurements: Measurement[];
  /** True when the line marks the item optional ("(optional)", "for serving", "for garnish", "to taste"). */
  optional: boolean;
}

/** zod schema the model's reply must satisfy before we trust it. */
const RESPONSE_SCHEMA = z.object({
  ingredients: z.array(
    z.object({
      raw: z.string(),
      searchTerms: z.array(z.string().min(1)).min(1),
      measurements: z.array(z.object({ quantity: z.number(), unit: z.string().min(1) })),
      optional: z.boolean(),
    }),
  ),
});

/** How the model should transform each line; every rule we settled on lives here. */
const SYSTEM_PROMPT = `You normalize raw recipe ingredient lines into structured JSON for grocery shopping.

Input: a JSON array of raw ingredient line strings.
Output: a JSON object {"ingredients": Ingredient[]} where each Ingredient is:
  { "raw": string, "searchTerms": string[], "measurements": {"quantity": number, "unit": string}[], "optional": boolean }

Rules:
- raw: echo the source line EXACTLY as given (verbatim, unchanged).
- searchTerms: an ordered list of grocery search terms for this ONE ingredient, most specific/preferred FIRST, broader fallbacks after. Most ingredients need only one term.
  - Strip amounts and prep notes from every term. Drop quantities, units, and preparation ("beaten", "sliced", "melted", "at room temperature", "plus more for the pan"). Drop marketing adjectives that hurt search ("high quality", "real", "fresh"). KEEP qualifiers that identify the product ("whole" milk, "brown" sugar, "kosher" salt, "salted" butter).
  - When the line names a specific or branded product that is a particular kind of a broader category, list the specific term first and the broader category as a fallback: "St. Germain (elderflower liqueur)" -> ["St. Germain", "elderflower liqueur"].
  - Every term must name the SAME ingredient (a broader name for it), never a different substitute product.
- measurements: the amount(s) to buy.
  - quantity is a number. Convert fractions to decimals (1/2 -> 0.5, 1/3 -> 0.33).
  - Combine multiple amounts of ONE ingredient into a single measurement expressed in the SMALLEST unit present: "1 tablespoon, plus 1 teaspoon" -> [{"quantity": 4, "unit": "teaspoon"}] (1 tbsp = 3 tsp).
  - Keep more than one measurement ONLY when the units cannot be inter-converted.
  - For a range, use the UPPER bound: "6-8" -> quantity 8.
  - Countable items with no cooking unit (eggs, croissants) use unit "count": "4 large eggs" -> [{"quantity": 4, "unit": "count"}].
  - Units are singular and lowercase: "teaspoon", "tablespoon", "cup", "ounce", "pound", "gram", "count".
  - If the line states no amount, measurements is [].
- optional: true if the line says "(optional)", "for serving", "for garnish", "to taste", or similar; otherwise false.
- Split a line that names MORE THAN ONE product ("whipped cream and maple syrup, for serving") into one Ingredient per product, each with the SAME raw, its own searchTerms, and measurements [] when no amount is given.

Return ONLY the JSON object. No prose, no code fences.`;

/**
 * Normalize raw ingredient lines into structured `Ingredient`s with one batched
 * LLM call. Returns `[]` for an empty input without calling the model. Throws if
 * the model call fails or returns a reply that doesn't match the expected schema —
 * the caller should not shop a garbled list.
 *
 * @param lines - Raw ingredient lines, as extracted from the recipe
 * @returns The normalized ingredients (a line may expand to several; order is preserved)
 * @throws If the model call errors or the reply fails schema validation
 */
export async function normalizeIngredients(lines: string[]): Promise<Ingredient[]> {
  if (lines.length === 0) return [];

  const content = await callModel(lines);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch {
    throw new Error(`Ingredient normalization returned non-JSON: ${truncate(content)}`);
  }

  const result = RESPONSE_SCHEMA.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Ingredient normalization reply failed validation: ${result.error.message}`);
  }
  return result.data.ingredients;
}

/**
 * Send the ingredient lines to the brain model's OpenAI-compatible Chat
 * Completions endpoint and return the assistant message text. Uses temperature 0
 * and a JSON response format for a stable, parseable reply.
 *
 * @param lines - The raw ingredient lines to normalize
 * @returns The raw assistant message content
 * @throws If the API key is missing or the endpoint returns a non-OK response
 */
async function callModel(lines: string[]): Promise<string> {
  const config = brainModelConfig();
  if (!config.apiKey) {
    throw new Error('DASHSCOPE_API_KEY is not set — cannot normalize ingredients');
  }

  const response = await fetch(`${config.url}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      // AGENT_MODEL is Mastra's `provider/model` form; the raw endpoint wants the
      // bare model name, so drop the provider prefix.
      model: AGENT_MODEL.slice(AGENT_MODEL.indexOf('/') + 1),
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(lines) },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Ingredient normalization HTTP ${response.status} ${response.statusText}: ${truncate(body)}`);
  }

  const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Ingredient normalization returned an empty completion');
  }
  return content;
}

/**
 * Strip a Markdown code fence if the model wrapped its JSON in one, despite being
 * told not to. Returns the inner text, or the input unchanged when there is no fence.
 *
 * @param text - The raw model output
 * @returns The text with a surrounding ```/```json fence removed
 */
function stripCodeFence(text: string): string {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1] : text;
}

/**
 * Clip a string for an error message so a huge body doesn't flood the log.
 *
 * @param text - The text to clip
 * @returns The text, truncated with an ellipsis past 300 characters
 */
function truncate(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}
