description: A storage module can now state that the hidden row number it files a split table's rows under is computed from the row's own data, rather than handed out once when the row is created. Nothing about writes changes yet — this records the fact and refuses it when it does not make sense.
architecture: docs/lens-default-mapper.md#the-module-mapping-advertisement
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # SharedKey.derivation (~177)
  - packages/quereus/src/schema/lens-compiler.ts  # resolveAnchorKeyColumn + allocatorDefaultExample + validateKeyDerivation + validateRowDerivedDefault + findMutationOrdinalCall (~2176-2342); call site ~2042
  - packages/quereus/src/schema/mapping-advertisement-tags.ts  # keyderivation facet
  - packages/quereus/src/schema/reserved-tags.ts  # DECOMP_KEYDERIVATION_VALUES, registry entry, suggestion string
  - packages/quereus/src/planner/mutation/write-row-columns.ts  # the lifted collector
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # collector removed, imported instead
  - packages/quereus/src/planner/analysis/check-extraction.ts  # findRejectedFunctionCall now exported
  - packages/quereus/test/lens-advertisement.spec.ts  # the deploy-validation arms
  - packages/quereus/test/schema/reserved-tags.spec.ts  # enum-member + registry-count arms
  - docs/lens-default-mapper.md  # The module mapping advertisement
----
Shipped. A module may now declare `SharedKey.derivation: 'insert-time' | 'row-derived'` (absent ⇒ `insert-time` ⇒ today's rule), spelled on a basis table as `quereus.lens.decomp.keyderivation.<id>`, and a `'row-derived'` claim is refused at deploy unless it can mean something. **No write behaviour changed**: a decomposition declaring `row-derived` still updates in place exactly as one declaring `insert-time` does. The move itself is the write-path half, still to come.

Implemented in `ticket(implement): feat-decomposition-declares-a-row-derived-surrogate`; reviewed and amended here.

## What landed

The field, its tag form with a closed value set in the reserved-tag registry, and `validateKeyDerivation` in `schema/lens-compiler.ts`, which refuses a `'row-derived'` claim declared alongside any of: a `logical-tuple` key; a multi-column shared key; a whole-row relation; an anchor `default` that reads no logical column (the documented per-row allocator); a `default` reading a name the logical table does not declare; a non-deterministic `default`; a `default` calling `mutation_ordinal()`; a `default` holding a nested write. Each arm pushes its own sited message onto the aggregated `errors` list, so a malformed claim aborts the deploy atomically before any catalog mutation. The determinism and `mutation_ordinal()` arms are properties of the declaration, not of a statement, so `nondeterministic_schema` does not lift them.

The `writeRowColumns` walk moved out of `planner/building/view-mutation-builder.ts` into `planner/mutation/write-row-columns.ts`, verbatim but for `export` and a reworded docblock; it now serves the constraint-gating fallback it already served plus this validator, and will serve the write path next. `check-extraction.ts`'s private `callsRejectedFunction` gained a public sibling `findRejectedFunctionCall` returning the offending call rather than a boolean, so the refusal can name the function; `callsRejectedFunction` is one line over it, so there is still one walk.

## Review findings

Reviewed the implement diff first, then the handoff. Lint, typecheck and the full `@quereus/quereus` suite were re-run after the amendments below.

**Fixed inline (minor)**

- **The new validators were inserted between `validateRowRelation`'s docblock and `validateRowRelation` itself** (`schema/lens-compiler.ts`). Two JSDoc blocks ended up back to back, so the 27-line block documenting whole-row-relation validation attached to `validateKeyDerivation`, and `validateRowRelation` was left undocumented — wrong in every IDE tooltip and to anyone reading the file. Moved the three new functions above that docblock; no logic change.
- **The anchor key column was resolved twice, four duplicated lines apart** — once by the existing surrogate-needs-a-DEFAULT arm and once by `validateKeyDerivation`, each doing its own `keyColumnsByRelation.get` / `memberTables.get` / case-insensitive `columns.find`. Extracted `resolveAnchorKeyColumn` returning `{ table, name, column }` or undefined (undefined meaning "another arm already reports why"). The documented allocator recipe was also spelled out twice in two refusal messages; extracted `allocatorDefaultExample` so the missing-DEFAULT refusal and the row-derived "reads nothing of the row" refusal suggest the same thing.

**Checked by running the code — no defect, and no new test**

- **Non-determinism nested inside the lookup subquery is caught.** The declared shape *is* a subquery, so this matters more than the test's top-level `random()` arm. `default (select h.rowId from P h where h.value = new.user_id + random())` is refused with the determinism message — `walkAstNodes` discovers children reflectively, so it descends into subqueries. No arm added: the existing `random()` arm pins the gate, and the walk is pinned elsewhere.
- **No false refusal of a realistic row-derived default.** `select max(h.rowId) from P h where …`, `coalesce((select max(h.rowId) from P h where …), 0)` and a `case` / `length(new.note)` predicate all deploy. Aggregate and scalar builtins in the lookup are registered deterministic, so the permissive determinism probe lets them through — worth confirming, because a wrongly-rejected `max` would have made the canonical shape undeployable.
- **`mutation_ordinal()` is not caught by the determinism arm first**, so `findMutationOrdinalCall` is live rather than dead: it is registered as deterministic within a row, which is why it needs its own arm. The test's message assertion already distinguishes the two.
- **`writeRowColumns` also collects `old.`-qualified and bare top-level names**, neither of which can legitimately appear in a basis-table `default`. Not reachable: `SchemaManager.validateOneDefault` refuses both before the table exists (`old.user_id` → "binds nothing"; a bare column → "may not reference a bare column"), so the validator never sees one. Confirmed by running both.
- **`derivation` survives onto the lens slot.** `LensSlot.decomposition` is assigned the `StorageShape` by reference and nothing clones or rebuilds a `SharedKey` — the two constructions in the tree are the tag assembler and the test fixtures. The write-path ticket can read it off the slot. No assertion needed for a field that is never copied.
- **The nested-write backstop is reachable, so it earns its four lines.** The implement handoff flagged it as possibly dead. `SchemaManager.createBackingTable` does not call `validateDefaultDeterminism` (verified at `schema/manager.ts:3400` against the gated `createTable` path at `:3257`), so a module-supplied backing table's column default reaches the catalog ungated. Kept, untested — no SQL reaches it.
- **A misspelled tag value degrades safely.** `assembleAdvertisement` casts the accumulated string to `SharedKey['derivation']` on the strength of the registry's closed value set, as it already does for `role` and `keykind`. A value that somehow evaded the registry is neither `'row-derived'` nor validated, so it reads as today's `insert-time` — the safe direction, and better than the `keykind` precedent, where an unrecognised value matches neither branch and skips arity validation entirely.

**Evidence appended to an existing ticket, not filed fresh**

- `schema/lens-compiler.ts` is now 2,534 lines (`wc -l`, 2026-12-13; 2,358 before this ticket). The site is already claimed by `debt-oversized-source-files`, which names the advertisement-resolution-and-validation concern as one of the file's four separable halves; updated its measurement and its per-file section rather than filing a second size ticket.

**Tripwires and accepted tradeoffs** — the three the implementer recorded were re-read at their sites and left as they stand: the accepted tradeoff refusing a `rowRelation` + `row-derived` combination outright, the deliberate non-refusal of an equally inert override, and the deploy-time-determinism tripwire deferring to `bug-function-reregistration-leaves-stale-optimizer-facts`. None of my own were added, because every concern above either resolved to "no defect" or was fixed outright.

**Nothing filed.** No major findings. The one architectural concern the handoff invited — `schema/lens-compiler.ts` importing from `planner/analysis/` — is consistent with the file's existing imports from `planner/mutation/`, `planner/building/`, `planner/util/` and `planner/nodes/`; a layering invariant for that seam would be a repo-wide decision, not this ticket's.

**Tests**: added none, cut none. The seven refusal arms and two accept arms pin the specification's conditions on logic with real branching; the two `reserved-tags.spec.ts` lines pin the enum. The declaration-only half has no behaviour left to verify — the fact is declared, validated, and inert by design.

## Validation

`yarn docs:check` OK. `yarn workspace @quereus/quereus run typecheck` clean, `run lint` clean (eslint plus the test-file `tsc` pass), `node test-runner.mjs` green — 11429 passing, 23 pending, 0 failing, unchanged from the implement run. No pre-existing failures surfaced.
