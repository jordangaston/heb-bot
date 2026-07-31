---
title: Recipe → Cart — Use Cases
type: use-cases
feature: recipe-to-cart
milestone: 1 (design)
status: proposed
created: 2026-07-31
related:
  - docs/recipe-to-cart-design.md
---

# Recipe → Cart — Use Cases

## Purpose

Given a parsed recipe, add the products it needs — minus pantry staples and items already in
the cart — to the user's H-E-B cart: search for each ingredient, add the first product that
is that ingredient, and report the cart against the recipe.

**Milestone 1 is design only, exploratory.** This is *what* the system does; the
[design](recipe-to-cart-design.md) is *how*. Both are proposals, kept deliberately small.

## Scope

`shopRecipe(recipe: Recipe)` takes an already-parsed, already-normalized `Recipe` — parsing
and ingredient normalization are the existing `fetchRecipe`'s job (the caller runs it first).
So this feature covers only the shopping: plan, search, select, add, verify.

**In scope (v1):**

- One recipe.
- Add the **first search result that is the ingredient**, one unit, ignoring price, brand,
  quality, and preference.
- Skip pantry staples and ingredients already in the cart.
- A report reconciling the cart against the recipe.

**Out of scope:** parsing/normalization (upstream); quantity math; price/quality/preference
selection; substitution; multiple recipes; checkout.

## Actors

- **Caller** — parses the recipe (`fetchRecipe`) and invokes `shopRecipe`.
- **Orchestrator** (`shopRecipe`) — the deterministic flow under design.
- **H-E-B** — search, cart, and product pages behind login, with Imperva bot mitigation on
  cart writes.
- **Brain model** (Qwen) — invoked only to select a product from search results.

## Use cases

### UC-1 — Shop a recipe (happy path)

1. Caller invokes `shopRecipe(recipe)`.
2. Plan the shop: mark each ingredient `shop`, `skipped-pantry` (UC-2), or `skipped-optional`
   (UC-5).
3. Ensure login (UC-4).
4. Read the baseline cart (UC-3 uses it).
5. For each `shop` ingredient: search → select the first matching product → add → verify.
6. Re-read the cart, reconcile against the recipe (UC-6), and return the report.

**Guarantee:** every non-pantry, non-optional ingredient lands in exactly one reported
status — nothing is silently dropped.

### UC-2 — Skip pantry staples

An ingredient matching the curated pantry-staples set (salt, common spices, flour, sugar,
oil, water, and similar) is not searched or added; reported `skipped-pantry`.

### UC-3 — Skip ingredients already in the cart

When a chosen product is already in the cart (baseline) or was added earlier this run, skip
the add; reported `already-in-cart`.

### UC-4 — Ensure login first

Already logged in → proceed. Not logged in → run the existing interactive login (agent +
OTP). Login fails → abort before shopping; nothing is added.

### UC-5 — Skip optional ingredients

An ingredient marked optional ("(optional)", "for serving", "for garnish", "to taste") is
skipped; reported `skipped-optional`.

### UC-6 — Verify the cart against the recipe

After the adds, re-read the cart and reconcile:

- A shopped ingredient present in the final cart → confirmed.
- Reported `added` but absent from the cart → `add-unverified` (the write claimed success,
  the cart disagrees) — flagged, not hidden.
- Never found or never added → reported unmet, grouped so failures are not buried.

### Failure extensions

- **No search result** for any of the ingredient's search terms → `no-candidate`; continue.
- **Results exist but none is the ingredient** → `no-match`, recording what was considered;
  continue.
- **Cart write blocked** (Imperva rate-limited the session — can happen on any session,
  including Browserbase, once HEB has seen enough traffic) → `blocked`; stop further adds
  (once rate-limited, the rest will block too) and mark the rest `blocked`. The run still
  reports fully.
- **Add errors otherwise** (`not-found`/`unknown`/`error`) → `error` with detail; continue.

## Non-functional expectations

- **Bounded, cheap:** one search per ingredient (plus bounded fallbacks), one selection pass,
  one add per shopped ingredient, two cart reads. The only open-ended loop is inside login.
- **No silent failure:** every ingredient ends in a reported status.
- **Safe re-runs:** UC-3 skips items already in the cart, so re-running does not duplicate.
