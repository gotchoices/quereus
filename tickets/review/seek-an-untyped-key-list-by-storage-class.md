description: A query that keeps only the rows whose id appears in a list built at run time now looks those ids up through the index even when the list's type is unknown in advance, instead of reading the whole table. Callers no longer have to write a cast by hand.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/types/builtin-types.ts                       # new `declaredValueClass` ~l.488-526, after `sharesSeekKeySpace`
  - packages/quereus/src/types/index.ts                               # re-export
  - packages/quereus/src/util/comparison.ts                           # `StorageClass` + `getStorageClass` are now exported (no behaviour change)
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts     # `SeekColumns.seekKeyClass`, the untyped arm of the key-space gate ~l.334-400, `planPushdown`
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts       # `KeySetPushdown.seekKeyClass`
  - packages/quereus/src/runtime/emit/key-set-semi-join.ts             # `run()` ~l.230-266 — the `seekable` list and the all-dropped early return
  - packages/quereus/test/optimizer/key-set-seek.spec.ts               # new `untyped seek keys` describe; `drain` helper hoisted
  - packages/quereus/test/logic/08.4-key-set-semi-join.sqllogic        # new `Untyped (ANY) keys` section
  - docs/types.md, docs/optimizer-rules.md, docs/optimizer.md
----
**Decided Nathan Allan, 2026-12-13:** option A — the engine converts each untyped key the way `=` compares values, so an uncast list looks up directly and callers write no casts; the access path must return exactly what `=` returns, each key converting by the same rules `=` applies, and a key no target value can equal is dropped, never truncated or forced into the column type. Implemented; nothing about the decision remains open.

# What shipped

`rule-key-set-seek`'s key-space gate gained a second admission arm. A pair that does not share one seek key space is now still admitted when one side is declared `ANY` and the other is a type the new `declaredValueClass` predicate vouches for. Nothing about the keys is converted: they pass through raw, exactly as every already-admitted pair's keys do. The runtime additionally confines the keys it issues to the target column's own storage class and skips opening the target when none survive.

Observable change, measured before and after:

```
select pk from big where v in (select value from json_each('[10,20]'))
  before: HashJoin (semi) over a full index walk of `big`
  after:  KeySetSemiJoin — two seek windows
select pk from big where v in (select cast(value as integer) from json_each('[10,20]'))
  before and after: KeySetSemiJoin
```

Both spellings keep their own answers, which differ and are each separately correct: an uncast `'150'` is a text value and matches nothing in an INTEGER column, while `cast(value as integer)` makes it the integer 150. What changed is that the plan no longer depends on which spelling the caller used.

# The ticket's central premise was wrong, and the comments say so now

The implement ticket argued that the per-key drop is **required** for correctness: that a declared column's in-memory BTree is ordered by that column's own `compare`, that `INTEGER_TYPE.compare('abc', 1) === 0`, and that `seekKeysInWalkOrder`'s adjacent-equality dedup would therefore drop a legitimate neighbouring key out of a mixed-class list.

The first measurement is right and the conclusion does not follow. No BTree on this path is keyed by `type.compare` directly. `createTypedComparator` (`util/comparison.ts` ~l.872) wraps it and **ranks a storage-class mismatch by class**, consulting the type's own `compare` only within one class — and it is what `createPrimaryKeyFunctions`, `MemoryIndex`'s single- and composite-column key functions, and `resolveScanComparators`' bound/prefix comparators all build from. Measured:

```
INTEGER_TYPE.compare('abc', 1)                  === 0     (the ticket's number)
createTypedComparator(INTEGER_TYPE)('abc', 1)   === 1     (what the BTree actually uses)
createTypedComparator(INTEGER_TYPE)('abc', 2)   === 1
```

So a foreign-class key sorts clear of every same-class key and cannot displace one in the dedup. Confirmed empirically by disabling the filter and re-running: `v in (select value from json_each('[1,"abc",2]'))` returns the rows for 1 and 2 with the filter and without it, on an ASC index and on a `create index … (v desc)` index.

**The drop is therefore answer-preserving housekeeping, not a repair.** It was kept, because the decision stipulates it and because it earns its place three ways: it keeps provably empty seek windows out of the request, it keeps the key count the module's cost line is evaluated at equal to the number of keys the seek actually issues, and it skips opening the target when nothing can match. Every comment and doc paragraph that would otherwise have asserted the false hazard was written to say what is actually true instead — see the `declaredValueClass` docstring, the gate's block comment, and `docs/types.md`. **A reviewer should check that framing specifically**; it is the one place where the shipped code deliberately departs from the ticket's reasoning.

# Why the admission is sound (what was verified, not assumed)

- **`=` applies no conversion to a typed/`ANY` pair.** `crossTypeCoercion(INTEGER, ANY)` returns `null`: `ANY` is not object-physical, has no `normalizeComparand`, and declares neither `isNumeric` nor `isTextual`. The comparison falls to `compareSqlValuesFast`, which ranks by storage class — which is what the probe's key serializer tags by (`n:` / `s:` / `x:` / `o:`) and what a raw-value seek does. Measured: `select (150 = '150')` is `true` (both sides *declared*, so plan-build inserts the cast), while `id = (select value from json_each('["150"]'))` returns no rows.
- **Every pair reaching this gate is one `=` does not convert.** `extractEquiPairs` admits a pair only when both sides are bare `ColumnReferenceNode`s, and both decorrelation paths reconcile their operands through `crossTypeCoercion` first — so a synthetic cast demotes the conjunct to the runtime set probe before the rule ever sees it. Confirmed for `TIMESTAMP` (which does carry `normalizeComparand`): the `IN` never decorrelates, at 2 rows or 400.
- **A `T`-declared column holds only `T`-class values.** Measured on every vouched type, through `returning typeof(col)`: `integer <- '150'` stores `150`, `integer <- true` stores `1`, `real <- '1.5'` stores `1.5`, `numeric <- 'abc'` fails, `text <- 42` stores `'42'`, `text <- true` stores `'true'`, `blob <- 42` stores the two bytes of `'42'`.

# Tests added

- `test/optimizer/key-set-seek.spec.ts` § `untyped seek keys`, two cases:
  - *pushes an uncast key list against an INTEGER target, confined to its value class* — pins the new admission arm: exactly one `KeySetSemiJoin`, no surviving hash semi join, `pushdown.seekKeyClass === StorageClass.NUMERIC`, and the rows the hash semi join used to give.
  - *declines a target type the engine does not vouch for (BOOLEAN)* — pins the only decline arm the new admission has of its own (`declaredClass === undefined`); verified by log that a BOOLEAN target reaches and fails exactly this gate, not an earlier one. Also asserts the surviving hash semi join still answers.
- `test/logic/08.4-key-set-semi-join.sqllogic` § `Untyped (ANY) keys`, four queries, so the row-level contract holds on **both** backends: an uncast numeric list returns its rows; a mixed-class list `'[1,"abc",2]'` returns both numeric matches; `'["abc","1"]'` returns nothing; `'[true]'` matches the stored `1`.
- Nothing was added for the decline arms that cannot be constructed as an equi-pair (an untyped pair against a semantic-ordering or normalizing type), and nothing predicate-level for `declaredValueClass` next to `test/type-system.spec.ts` § `sharesSeekKeySpace` — it is a name-to-class switch with no branching the rule-level test does not already exercise. A reviewer who disagrees about the second one has a cheap fix available; say so rather than assuming it was overlooked.

# What a reviewer should poke at

- **The corrected rationale** (above). If `createTypedComparator`'s class guard is ever narrowed, the drop stops being optional and the comments stop being true — that coupling is stated at the predicate but is not enforced by anything.
- **`withinBreakEven` and `seekBeatsStoppingWalk` now read `seekable.length`, not `probe.size`, on every path**, including well-typed pairs. For a well-typed pair the two are equal by construction (the key source's declared type confines its values to the same class — verified above), so no existing plan moves; both suites are green. But it is a change on the common path, not only the new arm.
- **Object-class keys.** `json_each('[[1,2],10]')` yields a JS array. Against an INTEGER target it is dropped (logged: `2 distinct keys (1 seekable)`) and the row for 10 comes back; against an `any` target no filter applies and the same row comes back. Both answers verified; neither is covered by a test.
- **The symmetric arm** — an `ANY` *target* column against a typed key list — is newly admitted with no filter (`declaredValueClass(ANY)` is `'every'`). Sound because `ANY_TYPE.compare` is `compareSqlValuesFast`, total across classes. Verified by hand (`a in (select v from big)` over an indexed `any` column returns the right row); covered by no new test, on the grounds that `ANY`-vs-`ANY` was already admitted by the name-equality arm.
- **NaN, bigint past 2^53, collation.** Unchanged by this work and argued by inspection only; the existing NaN `NOTE:` on `resolveSeekColumns` was kept verbatim. Note that its clause "its comparator ranking NaN equal to everything can only over-fetch" is stale for the same reason the ticket's premise was — `createTypedComparator` puts NaN in the NUMERIC class and `compareNumericTotal` ranks it lowest rather than equal. The conclusion (no under-fetch) still holds, so it was left alone rather than edited inside this ticket's diff.

# Known gaps and parked items

- **`docs/types.md` is now at 11999 of its 12000-word cap**, one word from failing `yarn docs:check`. That is why its § "The numeric seek key space" carries a one-line pointer bullet rather than the full argument — the full argument lives in the `declaredValueClass` docstring, the gate comment, and `docs/optimizer-rules.md`. The next prose addition to `types.md` fails the gate and forces a split; the check script already prints that notice on every run, so nothing was added to the doc to restate it.
- **`index-nested-loop` still declines an untyped outer key**, so `join json_each(?) je on t.id = je.value` still walks. Out of scope by the ticket's own § "What is NOT in scope"; already filed as `feat-index-nested-loop-declines-untyped-outer-keys` in `backlog/` (verified present). `docs/optimizer-joins.md` l.166 describes that gate and was deliberately left untouched.

# Validation run

- `yarn workspace @quereus/quereus run lint` (eslint + the `tsconfig.test.json` type pass) — clean.
- `yarn workspace @quereus/quereus run test` — **11450 passing, 23 pending, 0 failing** (4m).
- `yarn test:scripts` (13 passing) and `yarn workspaces foreach -A --exclude quereus-workspace --exclude @quereus/quereus run test` — clean (8m33s). Split from the root `yarn test` only because the combined run exceeds the agent idle budget; together they are what the root script runs.
- `yarn test:store` — **11443 passing, 30 pending, 0 failing** (6m). This is the leg that matters for the sqllogic additions.
- `yarn docs:check` — `Docs OK`.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.
