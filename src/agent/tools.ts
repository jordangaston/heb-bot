/**
 * The two tools of the v0 agent, per AutoApply's tools pattern: each closes
 * over one AgentContext. `observe` returns compact HTML (sidecar stays
 * host-side); `act` executes a validated batch and reports per-action results.
 * There is no finalize tool: the run ends when the agent answers in text.
 */
import { createInterface } from 'node:readline/promises';
import { appendFileSync } from 'node:fs';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { observePage } from './extractor.js';
import { executeActions } from './executor.js';
import { AgentAction } from './actions.js';
import { addProductToCart } from './addToCart.js';
import { removeProductFromCart } from './removeFromCart.js';
import { waitForVerificationCode } from './verificationCode.js';
import type { AgentContext } from './types.js';

/** Sender domain HEB's OTP emails come from (subdomain-tolerant match). */
const HEB_SENDER_DOMAIN = 'heb.com';

/**
 * Prompt the human for a line on the terminal (manual-OTP fallback).
 *
 * @param question - The prompt text shown to the user
 * @returns The entered line, trimmed
 */
async function promptLine(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question(question)).trim();
  } finally {
    terminal.close();
  }
}

/**
 * Build the agent's tool set, each tool closing over one run's `ctx`. Returns the
 * five tools by name: `observe` (compact-HTML snapshot), `act` (run a validated
 * action batch), `get_verification_code` (read the login OTP from email or the
 * terminal), and the deterministic `add_to_cart` / `remove_from_cart` cart writes.
 * The tools read and mutate `ctx` (page, observation, action log) as they run.
 *
 * @param ctx - The run context each tool closes over (page, observation, credentials, inbox, action log)
 * @returns The tool set keyed by name: observe, act, get_verification_code, add_to_cart, remove_from_cart
 */
export function createAgentTools(ctx: AgentContext) {
  const observe = createTool({
    id: 'observe',
    description:
      'Observe the current page as compact HTML: a text summary plus every ' +
      'interactive element with an id (eN for inputs, bN for buttons/links). ' +
      'Buttons inside product tiles carry the tile text (name, price). ' +
      'Act only on ids from your most recent observe result.',
    inputSchema: z.object({}),
    execute: async () => {
      const observation = await observePage(ctx.page);
      ctx.observation = observation;
      console.log(
        `[observe] ${ctx.page.url()} — ${observation.sidecar.length} elements, ${observation.html.length} chars`,
      );
      if (process.env.DUMP_FILE) {
        appendFileSync(
          process.env.DUMP_FILE,
          `\n===== ${ctx.page.url()} =====\n${observation.html}\n`,
        );
      }
      return { html: observation.html };
    },
  });

  const act = createTool({
    id: 'act',
    description:
      'Execute an ordered batch of actions on element ids from the latest ' +
      'observation: click, fill, press, wait (≤3000ms). Returns one result per ' +
      'action; a non-ok status explains what went wrong. Re-observe after ' +
      'acting — the page will have changed and old ids are stale.',
    inputSchema: z.object({ actions: z.array(AgentAction).min(1) }),
    execute: async ({ actions }) => {
      const results = await executeActions(ctx, actions);
      for (const result of results) {
        console.log(`[act] ${result.action}${result.id ? ` ${result.id}` : ''} → ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
      }
      return { results };
    },
  });

  const get_verification_code = createTool({
    id: 'get_verification_code',
    description:
      'Retrieve the 6-digit email verification code HEB sent for login. Call ' +
      'this when the page asks for a code sent to your email. Returns ' +
      '{ status, code, error }: on "success", fill `code` into the code field ' +
      'and submit; on "fail", stop and report `error`.',
    inputSchema: z.object({}),
    execute: async () => {
      // Fast attempt: auto-read from email if an inbox is configured.
      if (ctx.emailInbox) {
        console.log('[get_verification_code] polling inbox for HEB code…');
        const result = await waitForVerificationCode(ctx.emailInbox, {
          senderDomain: HEB_SENDER_DOMAIN,
          timeoutMs: ctx.imapWaitTimeoutMs,
        });
        console.log(`[get_verification_code] email → ${result.status}${result.error ? ` (${result.error})` : ''}`);
        if (result.status === 'success') return result;
      }
      // Fallback: the code often arrives by SMS, so ask the human — but only if a
      // real terminal is attached. Under a non-interactive stdin, fail cleanly
      // instead of hanging forever on a prompt no one can answer.
      if (!process.stdin.isTTY) {
        console.log('[get_verification_code] no TTY for manual entry');
        return { status: 'fail' as const, code: null, error: 'Code not in email and no interactive terminal for manual entry' };
      }
      const entered = await promptLine('\n>>> Enter the HEB verification code (from your email or phone): ');
      if (/^\d{4,8}$/.test(entered)) {
        console.log('[get_verification_code] manual → success');
        return { status: 'success' as const, code: entered, error: null };
      }
      console.log('[get_verification_code] manual → no valid code entered');
      return { status: 'fail' as const, code: null, error: 'No valid code entered' };
    },
  });

  const add_to_cart = createTool({
    id: 'add_to_cart',
    description:
      'Add a product to the HEB cart by its absolute product-detail URL, using ' +
      "HEB's deterministic add-to-cart control. Navigates to the product page, " +
      'clicks add-to-cart, and verifies the cart count actually increased. ' +
      'Returns { productUrl, status, detail, cartCountBefore, cartCountAfter }: ' +
      'status "added" means it was added (verified); "blocked" means the API ' +
      'rejected it (bot/auth — the session must run on Browserbase); ' +
      '"not-found"/"unknown"/"error" explain any other outcome in `detail`.',
    inputSchema: z.object({ productUrl: z.string().url() }),
    execute: async ({ productUrl }) => {
      const result = await addProductToCart(ctx.page, productUrl);
      console.log(`[add_to_cart] ${productUrl} → ${result.status} (${result.detail})`);
      return result;
    },
  });

  const remove_from_cart = createTool({
    id: 'remove_from_cart',
    description:
      'Remove a product from the HEB cart by its absolute product-detail URL, ' +
      "using HEB's deterministic remove control on the cart page. Opens the cart, " +
      'matches the line by product id, clicks remove, and verifies the line is ' +
      'gone / the cart count dropped. Returns { productUrl, status, detail, ' +
      'cartCountBefore, cartCountAfter }: status "removed" means it was removed ' +
      '(verified); "not-in-cart" means no matching line; "blocked" means the API ' +
      'rejected it (bot/auth — run on Browserbase); "unknown"/"error" otherwise.',
    inputSchema: z.object({ productUrl: z.string().url() }),
    execute: async ({ productUrl }) => {
      const result = await removeProductFromCart(ctx.page, productUrl);
      console.log(`[remove_from_cart] ${productUrl} → ${result.status} (${result.detail})`);
      return result;
    },
  });

  return { observe, act, get_verification_code, add_to_cart, remove_from_cart };
}
