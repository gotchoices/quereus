description: Changing the schema inside a transaction and then rolling back used to leave materialized views holding rows the rollback removed, permanently. A schema change that saves early now saves the transaction's own rows together with the view's rows, so both always agree.
architecture: docs/invariants.md#mv-001--a-materialized-view-is-a-faster-plain-view
files:
  - packages/quereus-store/src/common/transaction.ts                # hasPendingOps, commitEarly
  - packages/quereus-store/src/common/store-module-base.ts          # beforeEarlyCommit, ddlCommitPendingOps, endUnownedTransaction
  - packages/quereus-store/src/common/store-module-index.ts         # adoptAndPersistSchema, retiredImplicitIndexNames
  - packages/quereus-store/src/common/store-module-alter.ts
  - packages/quereus-store/src/common/store-module-alter-column.ts
  - packages/quereus-store/src/common/store-module-rename.ts
  - packages/quereus-store/src/common/store-module.ts               # getBackingHost, destroy
  - packages/quereus-store/src/common/backing-host.ts               # replaceContents
  - packages/quereus-store/src/common/store-connection.ts           # commitEarly
  - packages/quereus-isolation/src/isolation-module.ts              # applyOverlaysForEarlyCommit, alterTableAndOverlays
  - packages/quereus-isolation/src/hook-policy.ts
  - packages/quereus/src/core/database-transaction.ts               # commitConnectionEarly
  - packages/quereus/src/vtab/module.ts                             # beforeEarlyCommit
  - packages/quereus/src/vtab/connection.ts                         # commitEarly
  - packages/quereus/src/vtab/test-support/connection-lifecycle-check.ts
  - packages/quereus-store/test/backing-commits-with-its-source.spec.ts
  - docs/store.md                                                   # § DDL that implicitly commits
  - docs/design-isolation-layer.md
  - docs/mv-backing-host.md
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
----
# A schema change that commits early commits source rows and view rows together

Behind `IsolationModule`, a transaction's rows are staged in per-connection overlays, while the rows derived from them for a stored materialized view go straight to the store's `TransactionCoordinator`. Most schema changes on a store table commit that coordinator in the middle of the transaction. The view's rows became durable and a rollback then removed the source rows.

```sql
begin;
insert into src values (3, 1, 1000);
alter table other add column x integer null;
rollback;
-- before: src has two rows, mv counts three, also after reopening
-- now:    src and mv both have the third row
```

## What changed

- **Hand-over.** The wrapper sets `VirtualTableModule.beforeEarlyCommit` on the module it wraps. The store awaits it before every early commit. The wrapper writes this database's staged rows into the store's tables without committing and drops the overlays, so one commit covers both. If a row cannot be written, the statement fails, the overlays are poisoned, and the transaction can only be rolled back.
- **Savepoints survive.** `TransactionCoordinator.commitEarly()` returns a `resume` function that begins the transaction again with the same number of open savepoints. A `rollback to` one of them undoes what was written after the early commit and nothing before it. This was also wrong on a bare store.
- **Nothing pending, nothing committed.** `ddlCommitPendingOps(db)` returns at once if the coordinator holds nothing, so a transaction whose rows feed no stored view still rolls back whole.
- **`replaceContents`** always asks for the hand-over, because the view's body may have read staged rows.
- **`StoreConnection.commitEarly()`** does the same for the engine's own early commits (a refresh or attach that reshapes the table).

**Behaviour that changes for users:** once a transaction has written rows that feed a stored view, a committing schema change makes everything it has staged in that module permanent. `docs/store.md` says so. `pragma ddl_transaction_policy = 'strict'` still refuses the schema change.

## Differences from the ticket's design

1. **`adoptAndPersistSchema` commits before it adopts the schema**, if the change retires a UNIQUE constraint's hidden index store. The ticket said to keep every call where it is. For `drop constraint` and `rename constraint` the call came after the catalog write, so a refused hand-over left the store without a UNIQUE the engine still had: duplicates were accepted and running the statement again failed. The call still comes after all validation. A side effect: if the catalog write itself then fails, the transaction's earlier rows are already committed, as for the statements that rewrite rows.
2. **`replaceContents` checks for duplicate rows before it commits.** A rejected `create materialized view` ("must be a set") now leaves the transaction whole. Before, it had already been committed.
3. **`endUnownedTransaction`** (`store-module-base.ts`) is new. `rename` and `drop table` take a table's connections out of the registry. If the last one goes, nobody ends the coordinator's resumed transaction. Left open, it would queue writes made outside any transaction instead of storing them.
4. **`markOpenSavepointsPreOverlay` skips a table with no covering connection under its present name.** After a rename the set would never be cleared, and would act on the savepoints of a later transaction.

## Tests added

All in `packages/quereus-store/test/backing-commits-with-its-source.spec.ts`. With each part of the fix switched off in turn, the tests named for it failed.

| Test | Verifies | Fails without |
|---|---|---|
| makes the source rows durable with the view rows, so a rollback leaves both | the reproduction, live and after reopening | hand-over |
| keeps an earlier savepoint usable for what is written afterwards (wrapped, bare) | `rollback to` across a schema change | `resume`; wrapped also the hand-over |
| covers a view created over rows that are only staged | `create materialized view`, then `rollback`; nothing left open | hand-over |
| keeps a staged deletion whose key the schema change folds into a staged row | re-key with a deletion marker | putting the markers back |
| applies nothing when the staged rows cannot be written | the statement and the commit are refused, the rollback is clean, the UNIQUE is still enforced and the statement can be run again | hand-over; poisoning |
| leaves nothing open for the next transaction when a rename removes the last connection | `endUnownedTransaction` | that method |

A trap when adding to them: the optimizer answers `select id from src` from a view that holds `id`, which compares the view with itself. Read a source column the view does not have.

## Validation

- Suites, all passing: isolation 491, store 2149, engine 11528, engine against the store (`yarn test:store`) 11521, sync 879, sync-client 118, sync-coordinator 141, leveldb 89, indexeddb 179, react-native-leveldb 89, nativescript-sqlite 78, bundle 14, plugin-loader 119, sample-plugins 34, vscode 31, quoomb-cli 64, quoomb-web 68. `yarn typecheck`, `yarn lint` and `yarn docs:check` are clean. `yarn bench:gate` and the strict-mode legs of `yarn check` were not run.
- A temporary matrix of 336 cases, since deleted: wrapped and bare, provider with and without an atomic batch, 12 schema changes, 7 endings. All pass; 72 fail with the hand-over switched off. It checked source against view, the state after reopening, and that no transaction was left open.
- Temporary cases for refresh (in place and reshaping), 64 combinations of re-key and deletion, and a failed hand-over under six schema changes. All pass.

## Known gaps

- **A view over a table in another module** is still committed ahead of its source, and a rollback leaves it wrong until a refresh or reopen. The store cannot reach those rows. Reproduced and filed as `bug-a-stored-view-over-another-modules-table-keeps-rolled-back-rows`.
- **An older fault found on the way, not changed here:** writes queued for a table or view that is then dropped in the same transaction reach the next table of that name. Reproduced on LevelDB and filed as `bug-rows-written-before-a-drop-appear-in-the-next-table-of-that-name`.
- **If the coordinator's commit itself fails** after the overlays were handed over, the transaction's earlier rows are lost while the transaction stays open. By reading, a bare store behaves the same. Not tested.
- **Two wrappers over one store module:** the last one created replaces the other's hook. Nothing in the tree does this.
- The rule that another database's overlays on the same wrapper are left alone was checked by reading only.
- **An early commit skips the engine's commit work** (found in review): see below.

## Review findings

**Read:** the whole implement diff; `applyOverlaysForEarlyCommit`, `overlaysToFlush`, `markOpenSavepointsPreOverlay`, `alterTableAndOverlays`, `adoptRename`, `destroy`, `flush.ts` and the marker functions in `alter-migration.ts`; `TransactionCoordinator`; the index, alter, rename and drop paths of the store module; `commitConnectionEarly`; every document the diff touches.

**Run:** temporary probe specs, since deleted, each on a bare store and behind the wrapper: renaming a column under a partial or partial unique index, `create index` taking over a UNIQUE and `drop index` giving it back, a source renamed twice with savepoints, adding and dropping columns of the source itself with nested savepoints, a view created after an insert that was undone, constraint rename, retype, `set not null`, dropping an unrelated table, two databases on one module, change events, assertions, a deferred foreign key. Source and view agreed in every case with one database, and no transaction was left open.

**The three places flagged for a close look:** no fault found.
- Savepoints: all depths open at the hand-over are older than the next overlay, and the rename case is right with the connection check.
- `withheldMarkers`: taken out of the map before they are put back, so once at most, and forgotten once the re-key lands.
- `adoptAndPersistSchema`: the early commit runs before the schema swap. For `rename column` it would run after the shared index predicates are rewritten, which would break the hand-over, but `rename column` never retires an index store. Parked as a `NOTE:` on `adoptAndPersistSchema`.

**Major, filed:** `bug-rows-a-schema-change-saves-early-skip-the-checks-and-announcements-of-a-commit` (backlog). The engine does not know about an early commit. Rows that violate an assertion or a deferred foreign key stay saved although `commit` reports the violation, and rows saved early and followed by a `rollback` are reported to neither `onDataChange` nor `onTransactionCommit`, which sync records from. Reproduced on both. A bare store always did this. Behind the wrapper it is new with this ticket, because such rows used to be rolled back (leaving the view wrong). `docs/store.md` now states the present behaviour.

**Minor, fixed here:**
- `docs/store.md` listed `rename column` among the statements that commit, and also among those that do not. The second is right. The store README and a comment in `store-module-index.ts` made the same claim.
- `docs/store.md` said another database's staged rows are left alone, but not that the view rows derived from them are committed. An ordinary insert by the first database does the same, and the module already warns that it assumes one `Database`, so this got a sentence and no ticket.
- A test in `alter-table.spec.ts` still described the savepoint stack as cleared and accepted two or more rows. It now checks all three. A comment in `transaction.spec.ts` was out of date in the same way.
- An overlong comment line in `isolation-module.ts`.

**Tests:** the implementer's tests each cover a separate behaviour and none was cut. None was added, since no fault was found in the changed code.

**Not covered, by choice:** the coordinator's own commit failing after the hand-over stays as described under Known gaps. No type-safety, resource or performance problem found: the hand-over does the same work the commit would do later. `isolation-module.ts` is about 2,560 lines (`wc -l`); `debt-oversized-source-files` already covers large files.

**Validation after the review edits:** build, `yarn lint`, `yarn docs:check` and the typecheck of store and isolation are clean. Tests pass: store 2149, isolation 491, engine 11528, engine against the store 11521, sync 879, sync-client 118, sync-coordinator 141, leveldb 89, indexeddb 179. The other packages were not run again; only comments, documents and two tests changed.
