/**
 * Shop-recipe command: fetch a recipe and shop its ingredients into the signed-in
 * HEB cart.
 *
 *   npm run shop -- <recipe-url> [--headed] [--local]
 *
 * Defaults to Browserbase, like `add-to-cart`: HEB's cart mutation is a GraphQL
 * call the local stealth browser gets 401'd on by Imperva, while a Browserbase
 * session passes. Pass `--local` (or set `HEB_SESSION=local`) to use the local
 * cloakbrowser instead — useful for a dry run, though its adds will be blocked.
 *
 * Progress/logs go to stderr; the readable report (summary + per-ingredient status
 * lines) goes to stdout. Exits non-zero when no recipe URL is given, the model key
 * is missing, or the chosen provider is unavailable; always closes the browser.
 */
import { existsSync } from 'node:fs';
import { buildAgentContext, launchSession } from './session.js';
import { launchBrowserbaseSession, browserbaseConfigured } from './browserbase.js';
import { fetchRecipe } from './recipe.js';
import { shopRecipe, type ShoppingReport } from './shopRecipe.js';
import type { BrowserSession } from './session.js';

if (existsSync('.env')) process.loadEnvFile('.env');

// Shared login/session code logs progress with `console.log` (stdout). Route that
// to stderr so stdout carries only the report (mirrors add-to-cart / cart / search).
console.log = (...args: unknown[]) => console.error(...args);

const USAGE = 'usage: npm run shop -- <recipe-url> [--headed] [--local]';

/**
 * CLI entry: require a recipe URL and the model key, launch the chosen session
 * (Browserbase by default, local with `--local`/`HEB_SESSION=local`), fetch the
 * recipe, shop it, and print the report to stdout. Exits non-zero on missing input
 * or an unavailable provider; always closes the browser.
 */
async function main() {
  const argv = process.argv.slice(2);
  const headed = argv.includes('--headed');
  const local = argv.includes('--local') || process.env.HEB_SESSION === 'local';
  const url = argv.find((arg) => /^https?:\/\//.test(arg));

  if (!url) {
    console.error('a recipe URL is required');
    console.error(USAGE);
    process.exit(1);
  }
  if (!process.env.DASHSCOPE_API_KEY) {
    console.error('DASHSCOPE_API_KEY is not set — cannot normalize ingredients or select products');
    process.exit(1);
  }

  // Fetch and normalize the recipe BEFORE launching the session: the recipe fetch
  // and the LLM normalization take seconds, and on an ephemeral remote session
  // that clock is precious — don't spend the session's lifetime on work that
  // needs no browser.
  console.error(`[shop] fetching recipe ${url}`);
  const recipe = await fetchRecipe(url);
  console.error(`[shop] "${recipe.name}" — ${recipe.ingredients.length} ingredient(s)`);

  const session = await launchProviderSession(local, headed);
  try {
    const ctx = buildAgentContext(session.page, 'shop recipe');
    const report = await shopRecipe(ctx, recipe);
    process.stdout.write(`${formatReport(report)}\n`);
  } finally {
    await session.close();
  }
}

/**
 * Launch the session for the chosen provider: the local cloakbrowser when `local`,
 * else Browserbase (exiting non-zero when it isn't configured).
 *
 * @param local - Whether to use the local cloakbrowser instead of Browserbase
 * @param headed - Whether to run the local browser headed (ignored for Browserbase)
 * @returns The launched session
 */
async function launchProviderSession(local: boolean, headed: boolean): Promise<BrowserSession> {
  if (local) {
    console.error('[shop] launching local cloakbrowser session');
    return launchSession(headed);
  }
  if (!browserbaseConfigured()) {
    console.error('Browserbase is not configured — set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID in .env');
    console.error('(or pass --local to run on the local browser, though its cart adds will be Imperva-blocked)');
    process.exit(1);
  }
  console.error('[shop] launching Browserbase session');
  return launchBrowserbaseSession();
}

/**
 * Render a shopping report as readable lines: a header, a summary tally, then one
 * status line per ingredient.
 *
 * @param report - The shopping report to render
 * @returns The formatted, multi-line report text
 */
function formatReport(report: ShoppingReport): string {
  const { summary } = report;
  const lines = [
    `Recipe: ${report.recipe.name}${report.recipe.url ? ` (${report.recipe.url})` : ''}`,
    `Summary: ${summary.added} added, ${summary.alreadyInCart} already in cart, ` +
      `${summary.skippedPantry} pantry, ${summary.skippedOptional} optional, ${summary.unmet} unmet`,
    '',
  ];
  for (const result of report.results) {
    const label = result.product?.name ?? result.ingredient.searchTerms[0] ?? result.ingredient.raw;
    const reason = result.reason ? ` — ${result.reason}` : '';
    lines.push(`  [${result.status}] ${label}${reason}`);
  }
  return lines.join('\n');
}

main().catch((err) => {
  console.error((err as Error).message ?? err);
  process.exit(1);
});
