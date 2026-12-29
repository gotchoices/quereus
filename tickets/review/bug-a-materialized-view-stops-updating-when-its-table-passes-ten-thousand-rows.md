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
- Set by the `create materialized view` emitter (through `materializeView`) and by both registrations in `attachMaintainedDerivation`, which `create table … maintained as` and `alter table … set maintained as` use. Both callers pass `!db._isSchemaUnwinding()`; that test is gone from the check itself.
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

# Tests added

`materialized-view-diagnostics.spec.ts`; all four failed before the change:

- *stays maintained through new statistics, a refresh and renames*: the reported fault, then `refresh`, a rename of the source and a rename of the view, with a write after each.
- *is revived by one refresh when it had already stopped*: a view already stale from this fault.
- *warns once each time it passes the limit*: one warning at the crossing, none for a later `analyze`, `refresh` or rename, one more after it drops below and crosses again.
- *is kept as it was when `set maintained` is refused for the size*: the refusal stays, and the earlier derivation, itself over the limit, is still maintained.

`mv-rehydrate-adopt.spec.ts`; failed against the unfixed engine build:

- *a view whose source is past the full-rebuild size limit reopens maintained, adopted or refilled*.

The existing create-time refusals (one source, the largest of two sources, `min` without a group) are unchanged and pass, as does `50.4-declare-schema-apply-restore.sqllogic` § 22, which covers `set maintained` during an unwind.

# Validation

Passed: the whole `packages/quereus` suite, the logic tests in store mode, `@quereus/store`, the other workspaces' tests, the `packages/quereus` lint (with its test type-check), the `@quereus/store` typecheck, and `yarn docs:check`. Not run: the strict-mode legs, `bench:gate`, and the non-logic specs in store mode.

# For the reviewer

- **A dropped UNIQUE that moves a view to the full rebuild has no test.** The ticket names it as an edge case. I tried four join and aggregate bodies with each constraint dropped in turn. Each view either kept its incremental plan or went stale because its own key was really lost, which is an existing reason that has nothing to do with size. It goes through the same recompile as `analyze`, which no longer refuses.
- **The background statistics refresh was not run in a test.** The tests use `analyze`, which raises the same change event.
- **The second registration in `attachMaintainedDerivation` can refuse after the table was reshaped.** The ticket asked for the flag at both. If only the second one fell to the full rebuild over the limit, the failure handler would leave an earlier derivation stale on the reshaped table. That is how it behaved before, and I did not find a body that does it.
- **Two document corrections in the ticket were already made.** `docs/mv-schema-change.md` lines 45 and 47 already say that a stale view serves its stored rows; the change that let a host mark a view behind its sources had corrected them.
- **`docs/invariants.md` is one word under its 12,000-word limit.** It was two under before. I shortened MV-006 to fit the new sentence; the next addition to that file needs a split.
