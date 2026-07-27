/**
 * Login preflight: make sure the persistent profile is authenticated with HEB
 * before real work starts.
 *
 * Detection is deterministic and cheap — a DOM probe on /my-account, no LLM —
 * because with a persistent profile the common case is "already logged in", and
 * spending an agent run to confirm that every time is wasteful. But detection is
 * kept soft, not rigid: only strong signals (a visible password field, a visible
 * "Sign out") decide outright; anything ambiguous falls through to the agent,
 * which already knows how to log in (credential tokens, email OTP, "trust this
 * device"). After the agent runs we re-probe and trust the DOM, not the agent's
 * self-report.
 */
import type { Page } from 'playwright-core';
import { createShoppingAgent } from './agent.js';
import { MAX_STEPS, type AgentContext } from './types.js';

/** The account page whose contents tell us whether we're signed in. */
export const MY_ACCOUNT_URL = 'https://www.heb.com/my-account';

/** How long to let the account/login page settle before probing it. */
const SETTLE_TIMEOUT_MS = 8_000;

export type LoginState = 'logged-in' | 'logged-out' | 'unknown';

export type LoginOutcome =
  | { status: 'already-logged-in'; detail: string }
  | { status: 'logged-in'; detail: string }
  | { status: 'failed'; detail: string };

/** Raw, presence-only signals the in-page probe reports back. */
export interface LoginSignals {
  url: string;
  hasPasswordField: boolean;
  hasSignOut: boolean;
  hasSignIn: boolean;
}

/**
 * Classify login state from raw DOM signals. Pure and order-sensitive.
 *
 * The reliable signal for this site is the redirect: visiting /my-account while
 * logged out bounces you to a login form (password field) or an auth host, while
 * a logged-in session stays on /my-account/* and renders account content — and,
 * notably, HEB shows no visible "Sign out" there (it lives inside a menu), so the
 * text affordances are only weak corroboration. Order: a password field is the
 * strongest logged-out signal (it *is* the login form); being bounced to an auth
 * page is logged-out; staying on the account page is logged-in; the sign-out /
 * sign-in text signals break remaining ties; anything else is left to the agent.
 *
 * @param signals - The presence-only DOM signals from the in-page probe
 * @returns The classified login state
 */
export function classifyLoginState(signals: LoginSignals): LoginState {
  const { onAccountPage, onAuthPage } = urlKind(signals.url);
  if (signals.hasPasswordField) return 'logged-out';
  if (onAuthPage) return 'logged-out';
  if (onAccountPage) return 'logged-in';
  if (signals.hasSignOut) return 'logged-in';
  if (signals.hasSignIn) return 'logged-out';
  return 'unknown';
}

/**
 * Bucket a URL by host/path: whether it's the HEB account section (logged-in
 * lands here) or a login/auth page (logged-out gets bounced here). Pure; an
 * unparseable URL buckets as neither.
 *
 * @param rawUrl - The URL to classify
 * @returns Flags for whether the URL is the account section and/or an auth page
 */
function urlKind(rawUrl: string): { onAccountPage: boolean; onAuthPage: boolean } {
  let host: string;
  let path: string;
  try {
    const parsed = new URL(rawUrl);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname.toLowerCase();
  } catch {
    return { onAccountPage: false, onAuthPage: false };
  }
  const onAuthPage = host.startsWith('accounts.') || /(^|\/)(login|sign-?in|auth)(\/|$)/.test(path);
  const onAccountPage = !onAuthPage && host.endsWith('heb.com') && path.startsWith('/my-account');
  return { onAccountPage, onAuthPage };
}

/**
 * Probe the live page for login signals, then classify.
 *
 * @param page - The live page to probe (assumed already on/redirected from /my-account)
 * @returns The classified login state
 * @throws If the in-page probe still fails after three retry attempts
 */
export async function detectLoginState(page: Page): Promise<LoginState> {
  // A logged-out visit to /my-account bounces to the auth host, so the probe can
  // race an in-flight redirect and throw "execution context was destroyed"
  // (seen on slower remote sessions). Let the navigation settle and retry rather
  // than fail the whole preflight — the post-redirect page is what we want to read.
  let signals: LoginSignals | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      signals = await page.evaluate(probeLoginSignals);
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      await page.waitForLoadState('domcontentloaded', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
      await page.waitForTimeout(1_000);
    }
  }
  console.log(
    `[login] signals: url=${signals.url} password=${signals.hasPasswordField} signOut=${signals.hasSignOut} signIn=${signals.hasSignIn}`,
  );
  return classifyLoginState(signals);
}

/**
 * Ensure the session is logged in, logging in via the agent only if needed.
 * Returns which of the three outcomes occurred; never throws for an expected
 * failure (missing credentials, agent couldn't finish) — those come back as
 * `failed` with a human-readable detail.
 *
 * @param ctx - The run context; its page is navigated and its credentials/goal are used to log in
 * @returns Which of the three outcomes occurred, each with a human-readable detail
 */
export async function ensureLoggedIn(ctx: AgentContext): Promise<LoginOutcome> {
  const { page } = ctx;

  const initial = await gotoAndDetect(page);
  console.log(`[login] initial state: ${initial}`);
  if (initial === 'logged-in') {
    return { status: 'already-logged-in', detail: 'Account page shown with no sign-in form.' };
  }

  if (!ctx.credentials) {
    return {
      status: 'failed',
      detail: 'Not logged in, and no credentials are configured (set HEB_EMAIL / HEB_PASSWORD).',
    };
  }

  // Logged out or ambiguous: hand off to the agent to actually sign in. It owns
  // the variable parts — cookie banners, the email OTP, the "remember device"
  // prompt — that a deterministic script would be brittle against.
  ctx.goal = LOGIN_GOAL;
  const agent = createShoppingAgent(ctx);
  const output = await agent.generate(
    [{ role: 'user', content: `Goal: ${LOGIN_GOAL}\n\nStart by observing the page.` }],
    { maxSteps: MAX_STEPS },
  );
  const report = output.text?.trim() || '(agent gave no final report)';
  console.log(`[login] agent report: ${report}`);

  // Re-verify against the DOM — the agent's self-report is not authoritative.
  const final = await gotoAndDetect(page);
  console.log(`[login] final state: ${final}`);
  if (final === 'logged-in') {
    return { status: 'logged-in', detail: report };
  }
  return {
    status: 'failed',
    detail: `Login did not complete (final state: ${final}). Agent report: ${report}`,
  };
}

/**
 * Navigate to the account page, let it settle, and detect state.
 *
 * @param page - The page to navigate and probe
 * @returns The detected login state after the page settles
 */
async function gotoAndDetect(page: Page): Promise<LoginState> {
  console.log(`[login] goto ${MY_ACCOUNT_URL}`);
  await page.goto(MY_ACCOUNT_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  // The account/login UI is SPA-rendered; give the network a moment to quiesce,
  // but don't fail the whole preflight if it never fully idles.
  await page.waitForLoadState('networkidle', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  return detectLoginState(page);
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module
 * scope, only DOM globals (mirrors the extractor's in-page function).
 *
 * @returns The presence-only login signals read from the current DOM
 */
function probeLoginSignals(): LoginSignals {
  // esbuild `keepNames` wraps inner functions in a `__name(...)` helper absent
  // from the page; shim it before any inner function defines (as the extractor does).
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;

  /**
   * Whether an element takes up space and isn't hidden by CSS.
   *
   * @param el - The element to test
   * @returns True when the element is rendered and visible
   */
  function visible(el: Element): boolean {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  /**
   * Lower-cased label text of a control (aria-label, else inner/text content).
   *
   * @param el - The control element
   * @returns The control's label text, lower-cased
   */
  function label(el: Element): string {
    return (
      el.getAttribute('aria-label') ||
      (el as HTMLElement).innerText ||
      el.textContent ||
      ''
    ).toLowerCase();
  }

  const hasPasswordField = Array.from(
    document.querySelectorAll('input[type="password"]'),
  ).some(visible);

  const clickables = Array.from(document.querySelectorAll('a, button, [role="button"]'));
  // Word boundaries keep "signed in"/"logged in" greetings from matching the
  // sign-in affordance, and vice-versa.
  const signOutRe = /\b(sign ?out|log ?out)\b/;
  const signInRe = /\b(sign ?in|log ?in)\b/;
  const hasSignOut = clickables.some((el) => visible(el) && signOutRe.test(label(el)));
  const hasSignIn = clickables.some((el) => visible(el) && signInRe.test(label(el)));

  return { url: location.href, hasPasswordField, hasSignOut, hasSignIn };
}

/** Goal handed to the agent when a login is actually required. */
const LOGIN_GOAL = `Make sure I am signed in to my HEB account, then stop.

- If the page shows a sign-in form, sign in: fill the email field with the token {{HEB_EMAIL}} and the password field with the token {{HEB_PASSWORD}}, submit, and complete any email verification code and any "remember this device" / "stay signed in" prompt.
- If the page already shows my account with no sign-in form, I am already signed in — do NOT sign in again.

Finish once no sign-in form remains and you are on an heb.com account page. Report whether I was already signed in or you signed me in, and note anything that blocked you.`;
