/**
 * Search command: run an HEB product search and print the results as JSON.
 *
 *   npm run search -- <query> [--page N] [--sort-by PRICE] [--sort-direction ASC] [--filter key=value ...] [--headed]
 *
 * `<query>` is required. By default every result page is walked; `--page N`
 * scrapes only that page. `--filter key=value` is repeatable and appends any
 * other query param HEB supports (brand, category, nutrition, …), so new filters
 * need no code change. Ensures the persistent profile is logged in (logging in
 * via the agent only if needed), then writes one JSON array of result items to
 * stdout. All progress goes to stderr so the JSON stays cleanly pipeable
 * (`npm run search -- milk > out.json`). Exits non-zero if login can't be
 * established or no query was given.
 */
import { existsSync } from 'node:fs';
import { launchSession, buildAgentContext } from './session.js';
import { fetchSearchResults, type SearchOptions } from './agent/search.js';

if (existsSync('.env')) process.loadEnvFile('.env');

// Shared login/session code logs progress with `console.log` (stdout). Route that
// to stderr for this command so stdout carries only the JSON array — without
// editing those shared files, whose stdout logging the other commands rely on.
console.log = (...args: unknown[]) => console.error(...args);

const USAGE =
  'usage: npm run search -- <query> [--page N] [--sort-by KEY] [--sort-direction ASC|DESC] [--filter key=value ...] [--headed]';

interface ParsedArgs {
  options: SearchOptions;
  headed: boolean;
}

/**
 * Parse the CLI args into search options. Throws with a usage message on bad input.
 *
 * @param argv - The CLI argument list (without the node/script prefix)
 * @returns The parsed search options and whether `--headed` was passed
 * @throws If a flag is unknown or given a missing/invalid value
 */
function parseArgs(argv: string[]): ParsedArgs {
  const filters: Record<string, string> = {};
  const queryParts: string[] = [];
  let headed = false;
  let page: number | undefined;
  let sortBy: string | undefined;
  let sortDirection: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--headed') {
      headed = true;
    } else if (arg === '--page') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--page needs a positive integer\n${USAGE}`);
      page = n;
    } else if (arg === '--sort-by') {
      sortBy = argv[++i];
      if (!sortBy) throw new Error(`--sort-by needs a value\n${USAGE}`);
    } else if (arg === '--sort-direction') {
      sortDirection = argv[++i];
      if (!sortDirection) throw new Error(`--sort-direction needs a value\n${USAGE}`);
    } else if (arg === '--filter') {
      const kv = argv[++i] ?? '';
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error(`--filter needs key=value (got "${kv}")\n${USAGE}`);
      filters[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag "${arg}"\n${USAGE}`);
    } else {
      // Bare words form the query, so an unquoted multi-word query still works.
      queryParts.push(arg);
    }
  }

  const query = queryParts.join(' ').trim();
  if (!query) throw new Error(`a search query is required\n${USAGE}`);

  const options: SearchOptions = { query };
  if (page !== undefined) options.page = page;
  if (sortBy) options.sortBy = sortBy;
  if (sortDirection) options.sortDirection = sortDirection;
  if (Object.keys(filters).length > 0) options.filters = filters;

  return { options, headed };
}

/**
 * CLI entry: parse the search flags, launch the persistent session, ensure login,
 * run the search, and write the result items as a JSON array to stdout (progress
 * goes to stderr). Exits non-zero on bad args or if login can't be established;
 * always closes the browser.
 */
async function main() {
  const { options, headed } = parseArgs(process.argv.slice(2));

  const { page, close } = await launchSession(headed);
  try {
    const ctx = buildAgentContext(page, `Search HEB for "${options.query}"`);
    const items = await fetchSearchResults(ctx, options);
    // The one thing on stdout: the array, so downstream tools can parse it.
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error((err as Error).message ?? err);
  process.exit(1);
});
