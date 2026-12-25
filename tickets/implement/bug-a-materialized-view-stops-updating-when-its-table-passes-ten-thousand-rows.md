---
description: A materialized view that can only be kept up to date by running its whole query again stops updating once a table it reads passes 10,000 rows. No error is raised, reads keep returning the old rows, and `refresh materialized view` fails.
architecture: docs/mv-maintenance.md
files:
  - packages/quereus/src/core/database-materialized-views-plan-builders.ts   # `buildFullRebuildPlan` 1605, the size refusal 1676-1689; the list of refusals 175-186
  - packages/quereus/src/core/database-materialized-views.ts   # `RegisterMaterializedViewOptions` 121, `registerMaterializedView` 366, the schema-change listener 148-197
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `materializeView` 737, `registerAdoptedDerivation` 816, `attachMaintainedDerivation` 1537 and 1681, `tryRecompileMaterializedViewLive` 2548-2637
  - packages/quereus/src/runtime/emit/materialized-view.ts   # create 102, refresh 315
  - packages/quereus/src/runtime/emit/alter-table.ts   # 392: registers again after a rename
  - packages/quereus/src/schema/manager.ts   # `importMaterializedView` 3656-3765
  - packages/quereus/src/core/database.ts   # the option's description 531
  - packages/quereus/test/materialized-view-diagnostics.spec.ts   # 480-565
  - docs/mv-maintenance.md   # 17, 138
  - docs/mv-schema-change.md   # 22, 45, 47
  - docs/invariants.md   # MV-006 (743), MV-022 (985)
  - docs/incremental-maintenance.md   # 255-268
  - docs/optimizer-costing.md   # 182
  - docs/schema-undo-plan.md   # 64
repro: read in the source at v6.4.0 (6.3.0 has the same check); not run.
severity: wrong-result
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Why

A view whose body has `distinct`, a window, a set operation, an outer join, `limit` or `min`/`max` without a group is maintained by the full rebuild: each writing statement runs the body again. `buildFullRebuildPlan` refuses such a view when its largest source has more rows than `materialized_view_rebuild_row_threshold` (10,000), because every write would read the whole source. That is a sound refusal when a person creates the view.

The same check runs every time the view is registered again, and most registrations are not a create:

| When | What happens above the limit |
|---|---|
| The background refresh of statistics (`auto_analyze`, on by default), an `analyze`, or a constraint added to a source | The recompile throws, the error goes to the debug log, and the view is marked stale. Its rows are never maintained again. |
| `refresh materialized view` on the stale view | It fills the view, then fails in the registration and rolls back. The view stays stale. |
| A rename of the view, a rename of a source | The first fails, the second leaves the view stale. |
| The store reopens and fills the view again | The stored rows are dropped, the refill is refused, and the view is missing from the session. |

```sql
create table orders (id integer primary key, city text);
insert into orders …;                                     -- 9,900 rows
create materialized view cities as select distinct city from orders;
insert into orders …;                                     -- 3,000 more; statistics refresh by themselves
insert into orders values (20000, 'Oslo');
select * from cities where city = 'Oslo';                 -- nothing
```

A read of a stale view plans the body only to see that it still compiles and then reads the stored rows (`planner/building/select.ts` 656-681). So a program gets wrong answers with no sign of it.

`docs/mv-schema-change.md` line 22 defends this: "defensible: the alternative is unbounded per-write rebuild cost". A slow write is visible and correct. A view that has silently stopped is neither, so this ticket changes that line.

# Expected

- The limit applies to a statement that creates a view or attaches a body to a table. The refusal is an error the caller sees, and what was there before stays.
- A view that exists stays maintained at any size. When it passes the limit, a warning names the view, the source, its size and the option.
- `refresh`, a rename and a reopen work for a view above the limit.

# Direction

`RegisterMaterializedViewOptions` gets a flag that says this registration comes from such a statement, and `buildMaintenancePlan` hands it to `buildFullRebuildPlan`, which refuses only with the flag and warns without it. The default is "exists", so a registration added later cannot bring the fault back.

Set by: the create emitter through `materializeView`, and `attachMaintainedDerivation` at both of its registrations. Not set by: the recompile, `refresh`, the renames, the catalog import (both the adopted and the refilled form), a create that adopts rows the module already holds, and the paths that put a former derivation back. The test for `_isSchemaUnwinding()` in this check moves to the two callers that set the flag.

Warn as the coarsened-key warning does (`warnLog`), once each time the view goes from below the limit to above it, not at every refresh of the statistics.

A view that is stale from this fault is maintained again after one `refresh materialized view`, which now succeeds. The store refills it at the next open.

Results of queries over the same rows do not change, and nothing stored changes. `BUILTIN_SEMANTICS_EDITION` stays.

# Also wrong in the documents

`docs/mv-schema-change.md` lines 45 and 47 say that a stale view is read by planning its body again, "so answers stay correct". The code reads the stored rows, as line 7 and MV-022 say. Correct the two lines. Making a stale view answer from its body would be the better behaviour. That is the capability `feat-a-host-can-mark-a-materialized-view-behind-its-sources` describes, and it is not part of this ticket.

# Edge cases

- A view kept by one of the incremental ways can fall back to the full rebuild after a change of a source, such as a dropped UNIQUE. It exists, so it stays maintained and warns.
- A module without a catalog declares its tables again in each session. A create that adopts the stored rows is not refused. One that cannot adopt them is a create, and is refused with the text it has today. State this in `docs/mv-maintenance.md`.
- The cost: a program that has relied on a frozen view without knowing it now pays a full read of the source for each writing statement. The warning names the way out: a plain view, or a body one of the incremental ways can keep.

# Tests

- `materialized-view-diagnostics.spec.ts`, first and seen to fail: with the limit at 3, create a `select distinct` view over two rows, insert to five, `analyze`, insert a new value: the view has it. Then `refresh` and a rename of the source work, and later writes still arrive.
- The refusals that exist stay: create over a source above the limit, the largest of two sources, and `set maintained`.
- One warning for a view that passes the limit, none at the next `analyze`.
- Store: a view over a source above the limit is there and maintained after a reopen, adopted and refilled.
- A view already stale from this fault: one `refresh` revives it.
