description: A limit on how much work one statement may do should also cover the extra work the engine does on the statement's behalf, such as deleting thousands of dependent rows or updating stored views.
prereq: feat-statement-work-limit
architecture: docs/runtime.md
files:
  - packages/quereus/src/core/internal-statement-cache.ts              # runs the engine's own statements; already forwards the abort signal
  - packages/quereus/src/core/database-materialized-views-apply.ts     # scheduler.run at l.371
  - packages/quereus/src/core/database-assertions.ts                   # l.508
  - packages/quereus/src/runtime/types.ts                              # RuntimeContext
difficulty: medium
----
# The work limit covers statements the engine issues itself

`{ workLimit }` is held in the `RuntimeContext` of the statement the caller ran. Foreign-key cascades, stored-view maintenance and assertion checks run as statements of their own with a fresh context, so their rows are not counted. Seen on 2026-12-30 on a trial merge of pull request #42: `delete from P where id = 1`, with 20,000 children declared `on delete cascade`, completed under a limit of 100.

Expected: rows produced by work a statement causes count against that statement's limit, and passing it fails the statement and undoes its changes. Work the engine does for itself, such as automatic statistics, does not count. Decide whether checks made at commit count, and document it. The abort signal already travels to these places; the limit should follow the same route. `debt-runtime-context-built-by-hand-at-every-run-site` (backlog) touches the same sites; read it first.
