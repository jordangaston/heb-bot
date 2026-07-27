/**
 * Shared session setup for the CLI entrypoints. Both `run.ts` (shopping) and
 * `login.ts` (login preflight) launch the same persistent cloakbrowser profile
 * and build an AgentContext from env, so that boilerplate lives here once.
 *
 * The persistent profile is the whole point of the split: cookies/localStorage
 * survive across runs, so one successful login keeps every later run
 * authenticated — which is exactly what the login preflight checks for.
 */
import { resolve } from 'node:path';
import type { Page } from 'playwright-core';
import type { AgentContext } from './agent/types.js';

/** Persistent Chromium profile — holds the HEB session across runs. */
const PROFILE_DIR = resolve('.heb-profile');

export interface BrowserSession {
  page: Page;
  /** Close the underlying browser context. */
  close: () => Promise<void>;
}

/**
 * Launch the stealth Chromium against the persistent profile and hand back its page.
 *
 * @param headed - When true, run the browser headed (visible); otherwise headless
 * @returns The session: its `page` and a `close` that shuts the context down
 */
export async function launchSession(headed: boolean): Promise<BrowserSession> {
  const { launchPersistentContext } = await import('cloakbrowser');
  const context = await launchPersistentContext({
    userDataDir: PROFILE_DIR,
    headless: !headed,
    viewport: { width: 1366, height: 900 },
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return { page, close: () => context.close() };
}

/**
 * Build an AgentContext from the current page plus env-held secrets. Absent
 * credentials disable login; an absent Gmail app password makes OTP retrieval
 * fall back to a manual terminal prompt.
 *
 * @param page - The live page the agent will drive
 * @param goal - What the agent is being asked to accomplish
 * @returns The assembled context (page, goal, env secrets, empty observation/log)
 */
export function buildAgentContext(page: Page, goal: string): AgentContext {
  const credentials =
    process.env.HEB_EMAIL && process.env.HEB_PASSWORD
      ? { email: process.env.HEB_EMAIL, password: process.env.HEB_PASSWORD }
      : undefined;
  console.log(`[session] credentials: ${credentials ? 'loaded from env' : 'none (login disabled)'}`);

  const emailInbox =
    process.env.HEB_EMAIL && process.env.GMAIL_APP_PASSWORD
      ? { user: process.env.HEB_EMAIL, appPassword: process.env.GMAIL_APP_PASSWORD }
      : undefined;
  console.log(`[session] email inbox: ${emailInbox ? 'configured (OTP auto-read)' : 'none (OTP manual)'}`);

  return {
    page,
    goal,
    credentials,
    emailInbox,
    imapWaitTimeoutMs: Number(process.env.IMAP_WAIT_MS ?? 25_000),
    observation: null,
    actionLog: [],
  };
}
