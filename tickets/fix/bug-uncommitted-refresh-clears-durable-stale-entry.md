description: If the program crashes after refreshing an out-of-date materialized view but before that refresh is committed, the next session treats the view's old rows as current and silently serves wrong results.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # onEngineSchemaChange, persistStaleMvSetIfChanged, computeStaleMvSet, rehydrateCatalog's trustBacking
  - packages/quereus/src/runtime/emit/materialized-view.ts             # refreshMaintainedTable clears `stale` and announces before the commit
  - packages/quereus/src/core/database-materialized-views.ts           # settleBehindMark, the same for the behind mark
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts             # atomic-commit domain block has the crash helpers
  - docs/mv-backing-host.md                                            # § Cross-module atomicity, "Durability ordering (soundness)"
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# An uncommitted refresh removes the view from the durable stale set

On a storage provider with atomic batches, `StoreModule` keeps a crash-durable list (`\x00meta\x00stale_mvs`) of materialized views whose stored rows may lack source changes. On reopen it adopts the stored rows of every view not on the list, without recomputing them.

The list is rewritten, with a synced write, on every engine schema-change event. `refresh materialized view` clears the in-memory flag and sends its event inside the transaction, before commit. The shortened list therefore reaches disk while the refreshed rows are still pending. A crash before the commit leaves old rows on disk and a list that no longer names the view, so the next session adopts the old rows and maintains later writes on top of them. Nothing corrects the view until someone refreshes it.

Both reasons a view can be on the list are affected: `derivation.stale` and `derivation.behind.mark`. In an explicit transaction the window lasts until the commit; in autocommit it is the gap between the event and the commit. A rollback is not affected: undoing the refresh sets the flag again and sends another event.

## Reproduction (verified 2026-12-24, in-memory atomic provider as in `mv-rehydrate-adopt.spec.ts`)

```sql
create table src (id integer primary key, v integer) using store;
insert into src values (1, 10);
create materialized view mv using store as select id from src where v <> 5;
-- either: alter table src alter column v set data type text;   (stale, stored shape unchanged)
-- or:     db.markMaterializedViewBehind('main', 'mv')
insert into src values (2, 20);
begin;
refresh materialized view mv;
-- await mod.whenCatalogPersisted(); the durable list is now [] (it was ["main.mv"])
-- crash: abandon this module without commit or closeAll, open a new one over the same stores, rehydrateCatalog
select id from mv;    -- 1 only; the body yields 1, 2
```

Only the explicit transaction was run; the autocommit window is inferred from the code. A refresh that changes the stored shape did not reproduce it, because its rows commit early.

## Expected

A view leaves the durable list no earlier than the rows that make it current become durable. Being on the list too long is harmless (one extra recompute); being off it too early is not. Views going onto the list must still be written at once, as now.
