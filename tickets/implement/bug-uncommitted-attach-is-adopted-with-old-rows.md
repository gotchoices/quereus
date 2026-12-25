description: If the program crashes or closes after a stored table is turned into a materialized view but before that change is committed, the next session treats the table's old rows as the view's contents and serves wrong results.
prereq: bug-undone-attach-leaves-derivation-live-over-old-rows
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # dispatchSchemaChange (materialized_view_added / _modified), updateStaleMvRecord, staleMvsAwaitingCommit
  - packages/quereus-store/src/common/store-module-catalog.ts       # ownsTableCatalogEntry
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts          # open / durableStaleValue / expectReopenServesBothRows / copyStores helpers
  - docs/mv-backing-host.md                                         # § The record of stale views, § Order of the durable writes
difficulty: medium
repro: verified
----
# A view attached in an uncommitted transaction is adopted over its old rows

`StoreModule` keeps a record of views whose committed rows may lack source changes (`staleMvRecord`). It is written to the durable stale list on an atomic provider and to the clean-shutdown marker at close. A reopen adopts the stored rows of any view not on it. An attach (`alter table … set maintained as`, `create table … maintained as`) stages its rows in the transaction, but the store writes the view's catalog entry at once, outside it. Until the commit, the entry describes rows that are not stored, and nothing puts the view on the record.

## Reproduced

`src` is a store table holding ids 1 and 2, and every body yields 1, 2. Rows are what `m` returns after a reopen that reports no errors.

| Uncommitted statement | crash, atomic | crash, non-atomic | `closeAll()`, either |
| --- | --- | --- | --- |
| `alter table m set maintained as select id, v from src`, `m` a plain store table holding 1 | 1 | correct | 1 |
| `create table m (…) using store maintained as select id, v from src` | none | correct | none |
| the same `alter` where `m` is `create materialized view m using store as select id, v from src where id < 2` | 1 | correct | 1 |

The results are the same when the transaction is rolled back, or rolled back to a savepoint and then committed, before the session ends. Once an attach has committed, every case is correct.

The autocommit window was tested by copying the stores after every write. No copy reopened wrongly, because in memory the commit's batch lands before the queued catalog entry. Nothing enforces that order, and the change below makes the result independent of it.

## The change

When an attach event arrives while the module's coordinator is in a transaction, put the name in `staleMvRecord` and in `staleMvsAwaitingCommit` together, and queue the list write **before** the view's catalog entry. In `dispatchSchemaChange`, the `materialized_view_added` / `_modified` arm calls something like this ahead of `refreshConnectedMaterializedView`:

```ts
private recordUncommittedAttach(mv: TableSchema): void {
	if (!this.moduleCoordinator?.isInTransaction() || !this.ownsTableCatalogEntry(mv)) return;
	const name = `${mv.schemaName}.${mv.name}`.toLowerCase();
	this.staleMvRecord.add(name);
	this.staleMvsAwaitingCommit.add(name);
	this.persistStaleMvSetIfChanged();
}
```

This settles the ticket's two open questions:

- **Durable no later than the catalog entry.** Both ride `persistQueue`, so queuing the list first is enough. The list write uses `sync`, and a crash between the two leaves a list naming a view that is not there yet or still has its earlier definition. That costs at most one refill. `persistStaleMvSetIfChanged` runs again at the end of the listener and compare-skips.
- **After a rollback.** The prerequisite ticket makes the engine mark the view stale when the attach is undone. `updateStaleMvRecord` then sees the flag, takes the name out of the waiting set and keeps it on the record, so an unrelated commit no longer releases it. Without the prerequisite this case still fails: the next commit releases the name and the reopen serves the old rows.

Two filters limit the cost, since every entry and release is a synced write:

- `ownsTableCatalogEntry` skips a view stored by another module. It has no rows here to protect.
- For `materialized_view_modified`, skip when `oldObject` and `newObject` share the same `derivation` object. A tag change keeps the object (`SchemaManager.updateMaterializedViewTags`) and touches no rows; an attach always builds a new one. Without this, an autocommit tag change cost two synced writes. Narrow with `isMaintainedTable` rather than a cast.

An autocommit attach costs two synced list writes, one to enter and one to leave at the commit. `create materialized view` costs none: its fill has committed and the coordinator is idle by the time its event fires, including inside an explicit transaction.

Rows staged through `@quereus/isolation` need nothing extra: backing writes bypass the overlay and go to the store's coordinator.

## What was run with the prototype

The change above, since removed from the tree, corrected every cell of the table and every autocommit copy. The engine's mark was simulated from the test with `_onTransactionUndo`; with it, the rollback and savepoint cases were correct too. The `@quereus/store` suite passed (2056).

## TODO

- Build the engine first (`yarn workspace @quereus/quereus run build`): the store's tests load it from `dist`, so without a build the prerequisite's change is invisible to them.
- Make the change. Update the doc comments on `staleMvsAwaitingCommit` and `updateStaleMvRecord` (a third way to enter), and the paragraph in `persistStaleMvSetIfChanged` on write order.
- Tests in `mv-rehydrate-adopt.spec.ts`, table-driven over the three statements above:
  - uncommitted, then a crash on an atomic provider: the durable list names `m`, and a reopen serves both rows;
  - uncommitted, then `closeAll()` on a non-atomic provider: a reopen serves both rows (the marker path);
  - rolled back, then an unrelated store commit, then a crash on an atomic provider: a reopen serves both rows;
  - committed: the durable list ends as `[]`.
- One test for order: at the moment the view's catalog entry is first stored, the durable list already names it. `onStoreChanged` with `copyStores` shows this.
- `docs/mv-backing-host.md`: add the attach to the "enters" bullet, extend the paragraph on waiting for the next commit, and add the list-before-entry order under *Entering* in § Order of the durable writes.
- `yarn workspace @quereus/store run test`, `yarn workspace @quereus/store run typecheck`, `yarn lint`.
