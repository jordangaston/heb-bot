/**
 * Contract between the agent (LLM) and the executor, copied from AutoApply's
 * AgentAction pattern: a Zod discriminated union on `action`, so malformed
 * actions are rejected at the schema boundary before the executor touches the
 * page. The executor returns one ActionResult per action and never throws for
 * a single bad action.
 */
import { z } from 'zod';

/** Maximum a `wait` action may pause, in milliseconds. */
export const MAX_WAIT_MS = 3000;

/** Element ID minted by the extractor: `eN` for inputs, `bN` for buttons/links. */
const ElementId = z.string().min(1);

const ClickAction = z.object({
  action: z.literal('click'),
  id: ElementId,
});

const FillAction = z.object({
  action: z.literal('fill'),
  id: ElementId,
  value: z.string(),
});

const PressAction = z.object({
  action: z.literal('press'),
  id: ElementId,
  key: z.string().min(1),
});

const WaitAction = z.object({
  action: z.literal('wait'),
  ms: z.number().int().positive().max(MAX_WAIT_MS),
});

export const AgentAction = z.discriminatedUnion('action', [
  ClickAction,
  FillAction,
  PressAction,
  WaitAction,
]);
export type AgentAction = z.infer<typeof AgentAction>;

export const ActionStatus = z.enum(['ok', 'no-match', 'error']);
export type ActionStatus = z.infer<typeof ActionStatus>;

export const ActionResult = z.object({
  action: z.string(),
  id: z.string().optional(),
  status: ActionStatus,
  reason: z.string().optional(),
});
export type ActionResult = z.infer<typeof ActionResult>;
