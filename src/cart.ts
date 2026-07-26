/**
 * Cart command: print the signed-in account's current HEB cart as JSON.
 *
 *   npm run cart -- [--headed]
 *
 * Ensures the persistent profile is logged in (logging in via the agent only if
 * needed), opens the cart, and writes one JSON array of its items to stdout. All
 * progress goes to stderr so the JSON stays cleanly pipeable
 * (`npm run cart > cart.json`). Exits non-zero if login can't be established.
 */
import { existsSync } from 'node:fs';
import { launchSession, buildAgentContext } from './session.js';
import { fetchCart } from './agent/cart.js';

if (existsSync('.env')) process.loadEnvFile('.env');

// Shared login/session code logs progress with `console.log` (stdout). Route that
// to stderr for this command so stdout carries only the JSON array — without
// editing those shared files, whose stdout logging the other commands rely on.
console.log = (...args: unknown[]) => console.error(...args);

/**
 * CLI entry: launch the persistent session, ensure login, read the cart, and
 * write it as a JSON array to stdout (progress goes to stderr). Exits non-zero if
 * login can't be established; always closes the browser.
 */
async function main() {
  const headed = process.argv.includes('--headed');

  const { page, close } = await launchSession(headed);
  try {
    const ctx = buildAgentContext(page, 'Fetch HEB cart');
    const items = await fetchCart(ctx);
    // The one thing on stdout: the array, so downstream tools can parse it.
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
