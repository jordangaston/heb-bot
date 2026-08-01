/**
 * Browserbase session launcher.
 *
 * Why Browserbase (not the local cloakbrowser) for cart writes: HEB fronts its
 * site with Imperva bot-mitigation. Top-level page navigations pass the
 * challenge — which is why the read-only scrapers work by parsing server-rendered
 * HTML — but every GraphQL XHR from the local stealth browser is rejected with a
 * 401 (`errorCode 15`, "This page could not load…"). Add-to-cart is a GraphQL
 * mutation (`cartItemV2`), so it cannot succeed locally. A Browserbase cloud
 * session passes Imperva's check (verified: GraphQL returns 200, cart mutations
 * apply), so any write action must run here.
 *
 * The free-plan session is ephemeral — there is no persistent profile — so the
 * caller logs in each run via `ensureLoggedIn` (the Gmail OTP auto-read makes that
 * unattended). Connection is plain Playwright-over-CDP; no Browserbase SDK needed.
 */
import { chromium } from 'playwright-core';
import type { BrowserSession } from './session.js';

/** Browserbase REST endpoint for creating a session. */
const BB_SESSIONS_URL = 'https://api.browserbase.com/v1/sessions';

/**
 * Whether Browserbase credentials are present in the environment.
 *
 * @returns True when both BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID are set
 */
export function browserbaseConfigured(): boolean {
  return Boolean(process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID);
}

/**
 * Create a Browserbase cloud session and connect Playwright to it over CDP,
 * returning the same `{ page, close }` shape as `launchSession`. Throws if the
 * credentials are missing or the session could not be created — the caller (the
 * CLI) turns that into a non-zero exit.
 *
 * @returns The session: its `page` and a `close` that shuts the browser down
 * @throws If the credentials are missing or the session could not be created
 */
export async function launchBrowserbaseSession(): Promise<BrowserSession> {
  const apiKey = process.env.BROWSERBASE_API_KEY;
  const projectId = process.env.BROWSERBASE_PROJECT_ID;
  if (!apiKey || !projectId) {
    throw new Error(
      'Browserbase is not configured — set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID in .env',
    );
  }

  // Extend the session's lifetime: the default is short, and a full run is
  // login (agent + email OTP) plus a search/select/add per ingredient — which the
  // default window can't fit, so the browser closes mid-run. `timeout` is in
  // seconds; override via BROWSERBASE_TIMEOUT_S (raise if the plan allows).
  const timeoutSeconds = Number(process.env.BROWSERBASE_TIMEOUT_S ?? 600);
  const res = await fetch(BB_SESSIONS_URL, {
    method: 'POST',
    headers: { 'X-BB-API-Key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, timeout: timeoutSeconds }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Browserbase session create failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const sessionId = (JSON.parse(text) as { id: string }).id;
  console.log(`[browserbase] session ${sessionId} (timeout ${timeoutSeconds}s)`);

  const browser = await chromium.connectOverCDP(
    `wss://connect.browserbase.com?apiKey=${apiKey}&sessionId=${sessionId}`,
  );
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  return { page, close: () => browser.close() };
}
