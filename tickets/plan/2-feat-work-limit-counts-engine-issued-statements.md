description: A limit on how much work one statement may do should also cover the extra work the engine does on the statement's behalf, such as deleting thousands of dependent rows or updating stored views.
prereq: feat-statement-work-limit
architecture: docs/runtime.md
files:
  - packages/quereus/src/core/internal-statement-cache.ts              # runs the engine's own statements; already forwards the abort signal
  - packages/quereus/src/core/database-materialized-views-apply.ts     # scheduler.run at l.371
  - packages/quereus/src/core/database-assertions.ts                   # l.508
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts     # collectBodyRows (l.510) runs the body that fills a new view
  - packages/quereus/src/func/builtins/explain.ts                      # execution_trace (l.504) and row_trace (l.668) run the SQL text they are given
  - packages/quereus/src/schema/constraint-builder.ts                  # l.618, l.824: checks of existing rows when a constraint is added
  - packages/quereus/src/runtime/types.ts                              # RuntimeContext
  - packages/quereus/src/runtime/work-limit.ts                         # WorkBudget, spendWork
difficulty: medium
----
# The work limit covers statements the engine issues itself

`{ workLimit }` is held in the `RuntimeContext` of the statement the caller ran. Foreign-key cascades, stored-view maintenance and assertion checks run as statements of their own with a fresh context, so their rows are not counted. Seen on 2026-12-30 on a trial merge of pull request #42: `delete from P where id = 1`, with 20,000 children declared `on delete cascade`, completed under a limit of 100.

Expected: rows produced by work a statement causes count against that statement's limit, and passing it fails the statement and undoes its changes. Work the engine does for itself, such as automatic statistics, does not count. Decide whether checks made at commit count, and document it. The abort signal already travels to these places; the limit should follow the same route. `debt-runtime-context-built-by-hand-at-every-run-site` (backlog) touches the same sites; read it first.

## More statements that escape, measured 2026-12-31 while implementing `feat-statement-work-limit`

Over a table B of 300 rows, each of these completed. The first and the last are ways for any SQL text to run a query of any size without a limit, so a host that sandboxes SQL needs them most.

| statement | limit | work done |
|---|---|---|
| `create materialized view M as select a.id as aid, b.id as bid from B a cross join B b` | 1,000 | 90,000 rows, 0.9 s |
| `alter table B add constraint nonneg check (v >= 0)` | 100 | 300 rows |
| an insert that makes an assertion check run over `B cross join B` | 1,000 | 90,000 pairs, 0.5 s |
| `insert into B values (1001, 1)`, with M above to maintain | 100 | 1.1 s |
| `select count(*) from execution_trace('select count(*) from generate_series(1, 400000)')` | 1,000 | 400,000 rows, 1.0 s; with 20,000,000 rows it was still running after 9 s |

`docs/runtime.md` § Work limit lists all of these as not counted; correct that list with the change.
