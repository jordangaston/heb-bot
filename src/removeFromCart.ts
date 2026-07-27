/**
 * Remove-from-cart command: remove one or more products from the signed-in HEB cart.
 *
 *   npm run remove-from-cart -- <productUrl> [<productUrl> ...]
 *   npm run cart | npm run remove-from-cart               # pipe cart JSON in
 *
 * Product URLs come from the positional args, or — when none are given — from
 * stdin, which may be a JSON array of scraper items (each item's `productUrl` is
 * used) or plain newline/space-separated URLs. So this composes with the
 * cart/search/orders scrapers (e.g. remove everything the cart scraper reports).
 *
 * Runs on Browserbase, not the local stealth browser, for the same reason as
 * add-to-cart: the cart mutation is a GraphQL call the local browser gets 401'd
 * on by Imperva (see `browserbase.ts`). The session is ephemeral, so we log in
 * each run via the agent (Gmail OTP auto-read). Progress goes to stderr with a
 * `[remove-from-cart]` prefix; stdout is a JSON array of per-product results, so
 * the output stays pipeable. Exits non-zero if login can't be established or no
 * product URL was given.
 */
import { existsSync } from 'node:fs';
import { buildAgentContext } from './session.js';
import { launchBrowserbaseSession, browserbaseConfigured } from './browserbase.js';
import { ensureLoggedIn } from './agent/login.js';
import { removeProductFromCart, type RemoveFromCartResult } from './agent/removeFromCart.js';
import type { AgentContext } from './agent/types.js';

if (existsSync('.env')) process.loadEnvFile('.env');

// Shared login/session code logs progress with `console.log` (stdout). Route that
// to stderr so stdout carries only the JSON array (mirrors cart.ts / addToCart.ts).
console.log = (...args: unknown[]) => console.error(...args);

const USAGE =
  'usage: npm run remove-from-cart -- <productUrl> [<productUrl> ...]   (or pipe scraper JSON / URLs on stdin)';

/**
 * Read all of stdin when it isn't a terminal; '' when nothing is piped.
 *
 * @returns The full stdin contents as UTF-8, or '' when stdin is a TTY
 */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Pull product URLs out of piped input: a scraper JSON array, or bare URLs.
 *
 * @param text - The raw stdin contents
 * @returns The extracted absolute product URLs (empty when none are found)
 */
function urlsFromStdin(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .map((entry) => (typeof entry === 'string' ? entry : (entry as { productUrl?: string })?.productUrl))
        .filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u));
    }
  } catch {
    /* not JSON — fall through to whitespace splitting */
  }
  return trimmed.split(/\s+/).filter((u) => /^https?:\/\//.test(u));
}

/**
 * Establish login, tolerating the logged-out redirect race on remote sessions by
 * retrying if the whole call throws (detectLoginState is also hardened for this).
 *
 * @param ctx - The run context whose page is signed in
 * @returns The login outcome from the first attempt that completes
 */
async function login(ctx: AgentContext) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await ensureLoggedIn(ctx);
    } catch (err) {
      console.error(`[remove-from-cart] login attempt ${attempt} errored: ${(err as Error).message.split('\n')[0]}`);
      await ctx.page.waitForTimeout(2_500);
    }
  }
  return ensureLoggedIn(ctx);
}

/**
 * CLI entry: gather product URLs (from args, else piped stdin), require
 * Browserbase config, launch a Browserbase session, log in, and remove each
 * product in turn — writing the per-product results as a JSON array to stdout
 * (progress on stderr). Exits non-zero when no URL is given, Browserbase is
 * unconfigured, or login fails; always closes the browser.
 */
async function main() {
  const argv = process.argv.slice(2).filter((arg) => arg !== '--headed');
  const fromArgs = argv.filter((arg) => /^https?:\/\//.test(arg));
  const urls = fromArgs.length > 0 ? fromArgs : urlsFromStdin(await readStdin());

  if (urls.length === 0) {
    console.error('a product URL is required');
    console.error(USAGE);
    process.exit(1);
  }
  if (!browserbaseConfigured()) {
    console.error('Browserbase is not configured — set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID in .env');
    console.error("(the local stealth browser is Imperva-blocked on HEB's cart API, so cart writes must run on Browserbase)");
    process.exit(1);
  }

  console.error(`[remove-from-cart] ${urls.length} product(s) to remove`);
  const { page, close } = await launchBrowserbaseSession();
  try {
    const ctx = buildAgentContext(page, 'Remove products from HEB cart');
    const outcome = await login(ctx);
    console.error(`[remove-from-cart] login: ${outcome.status} — ${outcome.detail}`);
    if (outcome.status === 'failed') {
      throw new Error(`Cannot remove from cart — not signed in: ${outcome.detail}`);
    }

    const results: RemoveFromCartResult[] = [];
    for (let i = 0; i < urls.length; i++) {
      const result = await removeProductFromCart(page, urls[i]);
      results.push(result);
      console.error(`[remove-from-cart] ${i + 1}/${urls.length}: ${result.status} — ${result.detail}`);
    }

    // The one thing on stdout: the array of results, so downstream tools can parse it.
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error((err as Error).message ?? err);
  process.exit(1);
});
