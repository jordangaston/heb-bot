/**
 * Best-effort parse of an H-E-B order's printed date into a `Date`.
 *
 * Order cards print a date, sometimes trailed by a pickup/delivery time slot
 * (e.g. "Jul 22, 2026, 3:30–4:00pm"). We only need the calendar day — for the
 * 90-day scrape window and the persisted `orderedAt` — so we pull the leading
 * "Month Day, Year" out and parse just that; the time range (with its en-dash)
 * is ignored. Anything without a recognizable date returns `undefined` so
 * callers can treat it as unknown rather than a wrong day.
 */

/** Leading "Month Day, Year", e.g. the "Jul 22, 2026" of a longer date line. */
const MONTH_DAY_YEAR = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/;

/**
 * Parse the leading calendar date of a printed order-date string.
 *
 * @param raw - The order's printed date, or null/undefined
 * @returns The parsed date, or `undefined` when no date could be read
 */
export function parseOrderDate(raw: string | null | undefined): Date | undefined {
  if (!raw) return undefined;
  const match = raw.match(MONTH_DAY_YEAR);
  if (!match) return undefined;
  const [, month, day, year] = match;
  const parsed = new Date(`${month} ${day}, ${year}`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
