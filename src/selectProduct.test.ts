import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { selectProduct } from './selectProduct.js';
import type { Ingredient } from './normalizeIngredients.js';
import type { SearchItem } from './agent/search.js';

/** An ingredient with a single primary search term. */
function ingredient(term: string): Ingredient {
  return { raw: term, searchTerms: [term], measurements: [], optional: false };
}

/** A search result carrying just a name. */
function result(name: string): SearchItem {
  return { productUrl: `https://heb.com/${name}`, imageUrl: 'https://heb.com/img', name };
}

/** A mock `fetch` returning `content` as the assistant message. */
function mockReply(content: string) {
  return vi.fn(async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content } }] }),
  })) as unknown as typeof fetch;
}

describe('selectProduct', () => {
  beforeEach(() => {
    process.env.DASHSCOPE_API_KEY = 'test';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns { index: null } for empty results without calling the model', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const selection = await selectProduct(ingredient('butter'), []);

    expect(selection.index).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses a valid model reply to the chosen index', async () => {
    vi.stubGlobal('fetch', mockReply(JSON.stringify({ index: 1, reason: 'the real butter' })));

    const selection = await selectProduct(ingredient('butter'), [result('butter dish'), result('salted butter')]);

    expect(selection.index).toBe(1);
    expect(selection.reason).toBe('the real butter');
  });

  it('parses a code-fenced reply', async () => {
    const fenced = '```json\n{"index": 0, "reason": "match"}\n```';
    vi.stubGlobal('fetch', mockReply(fenced));

    const selection = await selectProduct(ingredient('milk'), [result('whole milk')]);

    expect(selection.index).toBe(0);
  });

  it('throws on a malformed reply', async () => {
    vi.stubGlobal('fetch', mockReply('not json at all'));

    await expect(selectProduct(ingredient('milk'), [result('whole milk')])).rejects.toThrow();
  });

  it('throws when the reply fails schema validation', async () => {
    vi.stubGlobal('fetch', mockReply(JSON.stringify({ index: 'first', reason: 'bad type' })));

    await expect(selectProduct(ingredient('milk'), [result('whole milk')])).rejects.toThrow();
  });

  it('treats an out-of-range index as no match', async () => {
    vi.stubGlobal('fetch', mockReply(JSON.stringify({ index: 5, reason: 'hallucinated' })));

    const selection = await selectProduct(ingredient('milk'), [result('whole milk'), result('skim milk')]);

    expect(selection.index).toBeNull();
  });

  it('treats a negative index as no match', async () => {
    vi.stubGlobal('fetch', mockReply(JSON.stringify({ index: -1, reason: 'none qualify' })));

    const selection = await selectProduct(ingredient('milk'), [result('whole milk')]);

    expect(selection.index).toBeNull();
  });
});
