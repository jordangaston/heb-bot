/**
 * v0 script: run the two-tool shopping agent against a live page.
 *
 *   npm run agent -- <url> "<goal>" [--headed]
 *
 * Example:
 *   npm run agent -- https://www.heb.com "search for whole milk and add a gallon to the cart" --headed
 *
 * Uses cloakbrowser locally (the stealth Chromium AutoApply uses in dev), per
 * the design's browser-provider split. Browserbase comes later.
 */
import { existsSync } from 'node:fs';
import { createShoppingAgent } from './agent/agent.js';
import { MAX_STEPS } from './agent/types.js';
import { launchSession, buildAgentContext } from './session.js';

if (existsSync('.env')) process.loadEnvFile('.env');

/**
 * CLI entry: parse `<url> "<goal>" [--headed]`, launch the persistent session,
 * open the URL, run the shopping agent toward the goal, and print its final
 * report plus run stats. Exits non-zero on missing args or a missing
 * DASHSCOPE_API_KEY; always closes the browser.
 */
async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--headed');
  const headed = process.argv.includes('--headed');
  const [url, goal] = args;

  if (!url || !goal) {
    console.error('Usage: npm run agent -- <url> "<goal>" [--headed]');
    process.exit(1);
  }
  if (!process.env.DASHSCOPE_API_KEY) {
    console.error('DASHSCOPE_API_KEY is not set (see .env)');
    process.exit(1);
  }

  // Persistent profile: cookies/localStorage survive across runs, so one manual
  // login (incl. its OTP) keeps us authenticated on every later run.
  const { page, close } = await launchSession(headed);

  try {
    console.log(`[run] goto ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    const ctx = buildAgentContext(page, goal);
    const agent = createShoppingAgent(ctx);

    const started = Date.now();
    const output = await agent.generate(
      [{ role: 'user', content: `Goal: ${goal}\n\nStart by observing the page.` }],
      { maxSteps: MAX_STEPS },
    );

    console.log('\n=== Report ===');
    console.log(output.text || '(no text response — maxSteps exhausted?)');
    console.log('\n=== Run stats ===');
    console.log(`actions: ${ctx.actionLog.length}`);
    console.log(`duration: ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.log(`usage: ${JSON.stringify(output.totalUsage ?? output.usage ?? {})}`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
