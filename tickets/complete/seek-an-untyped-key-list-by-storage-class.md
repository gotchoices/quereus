description: A query that keeps only the rows whose id appears in a list built at run time now looks those ids up through the index even when the list's type is unknown in advance, instead of reading the whole table. Callers no longer have to write a cast by hand.
architecture: docs/optimizer-rules.md
files: packages/quereus/src/types/builtin-types.ts, packages/quereus/src/types/index.ts, packages/quereus/src/util/comparison.ts, packages/quereus/src/planner/rules/access/rule-key-set-seek.ts, packages/quereus/src/planner/nodes/key-set-semi-join-node.ts, packages/quereus/src/runtime/emit/key-set-semi-join.ts, packages/quereus/test/optimizer/key-set-seek.spec.ts, packages/quereus/test/logic/08.4-key-set-semi-join.sqllogic, docs/types.md, docs/optimizer-rules.md, docs/optimizer.md
----

# Seek an untyped key list by storage class

**Decided Nathan Allan, 2026-12-13:** option A — the engine converts each untyped key the way `=` compares values, so an uncast list looks up directly and callers write no casts; the access path must return exactly what `=` returns, and a key no target value can equal is dropped, never truncated or forced into the column type. Applied in `ticket(implement): seek-an-untyped-key-list-by-storage-class`; nothing about the decision remains open.

## What shipped

`rule-key-set-seek`'s key-space gate gained a second admission arm. A pair that does not share one seek key space (`sharesSeekKeySpace`) is still admitted when one side is declared `ANY` and the **target** column's type is one the new `declaredValueClass` predicate vouches for. Keys are never converted: they pass through raw, as every already-admitted pair's keys do. The runtime additionally confines the keys it issues to the target column's own storage class and skips opening the target when none survive.

```
select pk from big where v in (select value from json_each('[10,20]'))
  before: HashJoin (semi) over a full index walk of `big`
  after:  KeySetSemiJoin — two seek windows
```

Both spellings of the query (uncast, and `cast(value as integer)`) keep their own answers, which differ and are each separately correct. What changed is that the plan no longer depends on which spelling the caller used.

## Review findings

Reviewed the implement diff first, then the handoff. Checked: the admission arm's soundness against every logical type that can be the other half of an `ANY` pair (by enumeration of `crossTypeCoercion`'s arms, then by measurement); the runtime's per-key drop against the probe serializer's own class tagging; the early return when no key is seekable (cleanup, the row-bound/LIMIT path, the target-never-opened contract); `KeySetPushdown` propagation through `withChildren` and `rule-key-set-seek-row-bound`; cross-package use of the changed exports (none); the new tests; every doc paragraph the change touches.

**The admission arm is sound, and for a reason the shipped comments got wrong.** The handoff argued that `=` applies no conversion to a typed/`ANY` pair because `crossTypeCoercion` returns null for one. Measured, that is false: `isComparandSource` deliberately counts `ANY`, so `crossTypeCoercion(TIMESTAMP, ANY)` converts the `ANY` side by `TIMESTAMP`'s `normalizeComparand`, and a JSON side converts it to JSON. What actually keeps those pairs out is the synthetic cast that coercion mints — it fails `extractEquiPairs`' bare-column test, so the conjunct demotes to the runtime set probe and never becomes a semi join the rule can see (measured: `ts_col in (select any_col …)` forms no join at all; the JSON pairings likewise). Both decorrelation arms call `coerceComparisonSet` before building their `=`, so the demotion is structural. The gate's own block comment stated this correctly; the predicate docstring and `docs/types.md` stated the false reason instead. **Fixed** in all three.

**The gate consults only the TARGET type; the docs claimed both.** `declaredClass` is computed from `targetType` alone, so a key column of a type the engine does **not** vouch for is admitted whenever the target is `ANY` — measured: `any_col in (select bool_col …)` plans as a `KeySetSemiJoin`, and returns exactly the rows the same query returns with the index dropped. That is correct (the structure the seek walks is the `ANY` column's, ordered by `ANY`'s comparator, which is total across storage classes and needs no confinement — the key side's `compare` never enters), but it contradicted the `declaredValueClass` docstring's "so they stay out", `docs/optimizer-rules.md`'s "the other a type `declaredValueClass` vouches for", and `docs/optimizer.md`'s one-directional wording. **Fixed** — all four now say the target is the vouched position, and that `ANY` is vouched for as a target with nothing to confine. The gate itself was left as written: tightening it to vouch for the key type too would decline a sound optimization.

**A stale clause in the pre-existing NaN `NOTE:`, inside the block the diff rewrote.** It read "its comparator ranking NaN equal to everything can only over-fetch". Measured: `INTEGER_TYPE.compare(NaN, 1)` is `-1`, not `0` — `compareNumericTotal` ranks NaN lowest rather than equal. The conclusion (no under-fetch) still holds. The handoff chose to leave it; since the surrounding comment was being corrected anyway, it was **fixed** here, and one sentence added recording that the new confinement does not drop NaN keys (`getStorageClass(NaN)` is `NUMERIC`, so a NaN key survives against every numeric target) — the interaction a reader of that `NOTE:` would otherwise have to re-derive.

**Minor, fixed inline.** The runtime built `[...seekByProbe.values()]` twice in the two arms of a ternary; replaced with one pass that filters as it fills. `KeySetPushdown.seekKeyClass` was optional (`?`) while the planner-side `SeekColumns.seekKeyClass` was required-with-`undefined`; made both required, so a future construction site cannot silently omit it (every test literal spreads from a real pushdown, so nothing else moved).

**Tripwire recorded, not filed.** The per-key drop reads as an optimization rather than a repair only because `createTypedComparator` ranks a storage-class mismatch by class before consulting the type's own `compare`. Nothing enforces that coupling. A one-line `NOTE:` now sits at that guard in `util/comparison.ts` pointing back at `declaredValueClass`, so the narrowing that would make the comments stale meets the warning at the site where it would happen.

**Tests.** The implementer's two unit tests and four sqllogic queries were kept — each pins a contract (the admission arm with its confinement, the one decline arm the new admission owns, and the row-level answers on both backends including the mixed-class list that would catch a wrong filter). One was **added**: the mirror arm (a typed key list against an `ANY` target) is newly admitted, is the surprising half of the gate, and nothing verified it. It went into `key-set-seek.spec.ts` rather than the sqllogic file because only there can it assert that the rewrite actually fired — a row-level check alone would pass vacuously if the arm stopped being admitted. No test was added for `declaredValueClass` itself: it is a name-to-class switch with no branching the rule-level tests do not already exercise.

**Checked and not changed.** `withinBreakEven` and `seekBeatsStoppingWalk` now read `seekable.length` on every path, including well-typed pairs — the handoff flagged this as a common-path change. It is answer-neutral regardless of whether the "no-op by construction" argument holds, because answer preservation rests on the target column's declared class, not the key source's; the worst case is a plan that seeks where it previously scanned, which is the rewrite's own purpose. Attempts to construct a well-typed pair carrying an out-of-class key found none: every mixed-class key source tried (`select 1 union all select 'abc'`, `values (1), ('abc')`, mixed casts) resolves its attribute type to `ANY` and therefore takes the new arm, not the well-typed one. The extra array the scan path now allocates is N references beside a Set of N strings and a Map of N entries — immaterial, no `NOTE:` added. Object-class keys, the `ANY`-vs-`ANY` arm, bigint past 2^53 and collation were checked by reading and running, and nothing moved.

**Known gap, carried forward, no ticket.** `docs/types.md` is 11998 words against a hard 12000-word cap with no grace band, so the next prose addition to it fails `yarn docs:check` and forces a split mid-task. Four other docs sit in the same notice band and `docs/invariants.md` is at exactly 12000. The condition is announced by the check script on every run and the class already has a precedent ticket (`backlog/debt-docs-split-runtime`), so this was recorded rather than filed. It is why the types.md bullet is a pointer rather than the full argument, and why the correction above was written one word shorter than the text it replaced.

**Out of scope, already filed.** `index-nested-loop` still declines an untyped outer key, so `join json_each(?) je on t.id = je.value` still walks — `backlog/feat-index-nested-loop-declines-untyped-outer-keys` (verified present), and `docs/optimizer-joins.md` l.166 describing that gate was deliberately left untouched.

## Validation

- `yarn workspace @quereus/quereus run lint` (eslint + the `tsconfig.test.json` type pass) — clean, re-run after the final comment edits.
- `yarn workspace @quereus/quereus run build` — clean.
- `yarn workspace @quereus/quereus run test` — **11451 passing, 23 pending, 0 failing** (5m); one more than the handoff's count, the added mirror-arm test.
- `yarn workspace @quereus/quereus run test:store` — **11444 passing, 30 pending, 0 failing** (7m).
- `yarn docs:check` — `Docs OK`.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.
