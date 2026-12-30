---
description: Asked what a statement reads, the engine listed columns nothing in the answer depended on, and in a few query shapes left out columns the answer did depend on. The list now follows what the result can depend on; this needs a code review.
architecture: docs/change-scope.md
files:
  - packages/quereus/src/planner/analysis/result-columns.ts   # new: the top-down walk
  - packages/quereus/src/planner/analysis/change-scope.ts   # `collectColumnReads`, `collectReferencedAttrIds`, `buildColumnSet`, `AnalyzeReadsOptions.outputIsResult`
  - packages/quereus/src/planner/analysis/write-site-analysis.ts   # passes `outputIsResult: false`
  - packages/quereus/src/planner/analysis/required-columns.ts   # header cross-reference only
  - packages/quereus/test/optimizer/change-scope-analyzer.spec.ts   # § columns follow what the result can depend on
  - packages/quereus/test/optimizer/write-scope-analyzer.spec.ts
  - docs/change-scope.md
  - docs/write-scope.md
difficulty: medium
repro: verified
---

`Statement.getChangeScope()` reports, per table, the columns a statement reads. It used to collect every column reference anywhere in the plan. It now walks the plan from the result down to the tables and lists only columns the result can depend on. `getWriteScope().reads` shares the code and changes with it.

# What it does now

Tables `T (id, name, secret, n)` and `U (id, tid, note, x)`; `V`, `V2`, `V3` are the views in the spec's fixture.

| Statement | Before | Now |
|---|---|---|
| `select name from V where name = 'a'` | `T[id,name,secret]` | `T[name]` |
| `select name from V2` (grouped view) | `T[name,secret]` | `T[name]` |
| `select name from V3` (`union all` view) | `T[n,name,secret] U[note,x]` | `T[name] U[note]` |
| `select count(*) from V` | `T[name,secret]` | `T[id]`: the key stands for "rows only" |
| `select id, tid, note, x from U union all select * from T where name = 'a'` | `T[name]` | every column of `T` |
| `with c as (select * from T where id > 1) select name from c` | `T[id]` | `T[id,name]` |
| `insert into W select * from T where name = 'a'` (write scope) | `T[name]` | every column of `T` |
| `delete from T where id = 1 returning name` | `T[id]` | `T[id,name]` |

# Where this differs from the implement ticket

- **`returning` was also too narrow, and is fixed.** The last row above was not in the ticket. The ticket's module ignored what is demanded of a write operator, which would have kept that omission. Update and delete now pass demand through by position (old row, then new row, each in table order), constraint check and executor pass it straight through, and `returning` is treated like a projection.
- **How a write site keeps its own row out of the reads.** `computeResultColumns(root, outputIsResult)`: with `false`, nothing is demanded of the root, and references to the ids the root publishes are ignored. A CHECK over the new row therefore adds no read of the target, as before.
- **`AnalyzeReadsOptions.wholeRowOutputs` is renamed `outputIsResult`**, since it now decides both the pin to `'all'` and whether the root's columns count.

# Validation

- `yarn build`, `yarn lint`, `yarn docs:check`: pass.
- Tests: all pass. The engine suite ran as three parallel Mocha processes without `--bail` (2706 + 3151 + 5928 passing), with `performance-sentinels.spec.ts` run separately (27 passing); the script tests and every other package ran as a fourth part.
- A throwaway script took 103 queries, 10 of which this SQL dialect rejects. For the other 93 it changed each column in turn and re-ran the query: no column that moved a result was missing from the list. The old collection missed columns in 3. It also printed the old and new lists for 25 data-modifying statements and the new lists for 28 write scopes (4 of these 53 are rejected), which I read by eye.
- **Not run:** store mode (`yarn test:store`) and the strict modes. The change is in plan analysis only.

# Tests added

- `change-scope-analyzer.spec.ts`, eleven exact column lists: unused view columns (4), a star under `union all` or `with` (3), rows only and a key with no columns (2), `delete ... returning` (2).
- `change-scope-analyzer.spec.ts`, *every column whose change moves the result is listed*: 21 queries run after each of 10 column changes, compared as bags of rows. It also fails if no change moves a query, so a query cannot pass by testing nothing. About 0.2 s.
- `write-scope-analyzer.spec.ts`: `insert ... select *` with a filter reads every source column.

# Worth a close look

- **Soundness of each modelled operator in `visitRelation`.** Column positions must match `getAttributes()` for window, join (with existence flags), aggregate and `union all`. Anything not modelled demands every input column.
- **References no input publishes** widen every reached relation that carries the id. If only an unreached relation carries it, the table falls back to its key columns.
- **`delete ... returning` counts a `check on delete` column too** (`delete from chk where id = 1 returning id` lists `m` when the check reads `old.m`). Wider than the result needs, but sound.
- **Update with `returning`** still reports the target as `'all'`, because the write target is a separate table reference that no expression names. Unchanged.
- **A contrived write-scope case:** `update t set n = (select count(*) from (select t.name from u) q)` lists the target's key as a read, because `t.name` is referenced but unused. `docs/write-scope.md` says the target appears only for non-key columns. With `where id = 1` the key is removed as usual.
- **Shared nodes:** only the new code has a visited set. `collectNonDeterminism` still walks a chain of `with` queries that each read the previous one twice once per path. At depth 14 the plan took 227 ms and plan plus scope 322 ms (one run each).
