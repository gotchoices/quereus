description: The planner now uses a composite index for queries that pin the leading columns with equality tests and put a range on the next column, even when a pinned column is stored case-insensitively or ignoring trailing spaces. Before this it read the whole table instead, and with some storage modules returned rows in the wrong order.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts   # isEqualityOp; withCoverResidual; ConsumedConstraint.rule; prefix-range cover + seek; classifyCollationCover; moduleSeekCover; stampSeekProvenance
  - packages/quereus/src/vtab/best-access-plan.ts                           # EqualityPrefix, resolveEqualityPrefix, rangeServesKeyColumn doc, honorsCollatedRangeBounds doc
  - packages/quereus/src/vtab/memory/module.ts                              # prefix-range gate, findEqualityMatches
  - packages/quereus-store/src/common/store-module-access-plan.ts           # pkPrefixPlan, tryIndexAccessPlan
  - docs/module-authoring.md                                                # the prefix-range bullet and the resolveEqualityPrefix paragraph
  - docs/optimizer-rules.md                                                 # the ruleSelectAccessPath entry
  - packages/quereus/test/optimizer/range-seek-collation-bounds.spec.ts     # describe 'prefix equalities are judged as equalities…'; FlaglessBoundsMemoryModule
  - packages/quereus/test/vtab/memory-access-plan-collation.spec.ts         # expectation changed
  - packages/quereus-store/test/access-plan-predicate-collation.spec.ts     # expectation changed
  - packages/quereus-store/test/isolated-store.spec.ts                      # 'seeks a BINARY prefix equality with a trailing bound across the merge'
----

# Judge a prefix-range seek's prefix equalities as equalities

Landed in `ticket(implement): feat-prefix-range-seek-judges-prefix-equalities-as-equalities`, reviewed and completed here.

A **prefix-range seek** is an index seek with an equality on each leading key column (the prefix) and a lower and/or upper bound on the next key column, for example `where k = 'ALICE' and g > 1` over an index on `(k, g)`.

## What the capability is

The access-path rule's collation cover now judges each consumed seek constraint by its own operator rather than by one rule for the whole seek. `classifyCollationCover` derives the rule from the operator through the new `isEqualityOp(op)` — `=`, `IN` and `TUPLE_IN` take the equality rule (equal collations `MATCH`; a BINARY predicate over a non-BINARY key column `COARSER_SAFE`, meaning seek plus residual); every other operator takes the range rule (`MATCH` only on equal collations that are BINARY or backed by the module's `honorsCollatedRangeBounds`, anything else `MISMATCH_UNSAFE`). `ConsumedConstraint.rule: 'range'` forces the stricter rule onto an equality, and only `moduleSeekCover` sets it, preserving the accepted tradeoff its `NOTE:` records.

So a prefix-range seek whose prefix equality is BINARY over a NOCASE or RTRIM key column keeps its seek, with the equality re-applied above it by `withCoverResidual`, instead of declining the whole plan to a sequential scan. An index keyed `(k collate nocase, g)` puts the whole NOCASE-equal group of `k` in one contiguous run ordered by `g`, so the walk returns a superset of the byte-equal rows and the residual recovers exactly the predicate's rows; an incomparable prefix collation (RTRIM over NOCASE) still declines, because it accepts values from a different group.

With the rule accepting that shape, both bundled modules stopped withholding the plan for it: the `collationsExact` gates are gone from `MemoryTableModule.evaluateIndexAccess` and from the store's `pkPrefixPlan` and `tryIndexAccessPlan`, and `EqualityPrefix.collationsExact` is deleted from the public surface of `@quereus/quereus`. A module that does not advertise `honorsCollatedRangeBounds` now also keeps a collation-matched prefix seek, which retires the wrong-order result the old decline produced (an unordered scan under a surviving ordering claim) and with it the stale `NOTE:` on `orderingClaimSurvivesCollation`.

The module contract is correspondingly tighter, and is now stated in the two places a module author reads it: the prefix-range bullet of `docs/module-authoring.md` and the `honorsCollatedRangeBounds` doc comment. A module offering a prefix-range plan must compare each prefix value under that key column's declared collation for the walk's whole length — positioning, matching and stopping — whether or not it sets that flag, which governs range bounds only.

## Review findings

### Checked

- **The diff first.** Read `ticket(implement): feat-prefix-range-seek-judges-prefix-equalities-as-equalities` before the handoff summary, then re-derived each of the four "use cases to validate" and the five "unchanged and worth re-checking" shapes against the code.
- **The signature change is behaviour-preserving at every former call site.** Removing the per-call `isEquality` parameter only matters if a site's constraints disagree with their operators. The two former `true` sites feed only equality operators — the index-aware equality arm picks through `pickSeekEquality` → `isSingleColumnSeekEquality` (`=`, non-empty `IN`) plus `TUPLE_IN`, and the legacy PK arm filters `op === '='`. The former `false` sites feed only `findLower`/`findUpper` bounds or an `OR_RANGE`, except `moduleSeekCover`, which forces `rule: 'range'`. So only the prefix-range arm changes rule, which is the point of the ticket.
- **The superset argument holds.** Byte-equal values are a subset of the collation-equal group; `(k, g)` uniqueness makes `g` unique inside a group, so the group is ordered by `g` and a trailing bound selects a contiguous slice of it. Seek ⊇ predicate, and the residual recovers equality. The engine-side test's data interleaves case variants by `g` (`('alice',1), ('ALICE',2), ('alice',3), ('ALICE',4), ('Alice',5)`), so a walk that stopped at the first BINARY-differing row would drop `('ALICE',4)` and the assertion would fail.
- **Displacing the new leaf cannot lose the residual.** `stampSeekProvenance` descends the Filter wrapper, so a coarser-safe prefix-range seek's `pushedConstraints` carry the prefix equalities and the bounds; `rule-key-set-seek` peels the Filter (`peelToSeekableAccessLeaf`) and re-applies the AND of exactly those above the node it builds, and `rule-monotonic-range-access` only clones the leaf under its parent.
- **No row bound reaches a module that would over-count against it.** `stampRowBound` already withholds the granted bound whenever physical selection put a node above the leaf, and the new wrapper is a `FilterNode`. The store's LIMIT-aware pricing (`rowsToProduce` in `pkPrefixPlan`) is therefore optimistic for this shape — which is the behaviour `stampRowBound`'s own comment documents ("the plan stays as priced"), a mis-pricing and not a wrong answer.
- **Neither bundled module can now offer a plan the engine declines on collation.** A pin requires `collationRefines` (BINARY, or equal to the key collation) → `MATCH` or `COARSER_SAFE`; a trailing bound requires equality of collations, and both modules set `honorsCollatedRangeBounds` → `MATCH`. The invariant `tryIndexAccessPlan`'s doc comment asserts still holds.
- **The store's key-byte gates are independent of the predicate-collation gate that was removed.** `indexPrefixSeekIsCollationExact` still gates the secondary prefix window, and `pkOrderPreservingPrefix > prefixLen` is documented as strictly stronger than that exactness test, so a BINARY probe still encodes into the whole collation-equal byte window on both paths. Confirmed end to end by `yarn test:store` (the known gap asked for this), which passes apart from the pre-existing failure below.
- **`EqualityPrefix.collationsExact` has no remaining reader.** Grep across every `.ts` and `.md` outside `node_modules`, `dist` and `tickets/` finds none.
- **Ordering cannot be claimed over a window that no longer delivers it.** A `Filter` does not reorder, and the optimizer derives no column-constancy from a pushed equality (no constancy-based pruning of a required ordering exists), so the relaxation cannot drop a `Sort` that the old decline kept. The prefix half of the arm/ordering-check disagreement the deleted `NOTE:` described is genuinely gone: both now call `isEqualityOp`.
- **Docs reflect the new reality.** `docs/module-authoring.md` and `docs/optimizer-rules.md` are updated and accurate. Also read, and found still correct, every other place that states a rule about this shape: `docs/optimizer.md` (the multi-value-`IN` prefix passage and the `moduleSeekFilters` passage), `docs/module-authoring.md` § module-listed seeks, `docs/memory-table.md`, `docs/design-isolation-layer.md` (a `prefixRangeSeek` takes the full overlay scan plus the window match, which is what the store test exercises), `docs/progressive-optimizer.md`, `docs/optimizer-joins.md`, `docs/optimizer-costing.md`, `packages/quereus-store/README.md`.
- **Hygiene.** `isEqualityOp` is the only operator-class equality predicate in the tree — the neighbouring `=`/`IN` tests are value-shape gated and answer different questions (`equalitySeekKeyCount` counts keys, `isSingleColumnSeekEquality` requires a non-empty list), so there is no new duplication. `rangeServesKeyColumn` still has three callers after losing its use inside `resolveEqualityPrefix`. No new size debt; both touched large files are already claimed by `debt-oversized-source-files` and `debt-access-path-seek-selection-is-one-giant-function`.

### Fixed in this pass

- **`stampSeekProvenance`'s comment named the wrong wrapper.** It attributed the collation residual to `finishSeek`, a local alias inside one arm, twice. The wrapper is now `withCoverResidual`, produced by three arms (equality, prefix-range, legacy PK); both references renamed to it.
- **The prefix-range arm hid an argument behind a nine-line call.** `withCoverResidual(tableRef, makeIndexSeek(…), cover)` put `cover` after the closing paren of the multi-line `makeIndexSeek`. Hoisted the leaf to a local, so the arm reads like the legacy PK arm, which already did.
- **The spec file's describe comment covered only the older ticket** (the implementer's first known gap). Added the sentence naming the new describe's subject.
- **The store test claimed more than it could pin.** Its comment said it exercised the wrapper's re-check of staged rows under the key collation, but with the engine's BINARY residual trimming the staged case-variants, a BINARY overlay match would have produced the same three rows — the assertion did not discriminate. Added the collation-matched twin (`k = 'ALICE' and g > 1`), which seeks with no residual, so the wrapper's own match is the sole enforcer of the prefix on the staged half: it now returns all five group rows across the merge and would fail if that match were BINARY. The plan assertion and row read are factored into one local helper used by both, rather than duplicated.

### Filed

Nothing. No finding reached the filing bar — the four above are minor and fixed here, and nothing else survived verification.

### Tripwires

None recorded. The one conditional concern weighed is the contract tightening itself: a third-party module that offers a prefix-range plan over a non-BINARY prefix column and compares that prefix under BINARY now loses rows with no error, where before the arm declined every such plan. `FilterInfo` carries no collation, so the engine cannot distinguish a BINARY prefix equality from a matched non-BINARY one and cannot detect a violation. That makes it a module obligation rather than a conditional defect, and it is now stated in both places a module author reads — the prefix-range bullet of `docs/module-authoring.md` and the `honorsCollatedRangeBounds` doc comment — so there is nothing left to park at a code site.

### Considered and declined

- **Moving `FlaglessBoundsMemoryModule` beside `_collation-blind-memory-module.ts`** (the implementer's second known gap). One test reads it; the shared file has three importers, so sharing would mean either a rename touching three specs or a second single-user file in `test/vtab/`. Left in the spec, where its doc comment sits beside its only consumer.
- **The remaining arm / `orderingClaimSurvivesCollation` disagreement** (the implementer's third known gap). Verified it is the per-column `handledByCol` versus per-filter `handledFilters` difference already owned by backlog `bug-seek-argument-taken-from-constraint-module-did-not-handle`, whose `files:` names `findLower`/`findUpper` and `handledByCol` and whose body states that root cause. Nothing appended: it needs no further instance.

## Validation

- `yarn lint` (every workspace): clean.
- `yarn test` (every workspace): no failures before the review's edits; after them, `@quereus/quereus` 11354 passing and `@quereus/store` 2031 passing, plus `@quereus/store` `typecheck` clean. The new store assertion and the three engine cases all pass.
- `yarn test:store` (the LevelDB-backed logic leg, after rebuilding `@quereus/store`'s `dist`): 2660 passing, one pre-existing failure below.

### Pre-existing failure, not re-reported

`packages/quereus/test/fuzz.spec.ts > Grammar-Based SQL Fuzzing > SELECT results are deterministic` failed on the store leg (`QUEREUS_FUZZ_SEED=3950292645`) and on one memory-leg run at a different random seed. It is `tickets/.pre-existing-known.md`'s `bug-join-reordering-permutes-select-star-columns`, state `in-flight`, so it is not re-reported and no `.pre-existing-error.md` was written. Confirmed against that entry's protocol by instrumenting the throw site (restored afterwards): row 0 of the two runs holds identical values and differs only in key order — `c_int0,c_text1,c_blob2,c_blob0,c_any1` versus `c_blob0,c_any1,c_int0,c_text1,c_blob2` — on `select distinct * from t3 inner join t1 on 0.5 where t3.c_int0 limit 47`, a `select *` over an inner join, which is that entry's "IS this" signature. It reproduces identically on the memory leg at the same seed, so it is not store-specific, and the failing query carries no equality or range constraint for the collation cover to classify. A re-run at another seed gave 11354 passing, 0 failing.

## Downstream, not in this repo

lamina's `makeCompoundPlan` (`packages/lamina-quereus/src/planner.ts`) withholds its range tail whenever a consumed prefix equality sits on a collation-folded member, and its `NOTE:` names this ticket as the condition for dropping that gate. If it reads `EqualityPrefix.collationsExact`, that field is gone and the read must go with the gate.
