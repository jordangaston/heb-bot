import { describe, it, expect } from 'vitest';
import { isPantryStaple } from './pantry.js';
import type { Ingredient } from './normalizeIngredients.js';

/** Build an Ingredient carrying just the search terms under test. */
function ingredient(...searchTerms: string[]): Ingredient {
  return { raw: searchTerms[0] ?? '', searchTerms, measurements: [], optional: false };
}

describe('isPantryStaple', () => {
  it('is true for a single-word staple', () => {
    expect(isPantryStaple(ingredient('salt'))).toBe(true);
  });

  it('is true for a multi-word staple', () => {
    expect(isPantryStaple(ingredient('all-purpose flour'))).toBe(true);
  });

  it('is false for a perishable', () => {
    expect(isPantryStaple(ingredient('strawberries'))).toBe(false);
    expect(isPantryStaple(ingredient('mascarpone'))).toBe(false);
  });

  it('ignores case and surrounding whitespace', () => {
    expect(isPantryStaple(ingredient('  SALT '))).toBe(true);
  });
});
