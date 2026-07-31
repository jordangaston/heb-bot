/**
 * Product selection: the one fuzzy judgment in the shopping flow — given an
 * ingredient and the search results for it, pick the first result that genuinely
 * IS that ingredient, or none.
 *
 * Why an LLM (like `normalizeIngredients`, unlike the deterministic scrapers):
 * HEB search for a bare term ("butter", "cream") ranks accessories, tools, and
 * flavorings-of above the real product, so `results[0]` is not reliably the first
 * match. Deciding which card is the food a cook would buy is prose-level judgment,
 * so we isolate a single model call here — temperature 0, JSON response, zod-
 * validated — and keep `shopRecipe` deterministic around it. Empty results short-
 * circuit to `null` before any call; a garbled reply throws rather than adding the
 * wrong product to the cart.
 */
import { z } from 'zod';
import { AGENT_MODEL, brainModelConfig } from './agent/models.js';
import type { Ingredient } from './normalizeIngredients.js';
import type { SearchItem } from './agent/search.js';

/** The chosen product's index in the results, or `null` when none is the ingredient. */
export interface SelectedProduct {
  /** 0-based index of the matching result, or null when none qualifies. */
  index: number | null;
  /** Why this index (or null) was chosen. */
  reason: string;
}

/** zod schema the model's reply must satisfy before we trust it. */
const RESPONSE_SCHEMA = z.object({
  index: z.number().int().nullable(),
  reason: z.string(),
});

/** How the model should choose; every rule we settled on lives here. */
const SYSTEM_PROMPT = `Given a recipe ingredient and a numbered list of candidate products (name, size), return the index (0-based) of the FIRST candidate that IS this ingredient — the same food a cook would buy for the recipe. Reject accessories, tools, flavorings-of, and different products that merely share a word. If none qualifies, index is null. Return only JSON {"index": number|null, "reason": string}.`;

/**
 * Choose the product from `results` that is the ingredient, or none. Returns
 * `{ index: null }` for empty results without calling the model. Otherwise runs one
 * model call and validates the reply against a zod schema — a malformed reply
 * throws rather than letting the wrong product reach the cart.
 *
 * @param ingredient - The recipe ingredient being shopped (its primary term drives the prompt)
 * @param results - The search results to choose among
 * @returns The chosen index (or null) with a reason
 * @throws If the model call errors or the reply fails schema validation
 */
export async function selectProduct(ingredient: Ingredient, results: SearchItem[]): Promise<SelectedProduct> {
  if (results.length === 0) return { index: null, reason: 'no results' };

  const content = await callModel(ingredient, results);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(content));
  } catch {
    throw new Error(`Product selection returned non-JSON: ${truncate(content)}`);
  }

  const result = RESPONSE_SCHEMA.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Product selection reply failed validation: ${result.error.message}`);
  }
  return result.data;
}

/**
 * Send the ingredient's primary search term and the candidate products to the
 * brain model's OpenAI-compatible Chat Completions endpoint and return the
 * assistant message text. Temperature 0 and a JSON response format for a stable,
 * parseable reply.
 *
 * @param ingredient - The ingredient whose primary search term is the query
 * @param results - The candidate products, listed as `{ name, size }`
 * @returns The raw assistant message content
 * @throws If the API key is missing or the endpoint returns a non-OK response
 */
async function callModel(ingredient: Ingredient, results: SearchItem[]): Promise<string> {
  const config = brainModelConfig();
  if (!config.apiKey) {
    throw new Error('DASHSCOPE_API_KEY is not set — cannot select a product');
  }

  const candidates = results.map((item, i) => `${i}. ${item.name ?? '(no name)'}${item.size ? ` — ${item.size}` : ''}`);
  const userMessage = `Ingredient: ${ingredient.searchTerms[0]}\n\nCandidates:\n${candidates.join('\n')}`;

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
        { role: 'user', content: userMessage },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Product selection HTTP ${response.status} ${response.statusText}: ${truncate(body)}`);
  }

  const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Product selection returned an empty completion');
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
