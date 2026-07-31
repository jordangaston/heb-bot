/**
 * Orders command: print the signed-in account's HEB order history as JSON.
 *
 *   npm run orders -- [--headed]
 *
 * Ensures the persistent profile is logged in (logging in via the agent only if
 * needed), walks every "Your Orders" page, and writes one JSON array to stdout.
 * All progress goes to stderr so the JSON stays cleanly pipeable
 * (`npm run orders > orders.json`). Exits non-zero if login can't be established.
 */
import { existsSync } from 'node:fs';
import { launchSession, buildAgentContext } from './session.js';
import { fetchOrderHistory } from './agent/orders.js';

if (existsSync('.env')) process.loadEnvFile('.env');

/**
 * CLI entry: launch the persistent session, ensure login, walk the full order
 * history, and write it as a JSON array to stdout (progress goes to stderr).
 * Exits non-zero if login can't be established; always closes the browser.
 */
async function main() {
  const headed = process.argv.includes('--headed');

  const { page, close } = await launchSession(headed);
  try {
    const ctx = buildAgentContext(page, 'Fetch HEB order history');
    const orders = await fetchOrderHistory(ctx);
    // The one thing on stdout: the array, so downstream tools can parse it.
    process.stdout.write(`${JSON.stringify(orders, null, 2)}\n`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
