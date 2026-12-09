---
description: When a query pins the leading columns of an index with equality tests and puts a range on the next column, the planner refuses to use the index if any pinned column is stored under a case-insensitive or trailing-space-insensitive collation, even though the index would answer correctly, so such queries fall back to reading the whole table.
files:
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts   # prefix-range arm of selectPhysicalNodeFromPlan: classifyCollationCover(coverConstraints, false, …) judges the prefix equalities with isEquality=false; classifyConstraintCover
  - docs/optimizer-rules.md                                                 # collation-cover / honorsCollatedRangeBounds prose, if it describes the prefix-range arm
tradeoffs: The answers are already correct (the arm declines to a sequential scan plus residual), only one module (lamina) is known to hit it, and a module can avoid the shape by not offering a prefix-range plan behind a collated prefix member — which lamina now does — so a maintainer may defer it until a second module or a measured workload wants it.
---

# Judge a prefix-range seek's prefix equalities as equalities

Filed from the lamina board (`feat-collated-pk-planner-equality-seek`).

## What happens

The prefix-range arm of `selectPhysicalNodeFromPlan` (an equality on each leading seek column, then a lower and/or upper bound on the next) runs one collation-cover check over the prefix equalities **and** the trailing bounds, with `isEquality = false` for all of them:

```ts
const cover = classifyCollationCover(coverConstraints, false, indexColumnCollationLookup(...), honorsCollatedRangeBounds);
```

So each prefix equality is classified by the range rule in `classifyConstraintCover`: MATCH only when the predicate and index collations are both BINARY, or equal and the module advertises `honorsCollatedRangeBounds`. A module that does not advertise it gets `MISMATCH_UNSAFE` for every prefix equality on a NOCASE or RTRIM index member, whatever the predicate's collation, and the arm declines to a sequential scan plus residual.

Measured from lamina (`@quereus/quereus` 5.4.0), with lamina's planner offering the prefix-range plan: over `create table t (k text collate nocase, g integer, primary key (k, g))`, `select k, g from t where k = 'ALICE' and g > 1` planned `Filter: WHERE k = 'ALICE' and g > 1 | SeqScan: SEQ SCAN t`. The same query without the range (`where k = 'ALICE'`) seeks the index, because the equality arm classifies with `isEquality = true` (MATCH).

## Why the decline is unnecessary

The prefix columns of a prefix-range seek are pinned to one value each, and the walked window is the contiguous key range "prefix = v, trailing member within the bounds". For each prefix equality the equality lattice already says what holds:

- MATCH (predicate collation equals the index's): the prefix is exact.
- COARSER_SAFE (BINARY predicate over a non-BINARY index member): every row whose value is BINARY-equal to v has the same folded key, so it lies inside the window; the window is a contiguous superset and an equality residual removes the extra rows. This is the same argument the equality arm uses.
- MISMATCH_UNSAFE (e.g. NOCASE predicate over an RTRIM member): decline, as today.

The trailing bounds keep the range rule: a range under a different collation walks a different window, not a superset.

`orderingClaimSurvivesCollation` in the same file already treats `=` / `IN` constraints as equalities (`isEquality = c.op === '=' || c.op === 'IN'`), so the prefix-range arm is the one place that does not.

## Expected behavior

In the prefix-range arm, classify each prefix equality with `isEquality = true` and each trailing bound with `isEquality = false`, then combine: any MISMATCH_UNSAFE declines; otherwise keep the seek and re-apply the COARSER_SAFE prefix equalities as a residual. Use cases, over `(k text collate nocase, g integer, primary key (k, g))` holding `('alice', 1), ('alice', 2)`:

- `where k = 'ALICE' and g > 1` seeks the index with no residual and returns `('alice', 2)`.
- `where k = 'ALICE' collate binary and g > 1` seeks the index, re-applies `k = 'ALICE' collate binary` above it, and returns no rows.
- `where k = 'alice ' collate rtrim and g > 1` declines to a scan (NOCASE index, RTRIM predicate).

## Downstream

Lamina's `makeCompoundPlan` (`packages/lamina-quereus/src/planner.ts`) withholds its range tail whenever a consumed prefix equality sits on a collation-folded member, because this arm would decline it; its `NOTE:` names this ticket as the condition for dropping that gate.
