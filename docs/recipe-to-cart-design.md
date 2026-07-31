---
title: Recipe → Cart — Technical Design
type: design
feature: recipe-to-cart
milestone: 1 (design)
status: proposed
created: 2026-07-31
related:
  - docs/recipe-to-cart-use-cases.md
---

# Recipe → Cart — Technical Design

## 1. Summary

`shopRecipe(recipe: Recipe)` is a deterministic function that shops a parsed recipe into the
H-E-B cart. It plans which ingredients to buy, ensures login, searches for each, adds the
first product that is the ingredient, and reconciles the cart against the recipe.

It takes an already-parsed `Recipe`, so parsing and ingredient normalization stay in the
existing `fetchRecipe` (the caller runs it first). The only new model call is `selectProduct`
— choosing a product from search results. Everything else is deterministic code over the
primitives that already exist. This matches the codebase's stance: *deterministic where the
surface is structured, the model only where it is fuzzy.*

This is exploratory. The design stays small on purpose; §7 lists the few decisions worth
settling before code.

## 2. Interface & scope

```ts
function shopRecipe(recipe: Recipe): Promise<ShoppingReport>;
```

One recipe, in the shape `fetchRecipe` already returns (`recipe.ingredients: Ingredient[]`,
each with `searchTerms`, `measurements`, `optional`). No URL, no meal plan — a recipe becomes
one item in a meal plan later, but that is a separate milestone and not modeled here.

The session (`page`, credentials, inbox) comes from the existing `AgentContext`; whether
`shopRecipe` takes it as a second parameter or closes over it is an implementation detail
settled when we wire the entry point.

## 3. Flow

Sequential — every step shares one authenticated page.

1. **Plan.** For each `Ingredient`, assign a starting `status`: `skipped-optional` when
   `optional`; else `skipped-pantry` when a search term is in the pantry-staples set; else
   `shop`. (UC-2, UC-5)
2. **Ensure login.** `ensureLoggedIn` once, up front. `failed` → return early, nothing
   added. (UC-4)
3. **Read baseline cart.** `fetchCart` → the set of product URLs already present. (UC-3)
4. **Per ingredient (`shop` only):**
   - **Search** — try `searchTerms` in order; take the first that returns results via
     `fetchSearchResults(ctx, { query: term, page: 1 })`; keep the top few. None → `no-candidate`.
   - **Select** — `selectProduct(ingredient, results)` → the first matching product, or none
     → `no-match`.
   - **Dedupe** — chosen URL already in the cart or chosen earlier this run → `already-in-cart`.
   - **Add** — `addProductToCart(page, url)`: `added` (count-verified); `blocked` → stop
     further adds (rate-limited, §5.1), rest `blocked`; otherwise `error`. (UC-3, UC-6 ext.)
5. **Verify.** `fetchCart` again; a shopped ingredient absent from the cart becomes
   `add-unverified`. (UC-6)
6. **Report.** Return `ShoppingReport`, with unmet/blocked/error grouped separately from the
   clean results.

## 4. `selectProduct` — the one new model call

The single fuzzy judgment. H-E-B search for a bare term ("butter", "cream") ranks accessories
and adjacent products above the real one, so the first *result* is not reliably the first
*match* — which is why this is a model call, not `results[0]`.

```ts
function selectProduct(
  ingredient: Ingredient,
  results: SearchItem[],
): Promise<{ index: number | null; reason: string }>;
```

Input handed to the model: the ingredient's primary search term plus `{ name, size }` for the
top results — nothing else. Output: the first index that genuinely is the ingredient, or
`null`. Built like `normalizeIngredients` (tight system prompt, temperature 0, zod-validated).
(Decided: an LLM call over deterministic `results[0]`, for tail accuracy — §7.)

## 5. Context & tools

The function is the orchestrator; its "tools" are the existing deterministic primitives, and
the model sees only the selection sub-problem with a minimal context.

- **Hot path (every run):** `fetchCart`, `fetchSearchResults`, `addProductToCart`,
  `ensureLoggedIn` — all built, all report their own consequence (`AddToCartResult` verifies
  the cart count; `LoginOutcome`). Plus the one `selectProduct` call.
- **Reference data:** the curated pantry-staples set. Versioned so the plan step is
  predictable, not re-guessed per run.
- **Escape hatch:** the existing observe/act login agent + `get_verification_code` (the one
  genuinely unstructured surface), reached only through `ensureLoggedIn`.

### 5.1 Session provider (configurable)

The session comes from either the local cloakbrowser (`launchSession`, persistent
`.heb-profile`, auto-login) or Browserbase (`launchBrowserbaseSession`, fresh cloud
reputation, ephemeral — re-logs in per run via OTP auto-read). Both exist today; **which one
`shopRecipe` runs on is a config choice**, not a design fork.

Neither is immune to HEB's Imperva rate limiting — it is volume-based and can `block` a cart
write on either provider; Browserbase just tends to start with cleaner reputation. So
`blocked` stays a possible outcome regardless of provider: on the first one, step 4 stops and
reports (a re-run is safe — UC-3 skips what is already in the cart).

## 6. Data model

```ts
type IngredientStatus =
  | 'shop'            // planned, not yet resolved
  | 'added'
  | 'already-in-cart'
  | 'skipped-pantry'
  | 'skipped-optional'
  | 'no-candidate'    // search returned nothing
  | 'no-match'        // results existed, none was the ingredient
  | 'blocked'         // cart write rejected by bot mitigation
  | 'error'
  | 'add-unverified'; // add reported success, cart disagrees

interface IngredientResult {
  ingredient: Ingredient;      // from the recipe
  status: IngredientStatus;
  product?: SearchItem;        // the chosen product, when one was
  reason?: string;             // selection reason or failure detail
  addResult?: AddToCartResult; // pass-through of the primitive's verdict
}

interface ShoppingReport {
  recipe: { name: string; url?: string };
  results: IngredientResult[];
  cartBefore: CartItem[];
  cartAfter: CartItem[];
  summary: {
    added: number; alreadyInCart: number;
    skippedPantry: number; skippedOptional: number; unmet: number;
  };
}
```

One `status` per ingredient — no separate plan/disposition type. `Recipe`, `Ingredient`,
`SearchItem`, `CartItem`, `AddToCartResult` are existing shapes, reused unchanged.

## 7. Decisions

1. **Selection** — use the LLM `selectProduct` call, not deterministic `results[0]`, for
   accuracy on the search-ranking tail. §4.
2. **Pantry staples** — a curated static set in `src/pantry.ts`, checked in the plan step.
   (Folding an `optional`-style flag into `normalizeIngredients` is a possible later change,
   not v1.)
3. **Session provider** — local vs Browserbase is a config toggle (§5.1), defaulting to
   Browserbase for cart writes; both already log in.

## 8. Suggested files (implementation milestone)

- `src/shopRecipe.ts` — the orchestrator and `ShoppingReport` / `IngredientResult` types.
- `src/selectProduct.ts` — the model call, mirroring `normalizeIngredients.ts`.
- `src/pantry.ts` — the curated staples set + `isPantryStaple`.
- `src/shopRecipe.cli.ts` — a thin `npm run shop -- <recipe-url>` that runs `fetchRecipe`
  then `shopRecipe`, on a Browserbase session.
- Reused unchanged: `recipe.ts`, `agent/search.ts`, `agent/cart.ts`, `agent/addToCart.ts`,
  `agent/login.ts`, `session.ts`, `browserbase.ts`.
```
