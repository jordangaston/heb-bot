import { describe, it, expect } from 'vitest';
import { parseOrderDate } from './parseOrderDate.js';

describe('parseOrderDate', () => {
  it('parses a date with a trailing time slot', () => {
    const parsed = parseOrderDate('Jul 22, 2026, 3:30–4:00pm');
    expect(parsed).toBeInstanceOf(Date);
    expect(parsed?.getFullYear()).toBe(2026);
    expect(parsed?.getMonth()).toBe(6); // July is month index 6
    expect(parsed?.getDate()).toBe(22);
  });

  it('parses a bare date', () => {
    const parsed = parseOrderDate('Jul 22, 2026');
    expect(parsed?.getFullYear()).toBe(2026);
    expect(parsed?.getMonth()).toBe(6);
    expect(parsed?.getDate()).toBe(22);
  });

  it('returns undefined for input with no parseable date', () => {
    expect(parseOrderDate('')).toBeUndefined();
    expect(parseOrderDate('processing')).toBeUndefined();
    expect(parseOrderDate(null)).toBeUndefined();
    expect(parseOrderDate(undefined)).toBeUndefined();
  });
});
