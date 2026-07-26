/**
 * Login preflight command: ensure the persistent profile is signed in to HEB.
 *
 *   npm run login -- [--headed]
 *
 * Exits 0 when logged in (already or after logging in), 1 when it couldn't.
 * Detection is deterministic; the agent only runs when a login is actually
 * needed, so DASHSCOPE_API_KEY is required only in that case.
 */
import { existsSync } from 'node:fs';
import { launchSession, buildAgentContext } from './session.js';
import { ensureLoggedIn } from './agent/login.js';

if (existsSync('.env')) process.loadEnvFile('.env');

/**
 * CLI entry: launch the persistent session and ensure it's signed in (running the
 * agent only if a login is actually needed), printing the outcome. Sets exit code
 * 1 on failure, 0 otherwise; always closes the browser.
 */
async function main() {
  const headed = process.argv.includes('--headed');

  if (!process.env.DASHSCOPE_API_KEY) {
    console.warn('[login] DASHSCOPE_API_KEY is not set — if a login is needed, the agent step will fail.');
  }

  const { page, close } = await launchSession(headed);
  try {
    const ctx = buildAgentContext(page, 'Ensure signed in to HEB');
    const outcome = await ensureLoggedIn(ctx);

    console.log('\n=== Login result ===');
    console.log(`status: ${outcome.status}`);
    console.log(outcome.detail);
    process.exitCode = outcome.status === 'failed' ? 1 : 0;
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
