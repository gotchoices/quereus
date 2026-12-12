description: The planner now uses a composite index for queries that pin the leading columns with equality tests and put a range on the next column, even when a pinned column is stored case-insensitively or ignoring trailing spaces. Before this it read the whole table instead, and with some storage modules returned rows in the wrong order.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts   # isEqualityOp; withCoverResidual; ConsumedConstraint.rule; prefix-range cover + seek; classifyCollationCover; moduleSeekCover
  - packages/quereus/src/vtab/best-access-plan.ts                           # EqualityPrefix, resolveEqualityPrefix, rangeServesKeyColumn doc, honorsCollatedRangeBounds doc
  - packages/quereus/src/vtab/memory/module.ts                              # prefix-range gate, findEqualityMatches
  - packages/quereus-store/src/common/store-module-access-plan.ts           # pkPrefixPlan, tryIndexAccessPlan
  - docs/module-authoring.md                                                # the prefix-range bullet and the resolveEqualityPrefix paragraph
  - docs/optimizer-rules.md                                                 # the ruleSelectAccessPath entry
  - packages/quereus/test/optimizer/range-seek-collation-bounds.spec.ts     # new describe, FlaglessBoundsMemoryModule
  - packages/quereus/test/vtab/memory-access-plan-collation.spec.ts         # expectation changed
  - packages/quereus-store/test/access-plan-predicate-collation.spec.ts     # expectation changed
  - packages/quereus-store/test/isolated-store.spec.ts                      # new case in "collated PK range under an open transaction"
----

# Judge a prefix-range seek's prefix equalities as equalities

A **prefix-range seek** is an index seek with an equality on each leading key column (the prefix) and a lower and/or upper bound on the next key column, for example `where k = 'ALICE' and g > 1` over an index on `(k, g)`.

## What changed

`classifyCollationCover` in `rule-select-access-path.ts` no longer takes an `isEquality` flag for the whole call. It derives the rule per constraint from that constraint's operator: `=`, `IN` and `TUPLE_IN` take the equality rule (equal collations `MATCH`; a BINARY predicate over a non-BINARY key column `COARSER_SAFE`, meaning seek plus residual); every other operator takes the range rule (`MATCH` only on equal collations that are BINARY or backed by the module's `honorsCollatedRangeBounds`, anything else `MISMATCH_UNSAFE`). The new `isEqualityOp(op)` is the single definition, shared with `orderingClaimSurvivesCollation`.

The consequence the ticket was filed for: the prefix-range arm used to pass its prefix equalities *and* its trailing bounds through the range rule in one call, so a prefix equality on a NOCASE or RTRIM key column declined the whole seek to a sequential scan. It now judges each part as what it is, and wraps the seek in the cover's residual through the new `withCoverResidual` helper — which also replaced the equality arm's local `finishSeek` body and the legacy primary-key arm's inline ternary.

`ConsumedConstraint.rule?: 'range'` forces the range rule onto an equality. Only `moduleSeekCover` sets it, preserving the accepted tradeoff recorded in its `NOTE:` — a module-listed equality is compared inside an index the engine may not be able to describe, so it stays on the stricter rule.

With the arm now accepting a BINARY prefix equality over a coarser key column, both bundled modules stopped withholding the plan for that shape: the `collationsExact` gates are gone from `MemoryTableModule.evaluateIndexAccess` and from the store's `pkPrefixPlan` and `tryIndexAccessPlan`, and `EqualityPrefix.collationsExact` — which then had no reader — is deleted from the public surface of `@quereus/quereus`.

## Why the seek is correct

An index keyed `(k collate nocase, g)` orders entries by `k` under NOCASE, then by `g`. A prefix equality on `k` selects one contiguous group, ordered by `g` inside it. A bound on `g` then selects a contiguous slice of that group.

- Predicate collation equal to the key column's: the group is exactly the predicate's rows.
- BINARY predicate over a non-BINARY key column: byte-equal implies equal under every collation, so the group is a superset, and the residual above the seek removes the rest. The qualifying rows are **not** adjacent inside the group, so the module's walk must compare the prefix under the key column's collation for its whole length — a walk that compared under BINARY would stop early and lose rows.
- Anything else, for example an RTRIM predicate over a NOCASE column: the predicate accepts values that sit in a different group. Declines.

A `Filter` does not reorder rows, so a module's claim to deliver `order by g` over such a seek still holds — which is what `orderingClaimSurvivesCollation` already assumed. The stale `NOTE:` on that function predicting a wrong-order result for this shape is deleted; the shape no longer exists.

## Contract change for third-party modules

This tightens the module contract, and a reviewer should weigh it. Before this change a module that did not set `honorsCollatedRangeBounds` could compare a prefix-range's prefix under BINARY and stay correct, because the arm declined every such plan. After it, a module that does not set the flag, offers a prefix-range plan over a non-BINARY prefix column, and compares that prefix under BINARY inside the walk loses rows with no error. Accepted because the same module already owes a collation-correct comparison for an equality seek on the same column, and because the one known third-party module (lamina) withholds the plan today and asked for this change. The obligation is now stated in `docs/module-authoring.md` (the prefix-range bullet) and in the `honorsCollatedRangeBounds` doc comment.

`FilterInfo` carries no collation, so a module cannot tell a BINARY prefix equality from a matched non-BINARY one with the same literal — it is the same request either way. The evidence that the two bundled modules and the isolation wrapper already satisfy the obligation is in the implement ticket's analysis; the wrapped-store test below is the executable part of it.

## Use cases to validate

Over `create table pe (k text collate nocase, g integer, primary key (k, g))` holding `('alice',1), ('ALICE',2), ('alice',3), ('ALICE',4), ('Alice',5), ('bob',2), ('ALICE ',6)`:

- `where k = 'ALICE' collate binary and g > 1` — a `prefixRangeSeek` with exactly one `Filter` directly above it; rows `('ALICE',2), ('ALICE',4)`. Previously: `Filter (g > 1)` over `Filter (k = 'ALICE' collate binary)` over an `eqSeek` on `k` alone, so the bound on `g` was applied to every row of the group instead of narrowing the walk.
- `where k = 'ALICE' and g > 1 order by g desc` on a module that does **not** set `honorsCollatedRangeBounds` — a `prefixRangeSeek`, no `Filter`, no `Sort`, no `SeqScan`; rows `('Alice',5), ('ALICE',4), ('alice',3), ('ALICE',2)`. Previously: `Filter` over `SeqScan` with no `Sort`, returning ascending `g` — the wrong-order defect.
- `where k = 'ALICE' collate rtrim and g > 1` on a module blind to predicate collations — must still decline: no `IndexSeek`, one `SeqScan`; rows `('ALICE',2), ('ALICE',4), ('ALICE ',6)`. A seek would return the NOCASE group and lose `('ALICE ',6)`.
- The same table behind the store plus the isolation wrapper, with half the rows staged in an open transaction — `plan=7;prefixLen=1` and the merged rows in walk order.
- Unchanged and worth re-checking: a module-listed seek with a NOCASE equality on a NOCASE key column still declines (the `rule: 'range'` path); a multi-value `IN` prefix still takes the prefix multi-seek with the bound residual; a literal NULL prefix value still short-circuits to an empty result; a trailing bound whose collation differs from its key column still declines whatever the prefix is.

## Tests

| Test | What it verifies |
|---|---|
| `range-seek-collation-bounds.spec.ts` — "seeks with a residual for a BINARY prefix equality over the NOCASE key column" | The coarser-safe prefix equality keeps the seek: a `prefixRangeSeek` with exactly one `Filter` whose child is that seek |
| same file — "seeks a matched prefix for a module that does not honour collated range bounds" | The lost seek and the wrong-order result together: a matched NOCASE prefix seeks without the flag, and `order by g desc` is served by the walk with no `Sort` |
| same file — "declines to a scan for an RTRIM prefix equality over the NOCASE key column" | The relaxation does not over-reach: an incomparable prefix collation still declines, on a module that offers the plan anyway |
| `isolated-store.spec.ts` — "seeks a BINARY prefix equality with a trailing bound across the merge" | The store's byte window, the wrapper's re-check of staged rows under the key collation, and the merge of the two streams, for the new shape in one composition |

Changed expectations, because the gates they pinned are gone: `memory-access-plan-collation.spec.ts` and `access-plan-predicate-collation.spec.ts` each now expect both filters handled for a BINARY prefix equality preceding a range.

No tests were added for `isEqualityOp`, `withCoverResidual`, the removed parameter or the removed field — the type checker covers those.

## Known gaps for the reviewer

- **The three engine cases live in `range-seek-collation-bounds.spec.ts`**, whose header prose is about the older `memory-range-seek-collation-bounds` work. The new describe is self-documenting, but the file's opening comment does not mention it.
- **`FlaglessBoundsMemoryModule` is a spec-local subclass** stripping one field from every plan. It is the only way to exercise a flagless module over the memory runtime; if a reviewer would rather have it beside `_collation-blind-memory-module.ts` as a shared double, that is a reasonable move.
- **The arm and `orderingClaimSurvivesCollation` still do not agree for every shape.** They now share `isEqualityOp`, so the prefix can no longer produce the disagreement, but the arm picks the first bound on any column the module claimed a filter on while the ordering check reads each bound's own claimed flag. That difference belongs to the backlog ticket `bug-seek-argument-taken-from-constraint-module-did-not-handle` and was deliberately left alone and uncommented here.
- **The store's remaining `prefixRange` gates were read, not re-derived.** `indexPrefixSeekIsCollationExact`, `indexRangeAtPositionIsOrderSafe` and `pkOrderPreservingPrefix` are about key bytes and do not read the predicate's collation, so removing the predicate-collation gate beside them should be independent of them. `yarn test:store` is the check that this holds end to end.
- **Downstream, not in this repo:** lamina's `makeCompoundPlan` (`packages/lamina-quereus/src/planner.ts`) withholds its range tail whenever a consumed prefix equality sits on a collation-folded member, and its `NOTE:` names this ticket as the condition for dropping that gate. If it reads `EqualityPrefix.collationsExact`, that field is gone and the read must go with the gate.
