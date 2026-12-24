description: If the program crashes or closes after a stored table is turned into a materialized view but before that change is committed, the next session treats the table's old rows as the view's contents and serves wrong results.
prereq: bug-uncommitted-refresh-clears-durable-stale-entry
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts          # dispatchSchemaChange (materialized_view_added / _modified), updateStaleMvRecord
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts         # attachMaintainedDerivation: rows are staged, the events fire at ~1730
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts                 # openLagging / expectReopenServesBothRows helpers
  - docs/mv-backing-host.md
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# A view attached in an uncommitted transaction is adopted over its old rows

`StoreModule` keeps a record of views whose committed rows may lack source changes, and a reopen adopts the stored rows of any view not on it. A name enters the record when the view is stale, marked behind, or could not be imported. A view that has just been attached is none of these, yet its rows are still uncommitted: `alter table … set maintained as` and `create table … maintained as` stage them in the transaction, while the store writes the view's catalog entry immediately, outside it.

## Reproductions (2026-12-24, in-memory providers as in `mv-rehydrate-adopt.spec.ts`)

`src` is a store table holding ids 1 and 2. Each case runs the statements, abandons or closes the module, reopens over the same stores and runs `rehydrateCatalog`, which reports no errors and leaves `m` maintained. The body yields 1, 2 in all of them.

- `m` is a plain store table holding id 1, then `begin; alter table m set maintained as select id, v from src`. After a crash on an atomic provider, `m` returns 1. After `closeAll()` it returns 1 on both provider kinds. A crash on a non-atomic provider is correct, because there is no marker and the view is recomputed.
- `begin; create table m (id integer primary key, v integer) using store maintained as select id, v from src`, crash, atomic: `m` is empty.
- `m` is `create materialized view m using store as select id, v from src where id < 2`, then `begin; alter table m set maintained as select id, v from src`, crash, atomic: `m` returns 1.

`create materialized view` is not affected, since its fill commits at once, and neither is an attach that has committed. In autocommit the same order leaves a window between the catalog write and the commit; that was not tested.

## Expected

Until the rows an attach staged are committed, a reopen recomputes the view.

The record already has what this needs: a name that waits for the coordinator's next commit (`staleMvsAwaitingCommit`). An attach event arriving while the coordinator is in a transaction could put the name in the record and in the waiting set together. Two things to settle:

- The name must be durable no later than the view's catalog entry. Both go through `persistQueue`, but the entry is queued first.
- After a rollback the derivation stays attached with its flags clear, which is the separate defect `bug-undone-attach-leaves-derivation-live-over-old-rows` (backlog). The waiting name would then be released by the next unrelated commit, although the rows never arrived. That ticket's remedy, marking the view stale when the attach is undone, also fixes this, so consider the two together.
