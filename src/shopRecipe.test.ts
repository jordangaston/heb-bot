import { describe, it, expect } from 'vitest';
import { productKey } from './shopRecipe.js';

describe('productKey', () => {
  it('extracts the trailing numeric id from a product-detail URL', () => {
    expect(productKey('https://www.heb.com/product-detail/sunups-grade-a-large-white-eggs-12-ct/392291')).toBe(
      '392291',
    );
  });

  it('matches the same product across differing slugs and query strings', () => {
    // A search card and a cart line for the same product can carry different slugs
    // and query strings — the id must still match, which full-URL equality misses.
    const fromSearch = 'https://www.heb.com/product-detail/h-e-b-whole-milk-1-gal/500453';
    const fromCart = 'https://www.heb.com/product-detail/whole-milk/500453?source=cart';
    expect(productKey(fromSearch)).toBe(productKey(fromCart));
  });

  it('ignores a trailing slash', () => {
    expect(productKey('https://www.heb.com/product-detail/whole-milk/500453/')).toBe('500453');
  });

  it('falls back to the pathname when there is no numeric id', () => {
    expect(productKey('https://www.heb.com/product-detail/some-slug-only')).toBe(
      '/product-detail/some-slug-only',
    );
  });

  it('falls back to the raw string when the URL will not parse', () => {
    expect(productKey('not a url')).toBe('not a url');
  });
});
