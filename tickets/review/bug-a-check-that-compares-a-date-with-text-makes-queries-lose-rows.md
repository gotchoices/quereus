---
description: When a CHECK compared a timestamp, date or number column with a quoted value, the optimizer took the text itself as the column's limit, so queries returned nothing and deletes removed nothing although rows matched. The optimizer now uses the value the CHECK really compares, or ignores the CHECK where there is no such value.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts   # `comparedValue`, `comparedLiteral`, `columnPairConverts`
  - packages/quereus/src/planner/analysis/null-rejection.ts   # `literalSqlValueOf`
  - packages/quereus/src/planner/analysis/sat-checker.ts   # new parameter `getLogicalType`
  - packages/quereus/src/planner/rules/predicate/rule-filter-contradiction.ts   # passes it
  - packages/quereus/src/planner/mutation/set-op.ts   # passes it (`FlaglessLeg.getLogicalType`)
  - packages/quereus/src/planner/util/fd-utils.ts   # `constantValueOf`
  - packages/quereus/src/planner/nodes/limit-offset.ts   # `constantNumber`
  - packages/quereus/src/schema/lens-prover.ts   # `storedValue`, `typedLiteral`, `evalForward`, `sqlValueEquals`, `withinRange`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/15.1.6-check-literal-conversion.sqllogic   # new
  - packages/quereus/test/logic/55.5-lens-authored-inverse.sqllogic   # sections 29 to 31
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - packages/quereus/test/optimizer/predicate-contradiction.spec.ts
  - docs/optimizer-fd.md   # § Check-derived contributions, "Recorded values"
  - docs/optimizer-rule-families.md   # § Predicate contradiction detection, "Durations and JSON"
  - docs/types-ordering.md
  - docs/lens-prover.md   # the PutGet row of the table
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

```sql
create table events (id integer primary key, ts timestamp, check (ts >= '2020-01-01'));
insert into events values (1, '2024-06-01');
select id from events where ts < '2025-01-01';   -- returned nothing
delete from events where ts < '2025-01-01';      -- removed nothing
```

The optimizer takes limits, value lists and equalities out of CHECKs and assertions and replaces a filter that contradicts them with an empty result. It kept each literal as written, while enforcement and queries convert it to the column's type first. Text sorts above every number, so the filter looked impossible.

# What was built

**The facts** (`check-extraction.ts`). `comparedValue(value, columnType)` returns the value enforcement compares the column with, through `crossTypeCoercion` and `comparandConverter`, or `undefined` when the column is the side that converts or the value becomes NULL. It replaces every `literalValue` call, in the guards of implication-form CHECKs too. `columnPairConverts` stops `check (int_col = text_col)` from recording that the columns hold equal values, also inside a guard (`int_col <> text_col or …`).

| CHECK | Fact |
|---|---|
| `ts >= '2020-01-01'` | the limit as epoch milliseconds |
| `int_col >= '1.5'` | 1.5 |
| `text_col <= 5` | none |
| `n >= ''`, `n in (1, null)` | none |
| `ts < 'junk'` | the text |
| `int_col = text_col` | none |

**Constants under a cast.** `literalSqlValueOf` applies each cast as the runtime does, instead of skipping it. `constantValueOf` uses it for literals; a parameter is still reported without its casts. `constantNumber` (LIMIT and OFFSET) had its own copy of the old loop with a `NOTE:` about this very fault, and now uses the shared function.

**The contradiction test** (`sat-checker.ts`). It knew the type of a column only if the filter mentioned it. For any other column it compared the facts as plain text, so `check (d between 'PT30M' and 'PT100M')` on a `timespan` contradicted itself and `where id + 0 = 1` returned nothing. That happened before this ticket. It had to be fixed here, because a converted JSON limit is a document and no longer text. Callers now pass the column types.

**The lens prover.** It checks a mapping by writing each value of a CHECK's list through the inverse and reading it back. Each value now has the type of the column that holds it, the basis value is what a write would store, and the value read back is converted to the logical column's type. Values are then compared as that column compares them, so `'PT60M'` read back for `'PT1H'` is no longer refused with `lens.putget-violation`.

`BUILTIN_SEMANTICS_EDITION` stays 2, since it is already above the 1 of v6.4.0. The ticket's name is on its history line.

# Beyond the ticket's file list

- `sat-checker.ts`, its two callers and `limit-offset.ts`, for the reasons above.
- Related fault 4 (`proveForwardInjective` compared the inverse's image with the basis list unconverted). The same helpers cover it, so it is fixed and needs no ticket.
- The comparison of durations in the lens prover, for equality and for a range CHECK that narrows the list.

# Tests

| Test | What it verifies |
|---|---|
| `15.1.6` § 1 | a timestamp limit: range, equality and `between` keep the row, a real contradiction is empty, the delete removes the row, `'junk'` stays text |
| `15.1.6` § 2 | a `datetime` limit written with `Z`: the row at exactly that instant |
| `15.1.6` § 3 | a quoted number as a range, in a list and as an equality |
| `15.1.6` § 4 | a text column against a number; `check (int_col = text_col)` with `(5, '05')` |
| `15.1.6` § 5 | comparisons that are unknown: `n >= ''`, `n in (1, null)` |
| `15.1.6` § 6 | JSON and duration limits, also when the filter names another column |
| `15.1.6` § 7 | a delete through a `union all` view keeps the branch whose CHECK admits it |
| `15.1.6` § 8 | the limit stated as an assertion |
| `55.5` § 29, § 30 | a `datetime` list with `Z`, on the logical side and on the basis side: deploys, no advisory |
| `55.5` § 31 | a duration list with an upper limit, read back in another spelling: deploys, no advisory |
| `check-derived-fds` § literal conversion | the recorded facts of the table above, eleven CHECKs that record nothing, one guard |
| `predicate-contradiction` | for a CHECK and for an assertion: a satisfiable filter keeps its scan, a contradiction does not |

On the code before the change, § 1 to 6 and § 8 of `15.1.6` fail. § 7 passes there and fails with only `check-extraction.ts` changed, as do § 6 and `55.5` § 29: they show that the other changes are needed. `55.5` § 31 was not run on the old code. A similar mapping, without the upper limit, was refused with `lens.putget-violation` just before the prover compared values by the column's type.

Existing tests changed: fixtures in `check-derived-fds.spec.ts` and `conditional-fds.spec.ts` declared every column as text and compared some with numbers, which now records nothing. They use matching types or literals. No assertion was loosened.

# Validation

All pass: every spec of `packages/quereus` (in parallel parts, `performance-sentinels.spec.ts` alone); its lint and test type check; `tsc -b tsconfig.build.json`; the suites of store, isolation, sync, sync-client, bundle, LevelDB, IndexedDB, sync-coordinator and plugin-loader; `yarn docs:check`. In store mode, only the logic files matching `15.1`, `40`, `46-`, `53`, `55.` and `93.4` were run, not the whole of `yarn test:store`. The quoomb, shared-ui and VS Code suites were not run.

# Known gaps

- **Some true facts are given up.** `m between 1 and null` no longer records the lower limit. A list on a text column that mixes text and numbers records nothing. The result is a slower plan at most.
- **A value that a cast does not give back** (the JSON string `9`, 1.5 on an INTEGER column) makes the lens prover answer "cannot decide". The mapping deploys, but a `lens.getput-lossy` notice can appear where there was none.
- **An acknowledged `lens.getput-lossy` notice can appear once more** where conversion changes a listed value, because its fingerprint includes the list.
- **A basis column of type `timespan`** can store another spelling of a listed value. The prover evaluates only the listed spellings, so a mapping that reads the spelling itself, such as `cast(d as text)`, is called one-to-one although it is not. By reading, it was so before; filed as `bug-a-mapping-that-reads-a-durations-spelling-is-called-lossless` (backlog), because the simple fix also costs sound mappings their proof.
- **NULL and one-way equalities.** An equality on a nullable column is still taken as true for every row. That is `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear`, which edits the same functions.
- `peelToLiteral` in `set-op.ts` still removes a cast from a constant that a branch of a view selects. `bug-a-number-bound-as-text-finds-nothing-in-a-join` names it and says when to file it.

# The other related faults

1. A query answered from a materialized view that lacks rows: confirmed, filed as `bug-a-query-answered-from-a-stored-view-misses-rows-the-view-lacks` (backlog). It also happens for durations and `collate nocase` columns.
2. The `where` of a partial unique index: confirmed, added to `bug-a-partial-unique-index-accepts-duplicates-or-refuses-a-column-change` (backlog), which has the same code site.
3. `check (text_col = a + 1)`: confirmed, added as an edge case to `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear` (implement), which rewrites the function that records it.
