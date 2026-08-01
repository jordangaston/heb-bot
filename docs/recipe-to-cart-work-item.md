---
title: Implement shopRecipe — add a recipe's ingredients to the HEB cart
type: work-item-spec
feature: recipe-to-cart
status: ready
created: 2026-07-31
related:
  - docs/recipe-to-cart-design.md
  - docs/recipe-to-cart-use-cases.md
---

# Work Item: `shopRecipe`

## Context

Implements milestone 1 of the recipe-shopping agent, per the approved
[design](recipe-to-cart-design.md) and [use cases](recipe-to-cart-use-cases.md). Given an
already-parsed `Recipe` (from the existing `fetchRecipe`), shop its ingredients into the HEB
cart: plan which to buy, ensure login, read the baseline cart, search for each, select the
first product that is the ingredient (LLM), add it, and reconcile the cart against the recipe.

Follow the codebase's stance — deterministic where the surface is structured; the model only
for the fuzzy selection judgment. Reuse existing primitives unchanged.

## Scope

Build the shopping orchestrator and its two supporting pieces. Parsing and normalization are
upstream (`fetchRecipe`) and out of scope.

## Deliverables

1. **`src/pantry.ts`** — a curated static set of pantry staples plus a predicate.
   - `isPantryStaple(ingredient: Ingredient): boolean` — true when a normalized search term
     matches the staples set.
   - Starter set (conservative; shelf-stable basics only — NOT perishables like butter or
     cream): salt, kosher salt, sea salt, black pepper, pepper, sugar, granulated sugar,
     brown sugar, flour, all-purpose flour, water, baking soda, baking powder, vanilla
     extract, and common oils (olive oil, vegetable oil, canola oil, cooking spray) and
     common dried/ground spices (cinnamon, cumin, paprika, garlic powder, onion powder,
     chili powder, oregano, basil, thyme, nutmeg).
   - Match on a normalized form (lowercase, trimmed) of each `searchTerm`.

2. **`src/selectProduct.ts`** — the one LLM call, mirroring `normalizeIngredients.ts`
   (OpenAI-compatible DashScope call via `brainModelConfig`, temperature 0, JSON response,
   zod-validated).
   - `selectProduct(ingredient: Ingredient, results: SearchItem[]): Promise<SelectedProduct>`
     where `SelectedProduct = { index: number | null; reason: string }`.
   - Prompt input: the ingredient's primary search term + `{ name, size }` for the results,
     indexed. Output: the first index whose product genuinely IS the ingredient (reject
     accessories, tools, flavorings-of, different products sharing a word), or `null`.
   - Returns `{ index: null, reason }` (no throw) when `results` is empty.
   - Throws on a model/HTTP error or a reply failing schema validation.

3. **`src/shopRecipe.ts`** — the orchestrator and its result types.
   - `shopRecipe(context: AgentContext, recipe: Recipe): Promise<ShoppingReport>` — `context`
     first, matching the existing `fetchCart(ctx)` / `fetchSearchResults(ctx, …)` convention;
     `recipe` is the domain input (already parsed, not a URL or meal plan).
   - Types per design §6: `IngredientStatus`, `IngredientResult`, `ShoppingReport`.
   - Flow per design §3: plan (optional → `skipped-optional`; pantry → `skipped-pantry`; else
     `shop`) → `ensureLoggedIn` (fail → return early) → `fetchCart` baseline → per `shop`
     ingredient { search first term with results (`page:1`), `selectProduct`, dedupe against
     cart + this run, `addProductToCart` } → `fetchCart` verify (`added` absent →
     `add-unverified`) → build `ShoppingReport`.
   - On the first `blocked` add, stop attempting further adds and mark remaining shop
     ingredients `blocked`.

4. **`src/shopRecipe.cli.ts`** + a `"shop"` script in `package.json`
   (`tsx src/shopRecipe.cli.ts`).
   - Usage: `npm run shop -- <recipe-url> [--headed]`.
   - Loads `.env`, launches the session (provider configurable — default Browserbase for cart
     writes; a `HEB_SESSION=local` env or `--local` flag selects the local cloakbrowser),
     runs `fetchRecipe(url)` then `shopRecipe(ctx, recipe)`, and prints the report + stats
     (mirroring `run.ts`).

## Acceptance criteria

1. `npm run typecheck` passes.
2. `isPantryStaple` returns true for an ingredient whose search term is "salt" / "all-purpose
   flour" and false for "strawberries" / "mascarpone".
3. `selectProduct` returns `{ index: null }` for empty results without calling the model, and
   validates the model reply against a zod schema (throws on a malformed reply).
4. `shopRecipe` assigns exactly one `IngredientStatus` to every ingredient and returns a
   `ShoppingReport` whose `summary` counts are consistent with `results`.
5. `shopRecipe` returns early (no adds) when `ensureLoggedIn` fails.
6. On a `blocked` add, no further add is attempted and remaining shop ingredients are
   `blocked`.
7. End-to-end: `npm run shop -- https://www.halfbakedharvest.com/strawberry-and-cream-stuffed-croissant-french-toast/`
   produces a report that skips pantry staples, adds found ingredients (e.g. strawberries,
   mascarpone/cream cheese, croissants, heavy cream), and lists any unmet ingredients — run
   manually against a logged-in session.

## Out of scope

- Parsing / normalization (upstream `fetchRecipe`).
- Quantity / pack-count math (buy one unit).
- Price / quality / preference selection; substitution.
- Multiple recipes / meal-plan aggregation and optimization.
- Checkout, scheduling.

## Constraints

- Apply the `naming-guidelines` skill to every new identifier; match existing codebase terms
  (`context`/`ctx`, `status` fields, `…Result` type suffixes).
- Reuse unchanged: `recipe.ts` (`Recipe`, `Ingredient`), `agent/search.ts`
  (`fetchSearchResults`, `SearchItem`), `agent/cart.ts` (`fetchCart`, `CartItem`),
  `agent/addToCart.ts` (`addProductToCart`, `AddToCartResult`), `agent/login.ts`
  (`ensureLoggedIn`), `agent/models.ts` (`brainModelConfig`, `AGENT_MODEL`), `session.ts`,
  `browserbase.ts`.
- Comments only where the code cannot be understood without them (per global CLAUDE.md).

## Testing (decided)

Add `vitest` (a `test` devDependency + `"test": "vitest run"` script). Unit-test the two
pure/testable seams:

- `src/pantry.test.ts` — `isPantryStaple` (true for "salt" / "all-purpose flour"; false for
  "strawberries" / "mascarpone"; case/whitespace-insensitive).
- `src/selectProduct.test.ts` — the non-model branches: `{ index: null }` for empty results
  without calling the model; a valid model reply parses; a malformed reply / bad JSON throws
  (mock the model call / `fetch`); code-fence stripping.

`shopRecipe.ts` and `shopRecipe.cli.ts` are I/O-bound — verified by the manual end-to-end run
(AC 7). Per global CLAUDE.md: any generated test must pass, and `npm test` + `npm run
typecheck` must both be green before a task is done.
