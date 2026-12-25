description: If the program crashed or closed after a stored table was turned into a materialized view but before that change was committed, the next session served the table's old rows as the view's contents; the store now recomputes the view in that case.
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # recordUncommittedAttach, persistAwaitingMvsFirst, sharesDerivation
  - packages/quereus-store/src/common/transaction.ts                # TransactionCallbacks.beforeWrite
  - packages/quereus-store/src/common/store-module-catalog.ts       # ownsTableCatalogEntry (doc comment only)
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts          # describe "an attach whose transaction has not committed"
  - docs/mv-backing-host.md                                         # § The record of stale views, § Order of the durable writes
----
# A view attached in an uncommitted transaction is refilled at the next open

An attach (`alter table … set maintained as`, `create table … maintained as`) stages its rows in the transaction, but the store writes the view's catalog entry at once. `StoreModule` now puts the view on its record of stale views while the attach is uncommitted, so a session that ends before the commit leaves a view that the next open recomputes instead of serving as stored.

The durable writes of an attach happen in this order: the list naming the view, then the view's catalog entry and the rows, then the list without the view once the commit is done.

## Review findings

**Checked:** the implement diff before its summary; every place that announces `materialized_view_added` or `_modified` (attach, adopt, create, rename, rename propagation, tag change); detach and re-attach in one transaction; rollback; failed commits; the isolation wrapper, whose backing writes go straight to the store's coordinator; source hygiene and the docs. Temporary code reopened the store from a copy taken after every durable write, for attaches to a plain table and to a view with another body, in autocommit and in a transaction, with and without catalog writes already queued. It was removed afterwards.

**Found and fixed here**

- **The new rows could be stored before the list named the view.** The list write waits in a queue behind the catalog writes of earlier statements, and the commit did not wait for that queue. A crash in between left the new body's rows under the view's old definition, with an empty list, so the next session served them as correct. Reproduced by re-attaching a view just after five `create view` statements. The coordinator now awaits an optional `beforeWrite` callback before it writes a batch, and the store uses it to drain the queue while any view is waiting for a commit. Other commits do not wait. One test covers it and fails without the fix. The order is documented in `docs/mv-backing-host.md`.
- **Tests:** the rollback test ran for three kinds of attach although the engine's stale mark, tested in the engine, is what covers a rollback. It now runs once.

**Found, already owned by another ticket**

- An attach that also changes a column's type or collation commits its rows before it announces the view, so neither order holds for it. `bug-store-change-cut-short-is-trusted-at-reopen` (backlog) lists this case. A note there points to the new callback.
- A failed list write is logged and does not stop the catalog entry or the commit. The same ticket covers failed catalog writes in general.

**Tripwire:** a queued catalog task that commits on the coordinator would now wait for itself. None does today. Recorded as a `NOTE:` at `persistAwaitingMvsFirst`.

**No findings:** failed commits (the name stays on the list and the reopen is correct, in autocommit and in a transaction); resource cleanup (the new callback lives as long as the coordinator); type safety; the two filters that avoid needless writes, whose removal gives no wrong result, so a test for them is not worth its cost.

## Validation

- `@quereus/store` 2068 passing (the implementer's 2069, less two tests cut, plus one added). Typecheck, build and `yarn lint` pass.
- Against the rebuilt store: `@quereus/isolation` 489, `@quereus/sync` 879, `@quereus/plugin-leveldb` 89, `@quereus/plugin-indexeddb` 179 passing.
- `yarn test:store`: 11511 passing. An earlier run, sharing the machine with lint and the suites above, stopped when `01.9-query-expr-dml.sqllogic` exceeded its 30 s timeout. That file holds no materialized view, so the new wait does not run in it, and it passed alone three times and in the full second run. Reported in `tickets/.pre-existing-error.md`.
- "Crash" here means reopening a copy of the in-memory stores. No real storage backend was crashed.
