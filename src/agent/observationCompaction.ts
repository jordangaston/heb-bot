/**
 * Observation compaction, copied from AutoApply's ObservationCompactionProcessor:
 * each `observe` result is a full page document; across a run only the latest
 * is actionable, so every earlier one is stubbed before each LLM request to
 * keep the context bounded.
 */
import type { Processor, ProcessLLMRequestArgs, ProcessLLMRequestResult } from '@mastra/core/processors';

const STRIPPED_MARKER = '[observation compacted — superseded by a newer observation]';

interface Position {
  messageIndex: number;
  partIndex: number;
}

type PromptMessage = { content?: unknown };

/**
 * Locate every `observe` tool-result part in the prompt, in message/part order.
 *
 * @param prompt - The message list to scan
 * @returns The position of each `observe` result, in message then part order
 */
function findObservationPositions(prompt: PromptMessage[]): Position[] {
  const positions: Position[] = [];
  for (let messageIndex = 0; messageIndex < prompt.length; messageIndex++) {
    const content = prompt[messageIndex].content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const part = content[partIndex] as { type?: string; toolName?: string };
      if (part?.type === 'tool-result' && part?.toolName === 'observe') {
        positions.push({ messageIndex, partIndex });
      }
    }
  }
  return positions;
}

/**
 * The `"messageIndex:partIndex"` key of every observation except the latest —
 * i.e. the ones to compact. Empty when there is one observation or none.
 *
 * @param positions - The positions of all `observe` results, in order
 * @returns The set of `"messageIndex:partIndex"` keys to compact
 */
function staleKeys(positions: Position[]): Set<string> {
  if (positions.length <= 1) return new Set();
  const latest = positions[positions.length - 1];
  return new Set(
    positions
      .filter((p) => !(p.messageIndex === latest.messageIndex && p.partIndex === latest.partIndex))
      .map((p) => `${p.messageIndex}:${p.partIndex}`),
  );
}

/**
 * Return a copy of the prompt with every superseded `observe` result replaced by
 * a short marker, leaving only the latest observation's full HTML. Returns the
 * prompt unchanged (same reference) when there is nothing to compact.
 *
 * @param prompt - The message list to compact
 * @returns A compacted copy of the prompt, or the original when nothing is stale
 */
function stripStaleObservations(prompt: PromptMessage[]): PromptMessage[] {
  const toStrip = staleKeys(findObservationPositions(prompt));
  if (toStrip.size === 0) return prompt;

  return prompt.map((message, messageIndex) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    const newContent = content.map((part: unknown, partIndex: number) => {
      if (!toStrip.has(`${messageIndex}:${partIndex}`)) return part;
      return { ...(part as object), output: { type: 'text', value: STRIPPED_MARKER } };
    });
    return { ...message, content: newContent };
  });
}

export class ObservationCompactionProcessor implements Processor {
  readonly id = 'observation-compaction';

  /**
   * Mastra hook: compact stale observations out of the prompt before each LLM call.
   *
   * @param prompt - The outgoing request's message list, destructured from the Mastra args
   * @returns The request result carrying the compacted prompt
   */
  processLLMRequest({ prompt }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    return { prompt: stripStaleObservations(prompt as PromptMessage[]) } as ProcessLLMRequestResult;
  }
}
