/**
 * Shared run state threaded through every tool, per AutoApply's AgentContext
 * pattern. The LLM never sees this object — only the compact HTML the
 * `observe` tool returns. The sidecar maps element ids to selectors host-side.
 */
import type { Page } from 'playwright-core';
import type { ActionResult } from './actions.js';
import type { EmailInbox } from './verificationCode.js';

/** Hard bound on agent loop steps for one run. */
export const MAX_STEPS = 15;

export interface ElementMetadata {
  /** `eN` (inputs) or `bN` (buttons/links), as shown to the LLM. */
  id: string;
  /** Selector that resolves the element on the live page. */
  selector: string;
}

export interface Observation {
  /** id → selector map. Held host-side; never shown to the LLM. */
  sidecar: ElementMetadata[];
  /** The compact HTML given to the LLM for this observation. */
  html: string;
}

/**
 * HEB login credentials, owned by the harness (loaded from env). The model
 * never sees these: it fills the placeholder tokens `{{HEB_EMAIL}}` /
 * `{{HEB_PASSWORD}}` and the executor substitutes the real values, so the
 * password stays out of the LLM context and logs (mirrors AutoApply's
 * upload-owns-the-path pattern).
 */
export interface Credentials {
  email: string;
  password: string;
}

/** Placeholder tokens the model fills; the executor swaps in the real secret. */
export const SECRET_TOKENS = {
  email: '{{HEB_EMAIL}}',
  password: '{{HEB_PASSWORD}}',
} as const;

export interface AgentContext {
  /** The live Playwright page. */
  page: Page;
  /** What the agent has been asked to accomplish. */
  goal: string;
  /** HEB login secrets, held host-side; absent → the agent can't log in. */
  credentials?: Credentials;
  /** Gmail inbox that receives HEB OTPs; absent → get_verification_code can't read it. */
  emailInbox?: EmailInbox;
  /** How long get_verification_code polls the inbox before giving up. */
  imapWaitTimeoutMs: number;
  /** Latest observation; null until the first `observe` call. */
  observation: Observation | null;
  /** Every executed action and its result, for the run report. */
  actionLog: ActionResult[];
}
