description: If an app exits, or closes only the database or the storage provider, right after a schema change, the change can be lost or half saved, so a new view disappears or an existing one keeps serving outdated rows.
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus-store/src/common/store-module-base.ts        # enqueuePersist, whenCatalogPersisted
  - packages/quereus-store/src/common/store-module.ts             # closeAll
  - packages/quereus/src/core/database.ts                         # close: does not reach the modules' own queues
  - packages/quoomb-cli/src/repl.ts                               # closes only the database
  - packages/quoomb-cli/src/bin/quoomb.ts                         # the same
  - packages/quoomb-web/src/worker/quereus.worker.ts              # close
  - packages/quereus-plugin-leveldb/README.md
  - packages/quereus-plugin-indexeddb/README.md
difficulty: medium
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: The store README already says to call `StoreModule.closeAll()`, any later statement makes the loss unlikely, and waiting for the write makes every schema change slower.
----
# A schema change returns before it is saved, and the usual ways to close do not wait for it

Many catalog writes are started by schema-change events and put on `StoreModule`'s `persistQueue`. The statement returns without waiting for them. Only `StoreModule.closeAll()` and `whenCatalogPersisted()` wait. `Database.close()` does not, and neither does the provider's `closeAll()`, which is the only closing call the LevelDB and IndexedDB READMEs show.

Still present on 0ce7277da (2026-12-28). Wanted for the release being prepared.

## Reproduction (2026-12-24, real LevelDB, wrapped store, one process per attempt)

`src` holds `(1,'bob'), (2,'BOB')`, and a stored view selects `id from src where v = 'bob'`. A session loads the catalog, runs `alter table src alter column v set collate nocase` and ends. The next session should find both rows.

| How the session ends | Attempts with wrong rows (commit 0bf6ea84c) |
| --- | --- |
| `db.close()`, `provider.closeAll()` | 10 of 10 |
| `provider.closeAll()` only | 10 of 10 |
| process exit without closing | 10 of 10 |
| `StoreModule.closeAll()` | 0 of 10 |
| one `select`, then either the first ending or the third | 0 of 10 |

Tag v6.4.0 gives the same result for the first and third rows. Commit f3ed2e78f gives the same for the first, third and fourth, with three attempts each. The source's new collation is saved, but the fact that the view is out of date is not. The view, and queries on `src` answered from it, stay wrong in every later session until a refresh. No error is reported. The view must filter on `v` without returning it; a view that returns `v` is recomputed correctly.

Other statements that end a session this way:

- `create view`, `alter table … set tags` and `create table` without rows are lost.
- `create materialized view` comes back as a plain table that holds its rows and no longer follows its source.

By reading only: quoomb-cli and the quoomb-web worker close the database but never the store module.

## Expected

A schema change that has returned is saved. The direct way is for the statement to wait for its own catalog writes, which would also let a failed write fail the statement instead of only logging it. Failing that, `Database.close()` could let each module finish its queue, and the plugin READMEs and the two apps should close the store module. That would leave the plain process exit uncovered.

## Related

`bug-store-change-cut-short-is-trusted-at-reopen` covers a stop in the middle of a change. Waiting here narrows that window but does not close it.
