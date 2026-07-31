/**
 * Brain-model wiring, copied from AutoApply's models.ts/providers.ts: Qwen on
 * Alibaba DashScope is OpenAI-compatible, so Mastra gets an
 * OpenAICompatibleConfig pointing at DashScope's Chat Completions endpoint.
 * A missing API key resolves to an empty string here — the provider's first
 * call surfaces the auth error rather than this builder throwing.
 */
import type { OpenAICompatibleConfig } from '@mastra/core/llm';

/** The single active agent-brain model — same as AutoApply's AGENT_MODEL. */
export const AGENT_MODEL = 'alibaba/qwen3.7-plus-2026-05-26';

// DashScope US (Virginia) region — keys are region-scoped, so this must
// match the region the DASHSCOPE_API_KEY was issued in.
const DASHSCOPE_BASE_URL = 'https://dashscope-us.aliyuncs.com/compatible-mode/v1';

/**
 * Build the OpenAI-compatible config that points Mastra at the agent-brain model
 * on DashScope. Reads `DASHSCOPE_API_KEY` from the environment; a missing key
 * becomes an empty string here, so the auth failure surfaces on the provider's
 * first call rather than from this builder.
 *
 * @returns The OpenAI-compatible config for the agent-brain model
 */
export function brainModelConfig(): OpenAICompatibleConfig {
  return {
    id: AGENT_MODEL as `${string}/${string}`,
    url: DASHSCOPE_BASE_URL,
    apiKey: process.env.DASHSCOPE_API_KEY ?? '',
  };
}
