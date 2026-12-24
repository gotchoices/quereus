description: The store forgets that a materialized view's saved rows are out of date before the refreshed rows are actually saved, so after a crash or an early close the next session silently serves wrong results.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # computeStaleMvSet, persistStaleMvSetIfChanged, unimportedMvs, dispatchSchemaChange, rehydrateCatalog tail
  - packages/quereus-store/src/common/store-module-base.ts             # getCoordinator, lastPersistedStaleMvs doc comment
  - packages/quereus-store/src/common/store-module.ts                  # closeAll writes the same set to the clean-shutdown marker
  - packages/quereus-store/src/common/transaction.ts                   # registerCallbacks / commit (no change expected)
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts             # atomic-commit domain block has the crash helpers
  - docs/mv-backing-host.md                                            # § Cross-module atomicity: the atomic-provider bullet and "Durability ordering (soundness)"
  - docs/view-persistence.md                                           # line ~149 describes the stale-at-close set
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# A view must stay on the stale list until its rows are committed

`StoreModule` records the names of materialized views whose stored rows may lack source changes. On a provider with atomic batches the record is the catalog entry `\x00meta\x00stale_mvs`, rewritten on engine schema-change events and at close. On any provider the clean-shutdown marker written by `closeAll` carries the same names. A reopen adopts the stored rows of a view that is not named, without recomputing them.

The names are recomputed from scratch each time by `computeStaleMvSet`, which reads the flags (`derivation.stale`, `derivation.behind.mark`) of whatever maintained tables the `Database` holds at that moment. So a view leaves the record as soon as its flag is clear or it is no longer in the in-memory catalog, and neither means that current rows are on disk.

## What was reproduced (2026-12-24, in-memory providers as in `mv-rehydrate-adopt.spec.ts`)

Setup, for both reasons a view can be on the list:

```sql
create table src (id integer primary key, v integer) using store;
insert into src values (1, 10);
create materialized view mv using store as select id from src where v <> 5;
-- either: alter table src alter column v set data type text;
-- or:     db.markMaterializedViewBehind('main', 'mv')
insert into src values (2, 20);
```

Each case then reopens over the same stores, runs `rehydrateCatalog`, and gets `select id from mv` = 1 where the body yields 1, 2. All were seen for both reasons.

- **Crash in an explicit transaction** (atomic provider): `begin; refresh materialized view mv;`, abandon the module. The durable list is already `[]`.
- **Autocommit refresh** (atomic provider): the write order is the list `[]`, then the batch with the rows, so a crash between them has the same result. The order was observed; a crash at that point was not simulated.
- **`closeAll` with the refresh still uncommitted** (atomic and non-atomic): the pending rows are discarded, and the list and the marker say `[]`.
- **`await db.close()` and then `await mod.closeAll()`, no open transaction and no refresh** (atomic and non-atomic): closing the database empties its catalog, so the set computed at close is `[]`.

By reading only: `SchemaManager.removeSchema` detaches a schema without dropping it, and the persisted entries deliberately survive. A stale view in it leaves the list through the same recompute.

## Design

Replace the recompute-from-scratch with a record of names that persists across events, on every provider (the marker needs it too). A name:

- **enters** when its maintained table is stale or behind, or when `rehydrateCatalog` could not import it. It is written at once, as now.
- **leaves** when its table is maintained and its flags are clear, and the rows that made it current are committed; or when the view is dropped or detached (`materialized_view_removed`).
- **stays** when no maintained table of that name is in the database. This covers a closed database, a detached schema and an import that failed, so the separate `unimportedMvs` field and its filter are no longer needed: `rehydrateCatalog` adds the failed names to the record.

"Committed" is the module's own `TransactionCoordinator`. A refresh stages its rows there before it clears the flag, so when the flag is found clear:

- coordinator not in a transaction: nothing is pending, the name leaves now;
- coordinator in a transaction: the name is *held*, and leaves in the coordinator's `onCommit` callback, which runs after the batch is written. Early commits (`ddlCommitPendingOps`, the refresh's reshape arm) go through the same `commit()`, so they release correctly.

A held name must be released only by a commit, never because a later recompute finds the coordinator idle. When a rollback undoes the refreshes of two views, the engine sets the flags back one at a time with an event after each, and the coordinator is already idle at the first of them; releasing there would write a list missing the second view. A view that becomes stale or behind again stops being held.

This shape was prototyped, and the whole store suite passed along with every case above:

```ts
protected computeStaleMvSet(): string[] {           // also what closeAll calls
	const pending = this.moduleCoordinator?.isInTransaction() ?? false;
	for (const mv of this.subscribedDb?.schemaManager.getAllMaintainedTables() ?? []) {
		const name = `${mv.schemaName}.${mv.name}`.toLowerCase();
		if (storedRowsMayDiffer(mv.derivation)) {
			this.listedStaleMvs.add(name);
			this.heldStaleMvs.delete(name);
		} else if (this.listedStaleMvs.has(name) && !this.heldStaleMvs.has(name)) {
			if (pending) this.heldStaleMvs.add(name);
			else this.listedStaleMvs.delete(name);
		}
	}
	return [...this.listedStaleMvs].sort();
}
```

On commit, if anything is held: remove the held names from the record, clear the held set, and call `persistStaleMvSetIfChanged()`. Do nothing otherwise, so an ordinary commit costs one size check.

Points the prototype settled:

- `persistStaleMvSetIfChanged` must update the record *before* its `atomicProvider` early return, or a non-atomic session has no record when `closeAll` runs.
- The callback must be registered once per coordinator. The prototype overrode `getCoordinator()` in `StoreModuleSchemaSync` and registered when the base call had just created one (`closeAll` clears `moduleCoordinator`, so a later one needs its own). `coordinator-callback-leak.spec.ts` compares counts against a baseline and still passed.
- `computeStaleMvSet` now changes state, so give it a name that says so.
- The existing "rename-restore conservatism" test still passes unchanged.
- The isolation wrapper needs nothing: it forwards `getBackingHost`, so backing rows go straight to this coordinator.

No engine change is needed, so `packages/quereus/src` stays as it is.

Accepted limit: a crash after the rows commit but before the shortened list is written costs one extra recompute on reopen.

## Tests

In `mv-rehydrate-adopt.spec.ts`, once per case, reusing its `open` / `reopen` helpers:

- crash with an uncommitted refresh, for stale and for behind: after reopen the view returns the body's rows. Also assert that committing instead leaves the durable list `[]`;
- autocommit refresh: the list is shortened after the batch is written (record the order from the provider);
- `closeAll` with the refresh uncommitted;
- `db.close()` before `closeAll()` with a stale view.

The last two concern the shared record, so one provider kind each is enough; use the non-atomic one for at least one of them, since it is the only path that reads the marker.

## TODO

- Add the failing tests
- Implement the record and the held names; remove `unimportedMvs`
- Release held names from the coordinator's commit callback
- Update the doc comments that describe the recompute (`onEngineSchemaChange`, `computeStaleMvSet`, `persistStaleMvSetIfChanged`, `lastPersistedStaleMvs`, `closeAll`)
- Update `docs/mv-backing-host.md`: the atomic-provider bullet, and "Durability ordering (soundness)", which today states only the entering direction. Adjust `docs/view-persistence.md` if its wording no longer fits
- Run `yarn workspace @quereus/store run test`, then `yarn workspace @quereus/store run build`, `yarn test`, and `yarn lint`
