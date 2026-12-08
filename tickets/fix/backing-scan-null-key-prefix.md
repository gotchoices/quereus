description: When a materialized view is kept up to date by reading its stored rows by key, a key containing NULL finds nothing in the in-memory store, so a fan-out view built over a grouped view with a NULL group keeps stale rows. The persistent store finds those rows, so the two storage back ends disagree.
architecture: docs/mv-maintenance.md#maintenance-row-time-per-statement
files: packages/quereus/src/vtab/backing-host.ts (`BackingScanRequest.equalityPrefix`, `BackingHost.scanEffective`), packages/quereus/src/vtab/memory/module.ts (`scanEffective`), packages/quereus/src/vtab/memory/layer/scan-layer.ts (NULL-prefix early return, ~line 444), packages/quereus/src/vtab/memory/layer/plan-filter.ts (`planAppliesToKey`, ~line 125), packages/quereus-store/src/common/backing-host.ts (`scanEffective`), packages/quereus/src/core/database-materialized-views-apply.ts (`computePrefixDeleteOps` ~line 735, `computeDeltaAggregateOps` ~line 983), packages/quereus/src/core/database-materialized-views.ts (`lookupCoveringConflicts` ~line 1501), packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic
repro: verified
----

# Backing-table prefix scan treats a NULL key component as matching nothing

## The defect

`BackingHost.scanEffective(conn, { equalityPrefix })` is the maintenance code's way of reading a backing table's stored rows whose leading primary-key columns equal given values. Its callers want **key identity**: the stored row whose key *is* those values. A backing key can hold NULL — a `group by` over a nullable column stores one NULL group — so a prefix with a NULL component is a normal input.

The two hosts answer it differently:

- **Memory host** (`vtab/memory/module.ts` → `scanLayer`): the scan plan's equality prefix follows SQL `= NULL` semantics. `scan-layer.ts` returns early on any NULL prefix value, and `planAppliesToKey` (`plan-filter.ts`) rejects every key for one. A NULL-keyed stored row is never returned.
- **Store host** (`quereus-store/src/common/backing-host.ts`): encodes the prefix to byte bounds, where NULL has its own encoding, so the NULL-keyed rows are returned.

The interface comment (`backing-host.ts`, `BackingScanRequest`) does not say which is meant.

## Reproduction (memory host, verified 2026-12-07)

```sql
create table s (id integer primary key, k integer null, j text);
insert into s values (1, null, '[1,2]'), (2, 1, '[3]');
create materialized view g as select k, max(j) as j from s group by k;           -- 'residual-recompute'
create materialized view f as select g.k, e.key as ek, e.value as v
  from g cross join lateral json_each(g.j) e;                                      -- 'prefix-delete', backing PK (k, ek, v)
update s set j = '[9]' where id = 1;
select * from f;
```

Expected (the body's result): `(1,0,3)`, `(null,0,9)`. Actual: `(1,0,3)`, `(null,0,1)`, `(null,0,9)`, `(null,1,2)`: the old fan-out of the NULL group is never deleted, because `computePrefixDeleteOps` reads the existing slice with `scanEffective({ equalityPrefix: [null] })` and gets nothing back.

## Known instances

- `computePrefixDeleteOps` (`'prefix-delete'` arm): the reproduction above — stale rows, wrong result.
- `computeDeltaAggregateOps` (delta-aggregate fast path): hit by `mv-maintains-join-on-shared-key`, which worked around it — a group whose key holds a NULL skips the stored-row read and re-derives from the residual (`g.keyVals.some(v => v === null)`; regression in `53.6-materialized-view-nullable-group-key.sqllogic`). Once the scan honours key identity, that fallback can go and NULL groups return to the arithmetic path.
- `lookupCoveringConflicts` (covering UNIQUE enforcement) also calls `scanEffective` with a prefix built from a new row's UNIQUE values. There SQL semantics are what is wanted (a NULL never conflicts); check how `tryBuildCoveringPrefix` treats a NULL value before changing the scan, and keep that caller correct.

## Expected behaviour

State one contract for `BackingScanRequest.equalityPrefix` — key identity, NULL matching NULL, as the store host already does — and make the memory host honour it without changing what SQL scans with `= NULL` return. A shared test against both hosts (the memory suite and `yarn test:store`) should pin it: a NULL-keyed prefix-delete fan-out maintained over updates and deletes, as in the reproduction.
