/**
 * Email OTP retrieval, copied from AutoApply's ImapFlowImpl.waitForMessage: poll
 * Gmail's All Mail on one held connection (NOOP + SEARCH SINCE a coarse window),
 * walk UIDs newest-first applying a precise freshness cutoff and a
 * subdomain-tolerant sender match, and pull the code from the newest match.
 *
 * Trimmed from AutoApply's hexagonal version for this single-user dev spike:
 * credentials come from env (not an encrypted store), and HEB's code is a known
 * 6-digit number, so a regex replaces the LLM CodeExtractor.
 */
import { ImapFlow } from 'imapflow';
import type { FetchQueryObject } from 'imapflow';

export type VerificationCodeResult =
  | { status: 'success'; error: null; code: string }
  | { status: 'fail'; error: string; code: null };

export interface EmailInbox {
  /** Gmail address that receives the OTP (IMAP user). */
  user: string;
  /** Gmail app password (IMAP is App-Password only under 2FA). */
  appPassword: string;
}

export interface WaitOptions {
  /** Sender domain to match, subdomain-tolerant (e.g. "heb.com"). */
  senderDomain: string;
  /** How long to poll before giving up. */
  timeoutMs: number;
}

const GMAIL_ALL_MAIL = '[Gmail]/All Mail';
const ALL_SPECIAL_USE = '\\All';
const GMAIL_SPAM = '[Gmail]/Spam';
const POLL_INTERVAL_MS = 5_000;
/** Accept mail newer than (wait start − cushion): tolerates an OTP that landed just before we started. */
const FRESHNESS_CUSHION_MS = 5 * 60 * 1000;
/** Coarse, timezone-proof SEARCH prefilter; the precise cutoff filters within it. */
const SEARCH_SINCE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

const FETCH_QUERY: FetchQueryObject = {
  envelope: true,
  internalDate: true,
  source: true,
};

/**
 * Wait for a fresh HEB OTP email and return its 6-digit code. Polls one held
 * IMAP connection until a match or the deadline, then extracts the code.
 *
 * @param inbox - Gmail credentials (address + app password) for the IMAP connection
 * @param opts - Sender domain to match and how long to poll before giving up
 * @returns A success result with the code, or a fail result with the reason
 */
export async function waitForVerificationCode(
  inbox: EmailInbox,
  opts: WaitOptions,
): Promise<VerificationCodeResult> {
  const startedAt = Date.now();
  const cutoff = startedAt - FRESHNESS_CUSHION_MS;
  const searchSince = new Date(startedAt - SEARCH_SINCE_LOOKBACK_MS);
  const deadline = startedAt + opts.timeoutMs;

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: inbox.user, pass: inbox.appPassword },
    logger: false,
  });

  try {
    await client.connect();
  } catch (err) {
    return fail(`IMAP login failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Gmail OTP mail can land in Spam (excluded from All Mail), so poll both.
  const allMail = await resolveAllMail(client);
  const mailboxes = [allMail, GMAIL_SPAM];
  try {
    while (true) {
      for (const box of mailboxes) {
        const email = await searchMailbox(client, box, opts.senderDomain, searchSince, cutoff);
        if (email) {
          const code = extractCode(email.subject, email.text);
          if (code) return { status: 'success', error: null, code };
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return fail('No verification email arrived (code likely came by SMS)');
      await delay(Math.min(POLL_INTERVAL_MS, remaining));
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Open one mailbox read-only and search it for a fresh sender match.
 *
 * @param client - Connected IMAP client
 * @param path - Mailbox path to open (e.g. All Mail or Spam)
 * @param senderDomain - Sender domain to match, subdomain-tolerant
 * @param searchSince - Coarse lower bound passed to the IMAP SEARCH
 * @param cutoffMs - Precise freshness cutoff (epoch ms); mail older than this is ignored
 * @returns The newest matching email, or null when the mailbox is absent or has no match
 */
async function searchMailbox(
  client: ImapFlow,
  path: string,
  senderDomain: string,
  searchSince: Date,
  cutoffMs: number,
): Promise<FoundEmail | null> {
  let lock;
  try {
    lock = await client.getMailboxLock(path, { readOnly: true });
  } catch {
    return null; // mailbox may not exist (e.g. no Spam) — skip it
  }
  try {
    // NOOP forces Gmail to flush new-message state on the held connection;
    // without it SEARCH keeps returning the pre-wait set.
    await client.noop();
    return await searchForMatch(client, senderDomain, searchSince, cutoffMs);
  } finally {
    lock.release();
  }
}

interface FoundEmail {
  subject: string;
  text: string;
}

/**
 * SEARCH the coarse window, walk UIDs newest-first, return the newest fresh match from the sender.
 *
 * @param client - Connected IMAP client, with a mailbox already locked open
 * @param senderDomain - Sender domain to match, subdomain-tolerant
 * @param searchSince - Coarse lower bound passed to the IMAP SEARCH
 * @param cutoffMs - Precise freshness cutoff (epoch ms); the walk stops once a UID predates it
 * @returns The newest fresh email from the sender, or null when none matches
 */
async function searchForMatch(
  client: ImapFlow,
  senderDomain: string,
  searchSince: Date,
  cutoffMs: number,
): Promise<FoundEmail | null> {
  const uids = await client.search({ since: searchSince }, { uid: true });
  if (!uids) return null;
  for (const uid of [...uids].reverse()) {
    const fetched = await client.fetchOne(uid, FETCH_QUERY, { uid: true });
    if (!fetched) continue;
    // UIDs are chronological: once one is older than the cutoff, all remaining are too.
    if (fetched.internalDate && new Date(fetched.internalDate).getTime() < cutoffMs) break;
    const from = fetched.envelope?.from?.[0]?.address ?? '';
    if (!fromDomainMatches(from, senderDomain)) continue;
    const source = fetched.source ? fetched.source.toString('utf8') : '';
    return { subject: fetched.envelope?.subject ?? '', text: stripToText(source) };
  }
  return null;
}

/**
 * Subdomain-tolerant match: the from-address domain is, or ends with, `.domain`.
 *
 * @param from - The sender's full email address
 * @param domain - The domain to match against (e.g. "heb.com")
 * @returns Whether the sender's domain equals or is a subdomain of `domain`
 */
function fromDomainMatches(from: string, domain: string): boolean {
  const at = from.lastIndexOf('@');
  if (at < 0) return false;
  const host = from.slice(at + 1).toLowerCase();
  const target = domain.toLowerCase();
  return host === target || host.endsWith(`.${target}`);
}

/**
 * Strip an email's raw MIME source to human-readable text: undo quoted-printable soft breaks, drop tags/entities.
 *
 * @param raw - The raw MIME source of the email
 * @returns The flattened, human-readable text
 */
function stripToText(raw: string): string {
  return raw
    .replace(/=\r?\n/g, '') // quoted-printable soft line breaks (can split the code)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Verification-context words the real code sits next to (never near header noise). */
const CODE_KEYWORD = /(code|verif|one[- ]?time|pass[- ]?code|expires|access your account)/i;

/**
 * Pull the OTP: the exactly-6-digit run nearest a verification keyword. We
 * extract from the whole MIME source (body + headers), and headers are full of
 * 6-digit noise — timestamps, message-ids, the `-000000@` bounce address — so a
 * naive "first 6 digits" grabs garbage. Anchoring to keyword context ("… access
 * your account. 346969 This code expires …") skips all of it. The
 * `(?<!\d)\d{6}(?!\d)` guard rejects 6-digit slices of longer header numbers.
 *
 * @param subject - The email subject line
 * @param text - The flattened email body/source text
 * @returns The 6-digit code, or null when no keyword-anchored code is found
 */
export function extractCode(subject: string, text: string): string | null {
  const combined = `${subject}\n${text}`;
  for (const match of combined.matchAll(/(?<!\d)\d{6}(?!\d)/g)) {
    const start = match.index ?? 0;
    const surroundingText = combined.slice(Math.max(0, start - 45), start + 6 + 45);
    if (CODE_KEYWORD.test(surroundingText)) return match[0];
  }
  return null;
}

/**
 * Resolve Gmail's All Mail path, falling back to the locale-independent `\All` flag.
 *
 * @param client - Connected IMAP client used to list mailboxes
 * @returns The All Mail mailbox path
 */
async function resolveAllMail(client: ImapFlow): Promise<string> {
  const mailboxes = await client.list();
  if (mailboxes.some((box) => box.path === GMAIL_ALL_MAIL)) return GMAIL_ALL_MAIL;
  const special = mailboxes.find((box) => box.specialUse === ALL_SPECIAL_USE);
  return special?.path ?? GMAIL_ALL_MAIL;
}

/**
 * Build a failed result carrying the given human-readable reason.
 *
 * @param error - The human-readable failure reason
 * @returns A fail-status VerificationCodeResult
 */
function fail(error: string): VerificationCodeResult {
  return { status: 'fail', error, code: null };
}

/**
 * Resolve after `ms` milliseconds (used to space out inbox polls).
 *
 * @param ms - How long to wait, in milliseconds
 * @returns A promise that resolves after the delay
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
