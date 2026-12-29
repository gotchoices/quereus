description: Changing the schema inside a transaction and then rolling back leaves materialized views holding rows the rollback removed, permanently. Save the transaction's own rows together with the view's rows when a schema change saves early, so that both always agree.
architecture: docs/invariants.md#mv-001--a-materialized-view-is-a-faster-plain-view
files:
  - packages/quereus-store/src/common/transaction.ts                # TransactionCoordinator: commit clears the savepoint stack
  - packages/quereus-store/src/common/store-module-base.ts          # ddlCommitPendingOps
  - packages/quereus-store/src/common/store-module-alter.ts         # 3 calls
  - packages/quereus-store/src/common/store-module-alter-column.ts  # 3 calls
  - packages/quereus-store/src/common/store-module-index.ts         # 2 calls
  - packages/quereus-store/src/common/store-module-rename.ts        # 1 call
  - packages/quereus-store/src/common/backing-host.ts               # replaceContents, connect
  - packages/quereus-store/src/common/store-connection.ts
  - packages/quereus-store/src/common/store-module.ts               # getBackingHost
  - packages/quereus/src/core/database-transaction.ts               # commitConnectionEarly
  - packages/quereus/src/vtab/module.ts                             # the new optional member
  - packages/quereus/src/vtab/connection.ts                         # optional commitEarly
  - packages/quereus-isolation/src/isolation-module.ts              # commitConnectionOverlays, alterTableAndOverlays
  - packages/quereus-isolation/src/hook-policy.ts                   # WRAPPER_HOOK_POLICY
  - docs/store.md                                                   # § DDL that implicitly commits
  - docs/design-isolation-layer.md                                  # § Mid-transaction rename on a store-backed table is a partial commit
  - docs/mv-backing-host.md                                         # § The record of stale views
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
----
# A schema change that commits early commits source rows and view rows together

Behind `IsolationModule`, a transaction's rows wait in a per-connection overlay until commit. The rows that view maintenance derives from them go straight into the store's `TransactionCoordinator`. Most schema changes on a store table commit that coordinator first (`ddlCommitPendingOps`), and so does the refill of a view (`StoreBackingHost.replaceContents`). The view's rows are then durable while the source rows can still be rolled back.

```sql
-- src(id, g, v) holds ids 1 and 2; mv groups src by g with a sum and a count; other is unrelated
begin;
insert into src values (3, 1, 1000);
alter table other add column x integer null;
rollback;
```

`src` holds two rows and `mv` counts three, also after closing and reopening. The same aggregate written against `src` counts three as well, because the optimizer answers it from the view.

There is a second fault in the coordinator itself: its commit clears the savepoint stack, so a write made after the schema change no longer rolls back to a savepoint opened before it. That also happens on a bare `StoreModule`.

Verified at commit 0ce7277da and tag v6.4.0. A script of 92 cases (wrapped and bare, atomic and non-atomic provider; `add column`, `drop column`, `drop index`, rename, `set data type`, dropping a UNIQUE column, `create materialized view`, refresh, a change to the source table itself; commit, rollback, `rollback to`, savepoints before and after, a multi-row insert that fails partway, delete with update) found 26 wrong before. With the design below built in a scratch copy it found none, live and after reopening, and the isolation suite passed.

## Design

Before the store commits early, the wrapper hands it the transaction's staged rows, so that source rows and view rows are committed together. The wrapped store then behaves as the bare store already does and as `docs/store.md` documents.

**Coordinator.** `commitEarly()` commits what is pending and returns a function `resume`. Calling it begins the transaction again with the same number of open savepoints, each marking an empty log: rolling back to one of them undoes what was written after the early commit and nothing before it. `hasPendingOps()` reports whether anything is queued.

**`ddlCommitPendingOps(db)`** returns at once when nothing is pending. That keeps today's behaviour for a transaction whose rows feed no view: its staged rows still roll back. Otherwise it awaits the wrapper's callback, then `(await commitEarly())()`.

**The wrapper's callback.** An optional member on `VirtualTableModule`, `beforeEarlyCommit?: (db) => Promise<void>`, which the wrapper sets on the module it wraps. `WRAPPER_HOOK_POLICY` lists it as `'hidden'`, because the wrapper sets it on the wrapped module and does not have it itself. The callback:

1. refuses if one of this database's overlays is poisoned, before it changes anything;
2. applies each of this database's overlays to its underlying table with `applyOverlayToUnderlying`, without committing;
3. releases and removes those overlays, and sets `preOverlaySavepoints` for each table to every savepoint depth now active (`getActiveSavepointDepth()`), so that a later rollback to one of them discards the overlay started after this point.

**`replaceContents`** always awaits the callback, even with nothing pending, because the body of a `create materialized view` may have read rows that are only staged. Then `commitEarly`, then its own direct writes and events, then `resume` in a `finally`. Resuming earlier queued its events behind the transaction and broke two tests in `backing-host.spec.ts`.

**`StoreConnection.commitEarly()`** awaits the callback and commits the coordinator. `TransactionManager.commitConnectionEarly` calls it when a connection has one and `commit()` otherwise. The engine then joins the connection again and replays the savepoints itself.

**`alterTableAndOverlays`.** Two adjustments, both needed:

- After the underlying `alterTable`, if the issuing connection's overlay was released in the meantime, skip its migration.
- A re-key of the primary key takes collapsed deletion markers out of the overlay before the underlying change and puts them back only on failure. The callback must put them back first (`reinsertPkRekeyMarkers`), once, or the deletions are lost. `delete 'a'; insert 'A'; alter column … set collate nocase` on the key is the case.

**Behaviour that changes.** When a transaction has written rows that feed a store-hosted view, a schema change in it now makes those rows permanent, and a later `rollback` does not remove them. Before, the rollback removed the source rows and left the view wrong. `pragma ddl_transaction_policy = 'strict'` still refuses such a schema change, for applications that want that.

Alternatives rejected: refusing the schema change with `BUSY`, which could break applications that rely on the permissive default; and buffering schema changes with the transaction, which is `feat-transactional-ddl-native-backends` and much larger.

## Edge cases & interactions

- **A schema change that is rejected** before it commits leaves the transaction whole. The validations already run before `ddlCommitPendingOps`; keep every call where it is. `drop index` updates the table's cached schema before it commits, so check that a refusal by the callback puts it back.
- **A poisoned overlay** makes the schema change fail with the overlay's own error, with nothing applied. By inspection.
- **Another database on the same wrapper.** Only overlays whose key has this database's prefix are applied. The coordinator is shared, so its pending rows for the other database are committed as today.
- **`alter primary key` on a table with staged rows of its own** is still refused with `BUSY` by the existing check.
- **`IssuerRowSources`** read the overlay. They are read before the flush; verify that no arm reads one after `ddlCommitPendingOps`.
- **Failure inside `applyOverlayToUnderlying`.** The rows are in the coordinator and the overlay still exists, so a commit after it would apply them twice. Let the error fail the statement and mark the overlay poisoned, so that the transaction can only be rolled back.
- **A statement that fails after its schema change committed** behaves as `docs/store.md` says: what came before stays.
- **The record of stale views.** A refresh followed by a schema change releases the view's name from the record. That is now right, because the source rows the refresh read are committed with it. The case in `docs/mv-backing-host.md` that starts "One case is not covered" is covered by this change.
- **`rehydrateCatalog` inside a transaction** recomputes views through `replaceContents` and gets the same treatment.
- **View created over the transaction's rows, then `rollback`**, with and without a savepoint, followed by a write in autocommit: source and view agree and no coordinator transaction is left open. Checked in the scratch copy.
- **Memory-hosted views** do not go through the coordinator and are not affected.
- **`create index` and `create table`** do not commit early and are not affected.

## Tests

- In the isolation package or in `packages/quereus-store/test/isolated-store.spec.ts`: the reproduction above, live and after reopening; the same with `rollback to` a savepoint opened before the schema change; `create materialized view` over staged rows, then `rollback`; and the re-key with a deletion marker.
- In the store package, on a bare `StoreModule`: a savepoint, a schema change, a write, `rollback to` the savepoint: the write is gone from source and view.

## TODO

- Add `commitEarly` and `hasPendingOps` to the coordinator and use them in `ddlCommitPendingOps`, passing `db` from its nine callers.
- Add `beforeEarlyCommit` to the module interface, the policy table and `IsolationModule`.
- Use it in `replaceContents` and in `StoreConnection.commitEarly`, and call that from `commitConnectionEarly`.
- Adjust `alterTableAndOverlays`.
- Add the tests.
- Docs: in `docs/store.md` correct "the wrapper stages everything pending, so the store holds nothing else", and say what becomes permanent and when; rewrite the last paragraph of the rename section in `docs/design-isolation-layer.md`; remove the uncovered case from `docs/mv-backing-host.md`; correct the savepoint caveat in `packages/quereus-store/README.md`, which says that a DDL commit clears the savepoint stack.
