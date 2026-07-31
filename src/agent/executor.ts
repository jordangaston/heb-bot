/**
 * Action executor, per AutoApply's pattern: resolve each action's element
 * through the sidecar, execute with Playwright, and return one ActionResult
 * per action. Never throws for a single bad action — the agent reads the
 * failure and adapts.
 */
import type { AgentAction, ActionResult } from './actions.js';
import { SECRET_TOKENS, type AgentContext } from './types.js';

const ACTION_TIMEOUT_MS = 10_000;
const SETTLE_MS = 1_500;

/**
 * Run a batch of agent actions in order against the live page, returning one
 * result per action. Each result is also appended to `ctx.actionLog` for the run
 * report. Never throws for a bad action — a failure comes back as a non-ok
 * ActionResult. After the batch, pauses briefly so SPA reactions (cart badge,
 * dropdown results) settle before the agent re-observes.
 *
 * @param ctx - The run context; its page is acted on and its `actionLog` is appended to
 * @param actions - The ordered batch of actions to run
 * @returns One result per action, in the same order
 */
export async function executeActions(
  ctx: AgentContext,
  actions: AgentAction[],
): Promise<ActionResult[]> {
  const results: ActionResult[] = [];
  for (const action of actions) {
    const result = await executeOne(ctx, action);
    results.push(result);
    ctx.actionLog.push(result);
  }
  // Let SPA reactions (cart badge, dropdown results) settle before the agent re-observes.
  await ctx.page.waitForTimeout(SETTLE_MS);
  return results;
}

/**
 * Swap credential placeholder tokens for the real secret held in ctx. Returns
 * null if a token is used but no credentials are configured. A plain value with
 * no token passes through unchanged.
 *
 * @param value - The raw fill value, possibly containing credential placeholder tokens
 * @param ctx - The run context holding the real credentials
 * @returns The value with tokens substituted, or null when a token is used without configured credentials
 */
function resolveSecrets(value: string, ctx: AgentContext): string | null {
  if (!value.includes('{{')) return value;
  if (!ctx.credentials) return null;
  return value
    .replaceAll(SECRET_TOKENS.email, ctx.credentials.email)
    .replaceAll(SECRET_TOKENS.password, ctx.credentials.password);
}

/**
 * Execute a single action and classify the outcome. A `wait` action just pauses.
 * Any element action is resolved through the latest observation's sidecar: an id
 * with no matching entry returns `no-match` (the agent must observe again), and a
 * Playwright failure returns `error` with the first line of the message. A `fill`
 * whose value uses a credential placeholder but has no configured credentials
 * returns `error`. Never throws.
 *
 * @param ctx - The run context; its page is acted on and its latest observation resolves the id
 * @param action - The single validated action to execute
 * @returns The classified result (`ok`, `no-match`, or `error`)
 */
async function executeOne(ctx: AgentContext, action: AgentAction): Promise<ActionResult> {
  if (action.action === 'wait') {
    await ctx.page.waitForTimeout(action.ms);
    return { action: 'wait', status: 'ok' };
  }

  const entry = ctx.observation?.sidecar.find((candidate) => candidate.id === action.id);
  if (!entry) {
    return {
      action: action.action,
      id: action.id,
      status: 'no-match',
      reason: `id ${action.id} not in the latest observation — observe again`,
    };
  }

  const locator = ctx.page.locator(entry.selector).first();
  try {
    switch (action.action) {
      case 'click':
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
        break;
      case 'fill': {
        const resolved = resolveSecrets(action.value, ctx);
        if (resolved === null) {
          return {
            action: 'fill',
            id: action.id,
            status: 'error',
            reason: 'credential placeholder used but no credentials are configured',
          };
        }
        await locator.fill(resolved, { timeout: ACTION_TIMEOUT_MS });
        break;
      }
      case 'press':
        await locator.press(action.key, { timeout: ACTION_TIMEOUT_MS });
        break;
    }
    return { action: action.action, id: action.id, status: 'ok' };
  } catch (err) {
    return {
      action: action.action,
      id: action.id,
      status: 'error',
      reason: err instanceof Error ? err.message.split('\n')[0] : String(err),
    };
  }
}
