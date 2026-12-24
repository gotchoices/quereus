description: If a stored table is changed while a materialized view over it is not loaded in the program, the next session does not notice and serves the view's old rows.
prereq: bug-store-session-before-rehydrate-erases-stale-list
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # staleMvRecord, updateStaleMvRecord, seedStaleMvRecord, releaseCommittedStaleMvs
  - packages/quereus-store/src/common/store-module.ts                  # create, which opens the rows already stored under a table's name
  - packages/quereus/src/schema/manager.ts                             # removeSchema: the host-side detach
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# Writes to a source go unrecorded while a stored view over it is not loaded

`StoreModule` keeps a record of materialized views whose stored rows may lack source changes, and a reopen adopts the stored rows of any view not on it. A name enters the record from the flags on the view in the running database. A view that is in the persisted catalog but not in the running database has no flags and nothing maintains it, so a write to one of its sources leaves its rows behind without anything saying so.

## Reproductions (2026-12-24, in-memory providers as in `mv-rehydrate-adopt.spec.ts`)

Both start from a stored table `src` holding id 1 and a stored view over it that is up to date. After the steps, a new session runs `rehydrateCatalog`, which reports no errors; `src` holds 1 and 2, and the view returns only 1.

- **The source is declared again without loading the catalog.** Close cleanly. In a new session, do not call `rehydrateCatalog`; run `create table if not exists src (id integer primary key) using store`, which opens the rows already stored, then `insert into src values (2)`.
- **The view's schema is detached.** The view is `s.mv` over `main.src`. Call `db.schemaManager.removeSchema('s')`, then `insert into src values (2)`.

| Provider | Session ends with a crash | Session ends with `closeAll()` |
| --- | --- | --- |
| atomic (`beginAtomicBatch`) | old rows served | old rows served |
| non-atomic | correct: no marker, so the view is recomputed | old rows served |

These were run on the code of the prerequisite ticket, which carries over the names a session finds on disk but adds none for this case.

By reading only: on an atomic provider, adding the schema back and calling `rehydrateCatalog` again in the same session would adopt the old rows too, since the view is not on the record.

## Expected

A stored view that nothing maintained while its source changed is recomputed by the next session that loads it. A session that leaves the sources alone should not cost a view its stored rows.

## Related

`bug-uncommitted-attach-is-adopted-with-old-rows` is about the same record but another way of missing a name: there the view is loaded and its rows are uncommitted.
