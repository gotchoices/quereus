description: When a materialized view is kept up to date by reading its stored rows by key, a key containing NULL finds nothing in the in-memory store, so a fan-out view built over a grouped view with a NULL group keeps stale rows. Make the in-memory store find NULL-keyed rows the way the persistent store already does, and drop the workaround the aggregate fast path added for it.
architecture: docs/mv-maintenance.md#maintenance-row-time-per-statement
files: packages/quereus/src/vtab/backing-host.ts (`BackingScanRequest`, `BackingHost.scanEffective` doc), packages/quereus/src/vtab/memory/layer/scan-plan.ts (`ScanPlan`), packages/quereus/src/vtab/memory/layer/scan-layer.ts (NULL-prefix early return ~line 444), packages/quereus/src/vtab/memory/layer/plan-filter.ts (`planAppliesToKey` ~line 125), packages/quereus/src/vtab/memory/module.ts (`scanEffective` ~line 397), packages/quereus/src/vtab/memory/layer/manager.ts (`'delete-by-prefix'` arm ~line 1761), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps` NULL fallback ~line 970), packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic, packages/quereus/test/vtab/backing-host.spec.ts, packages/quereus-store/test/backing-host.spec.ts, docs/mv-maintenance.md (§ NULL group keys ~line 128), docs/mv-backing-host.md (line 19), docs/module-authoring.md (~line 685), docs/invariants.md (MV-015)
----

# Backing-table prefix scan must match a NULL key component by key identity

## Defect (reproduced 2026-12-07)

`BackingHost.scanEffective(conn, { equalityPrefix })` reads a backing table's stored rows whose leading primary-key columns equal the given values. Every caller wants **key identity**: the stored rows whose key *is* those values, NULL included. A backing key can hold NULL (a `group by` over a nullable column stores one NULL group).

- **Memory host** (`vtab/memory/module.ts` `scanEffective` → `manager.scanLayer` → `scan-layer.ts`): the plan's `equalityPrefix` follows SQL `= NULL` semantics. `scan-layer.ts` (~line 444) returns early on any NULL prefix value, and `planAppliesToKey` (`plan-filter.ts` ~line 125) rejects every key for one. A NULL-keyed stored row is never returned.
- **Store host** (`quereus-store/src/common/backing-host.ts` `scanEffective`): encodes the prefix to byte bounds where NULL has its own encoding, so it returns the NULL-keyed rows. Verified with a throwaway `using store` spec: the reproduction below maintains correctly on the store host.

Reproduction, now at the end of `test/logic/53.6-materialized-view-nullable-group-key.sqllogic` (fails on `yarn test` at line 75, "Expected 2, got 4"):

```sql
create table fs (id integer primary key, k integer null, j text);
insert into fs values (1, null, '[1,2]'), (2, 1, '[3]');
create materialized view fg as select k, max(j) as j from fs group by k;
create materialized view ff as select fg.k, e.key as ek, e.value as v from fg cross join lateral json_each(fg.j) e;
update fs set j = '[9]' where id = 1;
select k, ek, v from ff order by k, ek;   -- old fan-out (null,0,1),(null,1,2) never deleted
```

`ff` is maintained by the `'prefix-delete'` arm; `computePrefixDeleteOps` (`database-materialized-views-apply.ts` ~line 735) reads the existing slice with `scanEffective({ equalityPrefix: [null] })`, gets nothing, and so deletes nothing. The residual itself is fine (it has a NULL-safe form and does return the new `(null,0,9)` row).

Note: `yarn test:store` also fails this file, but not because of the store host. A materialized view's backing defaults to the **memory** module regardless of `default_vtab_module` (`planner/building/materialized-view.ts`), so the store-mode logic run exercises the memory host here. The store host is only reached with `using store`, i.e. from `quereus-store/test/*.spec.ts`.

## Callers of `scanEffective` and what each needs

- `computePrefixDeleteOps` (`'prefix-delete'` arm) — key identity. The reproduction.
- `computeDeltaAggregateOps` (delta-aggregate fast path, ~line 970) — key identity. It currently works around the bug: a group whose key holds a NULL skips the stored-row read and re-derives from the residual (`if (g.keyVals.some(v => v === null))`, with a `NOTE:` naming this ticket). Remove that block once the scan is fixed; NULL groups then return to the arithmetic path.
- `lookupCoveringConflicts` (`database-materialized-views.ts` ~line 1501, covering UNIQUE enforcement) — wants SQL semantics, but **never receives a NULL**: both callers skip a row with any NULL UNIQUE value before reaching it (memory `manager.ts` ~line 1204 `if (uc.columns.some(colIdx => newRowData[colIdx] === null)) return null;`, store `store-table-constraints.ts` ~line 286). So switching the contract to key identity does not change it. The store host already behaves this way for it.
- The memory `'delete-by-prefix'` op arm (`manager.ts` ~line 1761) builds its own `ScanPlan` with `equalityPrefix: op.keyPrefix` and calls `scanLayerImpl` directly. No engine code emits that op today (only comments mention it), but it has the same NULL defect; give it the same flag so the op means the same thing on both hosts (the store's arm uses byte bounds, i.e. key identity).

## Fix (prototyped and verified, then reverted)

Add an opt-in field to the memory `ScanPlan` that makes its equality prefix compare by key identity, and set it from the two backing-host paths. SQL scans never set it, so `where k = ?` bound to NULL still returns nothing.

- `scan-plan.ts`: add a documented field next to `equalityPrefix`, e.g. `prefixMatchesNull?: boolean` — "match `equalityPrefix` by key identity: a NULL component matches stored NULLs. Set only by the backing-host surface; SQL scans leave it unset (`= NULL` matches nothing)." Pick the clearest name.
- `scan-layer.ts` ~line 444: skip the NULL early return when the field is set. The prefix comparators already treat NULL as equal to NULL (per the comment there), so the seek lands at the NULL group and early-terminates after it.
- `plan-filter.ts` ~line 125: skip the `equalityPrefix?.some(v => v === null)` rejection when the field is set. Leave the `lowerBound`/`upperBound` NULL rejection as is.
- `module.ts` `scanEffective`: set the field. `manager.ts` `'delete-by-prefix'`: set the field.
- `backing-host.ts` `BackingScanRequest.equalityPrefix` and `scanEffective` doc: state the contract — leading-PK **key identity**, a NULL component matches stored NULLs (not SQL `= NULL`); callers that want SQL semantics must exclude NULLs themselves (as UNIQUE enforcement does).

Prototype results: the four edits above made the 53.6 file pass on both `yarn test` and `yarn test:store`; with the `computeDeltaAggregateOps` NULL fallback additionally disabled, all 179 materialized-view tests passed and the full `packages/quereus` suite passed (11292 passing, 23 pending).

## Tests

- Keep the reproduction in `53.6-materialized-view-nullable-group-key.sqllogic` (already in the tree, currently failing). Update that file's comment above the `agn_delta` section ("A NULL key cannot be read that way …") — after the fallback is removed, the NULL group is read by key like any other; the section's assertions stay and now cover the arithmetic path for a NULL group.
- Pin the contract on each host at the lowest layer by extending the existing `scanEffective honors equalityPrefix as a leading-PK range and descending order` case in `packages/quereus/test/vtab/backing-host.spec.ts` and in `packages/quereus-store/test/backing-host.spec.ts` (MV-015's guard): store a row whose leading key column is NULL and assert `equalityPrefix: [null]` returns exactly it. The tables there have a composite PK `(a, b)`; the leading column must be declared nullable (`a integer null`, as the repro's `k integer null`) for a NULL key to be storable — check how each spec creates its table. No new `it` block needed; this is one more assertion in the existing one per host. The store assertion passes today; the memory one fails until the fix.

## Docs

- `docs/mv-maintenance.md` ~line 128 (**NULL group keys** paragraph under the delta-aggregate section): it describes the fallback being removed. Rewrite to say a NULL group key is read by key like any other (the backing scan matches NULL by key identity), or delete the paragraph.
- `docs/mv-backing-host.md` line 19 and `docs/module-authoring.md` ~line 685: add that `equalityPrefix` matches by key identity, NULL matching NULL.
- `docs/invariants.md` MV-015: add the NULL-matching clause to the "ordered prefix-range scan" sentence, since it is part of what a module owes.

## TODO

- Add the key-identity field to `ScanPlan` and honour it in `scan-layer.ts` and `plan-filter.ts`.
- Set it in memory `scanEffective` and the memory `'delete-by-prefix'` arm.
- State the contract on `BackingScanRequest.equalityPrefix` / `BackingHost.scanEffective`.
- Remove the NULL-key residual fallback in `computeDeltaAggregateOps` and its `NOTE:`.
- Update the 53.6 comment; add the NULL-prefix assertion to both `backing-host.spec.ts` files.
- Update `docs/mv-maintenance.md`, `docs/mv-backing-host.md`, `docs/module-authoring.md`, `docs/invariants.md` (MV-015).
- Run `yarn test` (quereus) and the `quereus-store` package tests; run `yarn test:store` for the 53.6 file at least (`node test-runner.mjs --store --grep 53.6` from `packages/quereus`).
