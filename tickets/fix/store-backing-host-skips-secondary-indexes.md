description: When a store-backed table is kept up to date automatically from a query (a maintained table), the automatic writes skip the table's indexes, so a query that uses one of its indexes silently misses rows. Make those writes keep the indexes current, as ordinary writes do.
architecture: docs/store.md#secondary-indexes
repro: verified
files:
  - packages/quereus-store/src/common/backing-host.ts (`StoreBackingHost.applyMaintenance` — the upsert / delete-key / delete-by-prefix / replace-all arms — and `replaceContents`, both of its write paths)
  - packages/quereus-store/src/common/store-table-constraints.ts (`updateSecondaryIndexes`: the DML path's per-row index maintenance over the materialized index set)
  - packages/quereus-store/src/common/store-module-index.ts (`rebuildSecondaryIndexes`)
  - packages/quereus-store/src/common/store-module.ts (`retireBackingForAttach`: the detach-time rebuild that papers over this gap today)
  - packages/quereus-store/test/mv-store-backing.spec.ts (store maintained-table specs; the detach rebuild test lives at the end)
----
# Store maintained tables: derivation writes do not maintain secondary index stores

## The defect

A store table has one data store plus one index store per secondary index — each explicit `create index`, and a hidden `_uc_<cols>` index behind every UNIQUE declared in the table definition. Ordinary DML keeps every index store in step with the data store (`updateSecondaryIndexes` over `materializedSchema.indexes`).

A maintained table (`create table … using store maintained as select …`, or a `create materialized view … using store` backing) is written by the derivation through `StoreBackingHost`, not through DML. Every write path there — `applyMaintenance`'s four op arms and `replaceContents` (create-fill / refresh, which writes provider batches directly) — writes the data store only. So while the table is maintained, its index stores hold none of the rows the derivation wrote.

Reproduced (plain `StoreModule`, in-memory provider):

```sql
create table src (id integer primary key, tag text) using store;
insert into src values (1, 'x');
create table mt (id integer primary key, tag text, k text) using store
  maintained as select id, tag, tag as k from src;
create index mt_k on mt (k);
insert into src values (2, 'y');          -- row-time maintenance writes (2, 'y', 'y') into mt
select id from mt where k = 'y';          -- returns no rows; expected [{ id: 2 }]
select * from mt;                         -- returns both rows
```

The index store `main.mt_idx_mt_k` holds one entry (the row present when `create index` built it); the derived row 2 is absent, and the planner's index seek trusts the index.

## What already compensates, and what does not

- **UNIQUE enforcement during maintenance** scans the data store (`enforceSecondaryUniqueForMaintenance` → `findUniqueConflict`), deliberately not the index, so derived duplicates are still caught.
- **After detach** (`alter table … drop maintained`) `StoreModule.retireBackingForAttach` rebuilds every index store from the data store (added by `isolation-declared-unique-check-scans-committed-table`), so a detached table's own UNIQUE seek, the isolation layer's committed-side duplicate seek, and index reads are correct from then on.
- **While still maintained**, any read the planner serves through an index of the table — explicit index, or (if ever exposed) the hidden `_uc_*` — returns too few rows. User DML cannot target a maintained table, so no write path is affected; the effect is wrong query results.

## Expected behaviour

Every write the backing host makes keeps the table's materialized index set (explicit indexes and hidden `_uc_*`) exactly in step with the data store, transactionally with the data write — the same entries `updateSecondaryIndexes` would produce for the same before/after rows, rolled back with them. A query through an index of a maintained table returns the same rows as a full scan.

Requirements and constraints for whoever designs the fix:

- Cover `applyMaintenance` (each arm already knows the before-image and after-image per row, and queues data ops through the coordinator) and `replaceContents` (both the non-replicating streaming path and the replicating diff path write committed provider batches outside the coordinator; index stores must end consistent with the committed data, including entries for rows the fill deletes).
- A partial index keeps only in-scope rows (same predicate handling as `updateSecondaryIndexes`).
- Cost: index maintenance adds per-row, per-index writes to every derivation write, as memory already pays. MV-sugar backings carry no secondary indexes, so they pay nothing.
- Prefer a class-level guard over a point fix: one shared "row changed → maintain indexes" seam used by both DML and the backing host, and a generalized test that, after a sequence of maintenance ops (upsert, delete, delete-by-prefix, replace-all, refresh), every index store equals a fresh rebuild from the data store.
- Once the host maintains index stores, the detach rebuild in `StoreModule.retireBackingForAttach` is redundant and can be removed (its `NOTE:` says so); keep its test, which then pins the host's maintenance instead.
