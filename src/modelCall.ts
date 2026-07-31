/**
 * Shared brain-model call: the OpenAI-compatible DashScope request that both
 * `normalizeIngredients` and `selectProduct` make. Same shape every time —
 * temperature 0, a JSON response format, a system + user message — so the two
 * callers keep only their prompt and schema, not the HTTP plumbing.
 *
 * Kept deliberately small: one request helper plus the two reply-cleaning
 * utilities (`stripCodeFence`, `truncate`) both callers need to turn a raw
 * completion into parseable JSON or a clipped error.
 */
import { AGENT_MODEL, brainModelConfig } from './agent/models.js';

/**
 * Send a system + user message to the brain model's Chat Completions endpoint and
 * return the assistant message text. Temperature 0 and a JSON response format for a
 * stable, parseable reply. `label` names the caller in error messages (e.g.
 * "Ingredient normalization").
 *
 * @param label - Human-readable caller name, used to prefix error messages
 * @param systemPrompt - The system message describing the task
 * @param userMessage - The user message carrying the input
 * @returns The raw assistant message content
 * @throws If the API key is missing or the endpoint returns a non-OK/empty reply
 */
export async function callBrainModel(label: string, systemPrompt: string, userMessage: string): Promise<string> {
  const config = brainModelConfig();
  if (!config.apiKey) {
    throw new Error(`DASHSCOPE_API_KEY is not set — cannot ${label.toLowerCase()}`);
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
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`${label} HTTP ${response.status} ${response.statusText}: ${truncate(body)}`);
  }

  const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`${label} returned an empty completion`);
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
export function stripCodeFence(text: string): string {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1] : text;
}

/**
 * Clip a string for an error message so a huge body doesn't flood the log.
 *
 * @param text - The text to clip
 * @returns The text, truncated with an ellipsis past 300 characters
 */
export function truncate(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}
