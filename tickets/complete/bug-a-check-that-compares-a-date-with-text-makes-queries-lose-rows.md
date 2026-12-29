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

# Known gaps

- **Some true facts are given up.** `m between 1 and null` no longer records the lower limit. A list on a text column that mixes text and numbers records nothing. The result is a slower plan at most.
- **A value that a cast does not give back** (the JSON string `9`, 1.5 on an INTEGER column) makes the lens prover answer "cannot decide". The mapping deploys, but a `lens.getput-lossy` notice can appear where there was none.
- **An acknowledged `lens.getput-lossy` notice can appear once more** where conversion changes a listed value, because its fingerprint includes the list.
- **A basis column of type `timespan`** can store another spelling of a listed value. The prover evaluates only the listed spellings, so a mapping that reads the spelling itself, such as `cast(d as text)`, is called one-to-one although it is not. By reading, it was so before; filed as `bug-a-mapping-that-reads-a-durations-spelling-is-called-lossless` (backlog), because the simple fix also costs sound mappings their proof.
- **NULL and one-way equalities.** An equality on a nullable column is still taken as true for every row. That is `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear`, which edits the same functions.
- `peelToLiteral` in `set-op.ts` still removes a cast from a constant that a branch of a view selects. `bug-a-number-bound-as-text-finds-nothing-in-a-join` names it and says when to file it.

# Tests

`15.1.6-check-literal-conversion.sqllogic` holds the end-to-end cases, `55.5-lens-authored-inverse.sqllogic` § 29 to 31 the lens prover, `check-derived-fds.spec.ts` § literal conversion the recorded facts, and `predicate-contradiction.spec.ts` the plans.

# The other related faults

1. A query answered from a materialized view that lacks rows: confirmed, filed as `bug-a-query-answered-from-a-stored-view-misses-rows-the-view-lacks` (backlog). It also happens for durations and `collate nocase` columns.
2. The `where` of a partial unique index: confirmed, added to `bug-a-partial-unique-index-accepts-duplicates-or-refuses-a-column-change` (backlog), which has the same code site.
3. `check (text_col = a + 1)`: confirmed, added as an edge case to `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear` (implement), which rewrites the function that records it.

## Review findings

**How it was checked.** The implement diff was read before the handoff. Then random CHECKs and filters over 13 column types were run against a table with the CHECK and a copy without it, and the rows compared:

| Run | Comparisons | Differences |
|---|---|---|
| One table, NOT NULL columns | 87,960 | 3, all the JSON fault below |
| A filter above a join, NOT NULL columns | about 21,000 | 0 |
| One table, nullable and NOT NULL columns mixed | 30,672 | 395; every one that was read has a nullable column, and nearly all are the NULL fault below |

About 65 more cases were run on the code before and after the change: 25 lens mappings, 32 inserts through a filtered view that leave the constant column out, and queries with a partial unique index or a LIMIT. The scripts were temporary and are deleted.

**Found in this change**

- Correctness: nothing. The inserts through views and the queries with a partial index behave as before. For two lens mappings the outcome changes, both times correctly (three others are refused before and after, with a different number of errors). A list of quoted numbers on an integer column now deploys. A JSON document read back through an ANY column where text was written is now refused.
- Docs: the LIMIT row in `docs/optimizer-fd.md` still said that casts are peeled off the literal. Corrected.
- Tests: none added and none cut. The changed fixtures are weaker in no assertion.
- Structure, error handling, resource cleanup: no finding. One function decides the compared value, the prover logs what it swallows, and nothing new holds a resource.

**Older faults met on the way, no new ticket**

- `in`, `exists` and `group by` take the JSON values 1 and true for the same value, while `=` and `<` do not. Added to `bug-comparisons-ignore-a-collation-type-or-empty-limit` (backlog), which has the same class.
- A CHECK on a nullable column that only NULL can satisfy empties every filter the scan does not take. `bug-an-equality-check-on-a-nullable-column-makes-rows-with-null-disappear` (implement) already lists it; the observed form was added there.

**Tripwires:** none.

**Validation.** All specs of `packages/quereus` pass (11,628 tests, 23 pending; the performance sentinels were run alone), as do its lint with the test type check, `yarn docs:check`, and the logic files matching `15.1` and `55.` in store mode. The review changed no source, so the suites of the other packages were not run again. The whole of `yarn test:store` and the quoomb, shared-ui and VS Code suites were run in neither stage.

`docs/optimizer-fd.md` is 4 words below its limit of 12,000, so the next ticket that adds to it has to split it first.
