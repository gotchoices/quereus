---
description: A materialized view that can only be kept up to date by running its whole query again used to stop updating, with no error, once a table it reads passed 10,000 rows. It now stays up to date at any size and logs a warning; only creating such a view over a table that is already too large is refused.
architecture: docs/mv-maintenance.md
files:
  - packages/quereus/src/core/database-materialized-views.ts   # `RegisterMaterializedViewOptions.attachesBody`, end of `registerMaterializedView`, `warnWhenOutgrown`
  - packages/quereus/src/core/database-materialized-views-plan-builders.ts   # `buildMaintenancePlan`, `buildFullRebuildPlan`
  - packages/quereus/src/core/database-materialized-views-plans.ts   # `FullRebuildPlan.oversized`
  - packages/quereus/src/schema/derivation.ts   # `TableDerivation.rebuildOversized`
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `materializeView`, `registerAdoptedDerivation`, `attachMaintainedDerivation`
  - packages/quereus/src/runtime/emit/materialized-view.ts   # the create emitter
  - packages/quereus/src/schema/manager.ts   # `buildImportedTable`
  - packages/quereus/src/core/database.ts   # the option's description, the comment on `_setSchemaUnwinding`
  - packages/quereus/src/planner/cost/index.ts   # comments only
  - packages/quereus/test/materialized-view-diagnostics.spec.ts   # last `describe`
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts   # "a view whose source is past the full-rebuild size limit …"
  - docs/mv-maintenance.md
  - docs/mv-schema-change.md
  - docs/invariants.md   # MV-006
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: medium
---

# What changed

`registerMaterializedView` runs every time a view is registered, not only at create. Its size check (`materialized_view_rebuild_row_threshold`, 10,000 rows) therefore also refused views that already existed, and a refused recompile marks the view stale: its rows stop following the source with no error.

- `RegisterMaterializedViewOptions.attachesBody` says that the running statement gives the table its body. Only then does `buildFullRebuildPlan` refuse on size. The default is "the view exists", so a registration added later cannot bring the fault back.
- Set by the `create materialized view` emitter (through `materializeView`) and by `attachMaintainedDerivation`, which `create table … maintained as` and `alter table … set maintained as` use. Neither refuses during the unwind of a failed `apply schema`.
- A `set maintained as` that reshapes the table is judged once, before anything changes, on the shape the table will have (`assertReshapedBodyMaintainable`, added in review).
- Not set by the in-place recompile, `refresh`, the renames, catalog import (adopted or refilled), a create that adopts rows the module holds, or the paths that put an earlier derivation back.
- Without the flag, the plan carries `FullRebuildPlan.oversized`. `warnWhenOutgrown` logs on `quereus:core:materialized-views:warn` and names the view, the source, its size and the option. `TableDerivation.rebuildOversized` remembers the answer between registrations, so the warning comes once per crossing. It is set only when the plan was installed, so a view that ends the registration stale or behind its sources does not warn.
- `materializeView`'s third parameter is now an options object, `{ preDerivedShape?, attachesBody }`. It has two callers.

Nothing stored changes, and `BUILTIN_SEMANTICS_EDITION` is unchanged.

# How to see it

```sql
pragma materialized_view_rebuild_row_threshold = 3;
create table src (id integer primary key, v integer);
insert into src values (1, 1), (2, 2);
analyze src;
create materialized view mv as select distinct v from src;
insert into src values (3, 3), (4, 4), (5, 5);
analyze src;                      -- used to mark mv stale; now logs one warning
insert into src values (6, 6);
select v from mv;                 -- includes 6
```

# Tests

`materialized-view-diagnostics.spec.ts`, last `describe`: maintained through new statistics, a refresh and renames; an already stopped view revived by one refresh; one warning per crossing; the earlier derivation kept when `set maintained` is refused; the limit judged on the new shape when `set maintained` moves the key (added in review). `mv-rehydrate-adopt.spec.ts`: a stored view past the limit reopens maintained, adopted or refilled.

## Review findings

**Checked.** The implement diff before its summary; every caller of `registerMaterializedView`, `materializeView` and `buildMaintenancePlan`; the once-per-crossing flag across re-registration, drift, behind and stale views; the attach failure handlers; every document that mentions the size limit. Eighteen `set maintained` body changes were run over a source past the limit and compared with a new view of the same body.

**Found and fixed: `set maintained as` could be refused for a size limit that does not apply to the new body.** A body change that also reshapes the table was judged against the old record, whose key columns sit at other positions. With a view `select w, id from src` over a source past the limit, `set maintained as select id, v + 1 as vv from src` was refused as needing a full rebuild, though a new view with that body is accepted and maintained incrementally. Four of the eighteen changes failed this way. The fault is older than this ticket, but sits where this ticket decides who is refused. The body is now judged against the final shape before the catalog or the module changes. A regression test covers it.

**Resolved by the same fix: the handoff's point that the second registration could refuse after the table was reshaped.** That registration no longer refuses for size. The interim registration before a reshape (`beforeReshape`) neither refuses for size nor warns, so it cannot log a warning that the final shape does not deserve.

**Smaller cleanup.** The three places that turned a derived shape into a key definition share `backingPrimaryKeyDefinition`.

**Accepted from the handoff.**
- A dropped UNIQUE that moves a view to the full rebuild has no test. It takes the same recompile as `analyze`, which is tested and no longer refuses for size.
- The background statistics refresh is not run in a test. It raises the same change event as `analyze`.
- `docs/invariants.md` is at 11,999 of its 12,000 words. `yarn docs:check` enforces the limit, so the next addition will be told; no ticket.

**Documents.** `docs/mv-maintenance.md` and `docs/materialized-views.md` now say how a reshaping `set maintained` is judged. The other documents the implementation changed match the code.

**Tests cut.** None: each of the implementer's tests covers a separate behaviour, and the handoff reports that each failed before the change (not re-run here).

**Tickets and tripwires.** None filed or recorded: the one defect found was fixed here, and nothing else depends on a later condition.

**Validation after the review's changes.** Passed: all of `packages/quereus` (specs and logic tests), its logic tests in store mode, `@quereus/store` (tests and typecheck, against a fresh build of the engine), every other workspace's tests, the `packages/quereus` lint with its test type-check, the library build, and the docs check. Not run: the strict-mode legs, `bench:gate`, the three bundled app builds, and the non-logic specs in store mode.
