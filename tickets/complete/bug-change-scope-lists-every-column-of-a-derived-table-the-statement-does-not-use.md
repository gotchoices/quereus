---
description: Asked what a statement reads, the engine listed columns nothing in the answer depended on, and in a few query shapes left out columns the answer did depend on. The list now follows what the result can depend on.
architecture: docs/change-scope.md
files:
  - packages/quereus/src/planner/analysis/result-columns.ts   # the top-down walk
  - packages/quereus/src/planner/analysis/change-scope.ts   # `collectColumnReads`, `distinctNodes`, `collectNonDeterminism`, `TableWatch.columns`
  - packages/quereus/src/planner/analysis/write-site-analysis.ts   # passes `outputIsResult: false`
  - packages/quereus/src/planner/analysis/binding-extractor.ts   # `NOTE:` only
  - packages/quereus/test/optimizer/change-scope-analyzer.spec.ts
  - packages/quereus/test/optimizer/write-scope-analyzer.spec.ts
  - docs/change-scope.md
  - docs/write-scope.md
---

`Statement.getChangeScope()` reports, per table, the columns a statement reads. It used to collect every column reference anywhere in the plan. It now walks the plan from the result down to the tables (`computeResultColumns`) and lists only the columns the result can depend on. A table needed for its rows only lists its primary key. `getWriteScope().reads` shares the code: an insert reads every column of its source, and the row an update or delete carries through is not a read. `returning` now lists the columns it serves.

The rules, and where the list is still wider than needed, are in `docs/change-scope.md` (§ `columns` semantics, § Known imprecisions).

## Review findings

**Checked**

- The `ticket(implement)` diff, against `getAttributes()` and `getChildren()` of every operator the walk models: column positions match for projection, join (with existence flags), window, aggregate, `union all`, `with`, update, delete and `returning`. `join ... using` builds a real condition, so its columns count. Window frame bounds are not column expressions.
- Soundness, with a throwaway script: 54 accepted queries (self-joins, nested set operations, correlated subqueries, recursive `with`, outer joins, stacked views), each re-run after 15 column changes. Every column that moved a result was listed. Four queries were moved by no change, so for those only the printed list was read.
- By reading the printed lists: change scopes and write scopes of 17 data-modifying statements, including writes through views and deletes and updates nested in `from` or `with`.
- Cost: the new walk takes 0.3 ms on a chain of 18 `with` queries that each read the previous one twice.

**Found and fixed here (minor)**

- `collectNonDeterminism` visited shared plan nodes once per path, which doubles with each link of such a chain. It now shares a once-per-node iterator (`distinctNodes`) with `collectReferencedAttrIds`.
- The doc comment on the public `TableWatch.columns` still described the old rule.
- `docs/change-scope.md` promised never to list less than the query "may read"; the promise is about what the result can depend on.
- `docs/write-scope.md` said the target table appears only for non-key columns. The code leaves key columns out only when the selection is `rows`, and always has. The text now says so, which also covers the contrived case in the handoff.
- The spec helper `columnsByTable` kept only the last watch when a table is read through several references. A self-join would have failed the property test falsely. It merges them now, and a self-join was added to that test's queries.

**Recorded as a `NOTE:`, no ticket**

- `extractBindings` (`binding-extractor.ts`) still costs 2^depth on such a chain: 1.3 s at depth 18. It predates this work, and optimizing the same plan costs more.

**Major findings:** none. No column was missing in any query tried, and an operator the walk does not model demands every column, so new operators can only widen the list.

**Left as is**

- A CHECK that compares stored columns of the target (`check (a < b)` with `set a = 5`) adds no read of `b` to the write scope. Unchanged by this work, and `docs/write-scope.md` lists only a constraint's subqueries as reads.
- `visitRelation` is long, but it is a flat list with one short branch per operator.

**Tests cut:** none. The exact lists pin documented rules, and the property test covers the whole class.

**Validation**

- `tsc -b tsconfig.build.json`, `yarn lint` and `yarn docs:check` pass. The three bundled apps were not rebuilt.
- The engine suite passes, run as three parallel parts without `--bail` (5857 + 3484 + 2444), with `performance-sentinels.spec.ts` alone (27). The script tests and every other package pass.
- Not run: store mode and the strict modes. The change is in plan analysis only.
