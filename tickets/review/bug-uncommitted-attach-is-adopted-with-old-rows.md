description: If the program crashed or closed after a stored table was turned into a materialized view but before that change was committed, the next session served the table's old rows as the view's contents; the store now recomputes the view in that case.
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # recordUncommittedAttach, sharesDerivation, dispatchSchemaChange
  - packages/quereus-store/src/common/store-module-catalog.ts       # ownsTableCatalogEntry (doc comment only)
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts          # describe "an attach whose transaction has not committed"
  - docs/mv-backing-host.md                                         # § The record of stale views, § Order of the durable writes
difficulty: medium
repro: verified
----
# A view attached in an uncommitted transaction is refilled at the next open

`StoreModule` keeps a record of views whose committed rows may lack source changes. A reopen recomputes ("refills") the views on it and serves the stored rows of the others as they are ("adopts" them). The record is written to a durable list on a provider with atomic batches, and to the clean-shutdown marker at close.

An attach (`alter table … set maintained as`, `create table … maintained as`) stages its rows in the transaction, but the store writes the view's catalog entry at once. Nothing put such a view on the record, so a session that ended before the commit left an entry over the old rows, and the next session adopted them.

## What changed

- `recordUncommittedAttach` runs on `materialized_view_added` and `materialized_view_modified`. While the module's coordinator is in a transaction, it puts the view on the record, marks it as waiting for the commit, and queues the list write. It runs before the view's catalog entry is queued, so the list is durable first.
- After a commit the name leaves by the existing rule. After a rollback the engine marks the view stale (`bug-undone-attach-leaves-derivation-live-over-old-rows`, already landed), and the existing rule keeps the name.
- Two filters avoid synced writes that protect nothing: a view stored by another module is skipped (`ownsTableCatalogEntry`), and so is a `_modified` event whose old and new objects share one `derivation` object (`sharesDerivation`), which is what a tag change produces.

## Tests added

All are in `mv-rehydrate-adopt.spec.ts`. The first four run for each of three attaches: to a plain table, to the table the statement creates, and to a view with another body.

| Test | Verifies |
| --- | --- |
| refills after a crash | atomic provider, transaction left open: the durable list names the view and a reopen serves both rows |
| refills after a clean close without an atomic provider | the marker path: `closeAll()` with the transaction open |
| refills after a rollback, whatever commits next | an unrelated later commit does not release the name |
| leaves the durable list at the commit | the list ends as `[]`, so a committed attach is still adopted |
| is on the durable list before the catalog entry of its view is stored | the order of the two writes (one case) |

## Checked with temporary code, since removed

- With `recordUncommittedAttach` disabled, the crash, clean-close and order tests fail (7). With only its early list write disabled, the order test alone fails.
- Rolling back to a savepoint and then committing leaves the name on the list, and the reopen is correct.
- Through `createIsolatedStoreModule`, attaches left open, rolled back and committed all reopen correctly, on atomic and non-atomic providers.
- Durable list writes per statement: an autocommit attach 2; a tag change 0 (2 without the `sharesDerivation` filter); `create materialized view` 0, also inside a transaction; attaching a memory table inside a transaction 0; renaming a view inside a transaction 0.

## Known gaps

- **The rollback tests pass without this change.** The engine's stale mark already covers a rollback. They pin the two packages working together, and would fail if that mark were lost.
- **Neither filter has a test.** Removing one costs synced writes and gives no wrong result. The write counts above are the only evidence.
- **A failed list write does not hold back the catalog entry.** It is logged and tried again at the next schema event, like every other write of this list. A crash before that retry could still adopt the old rows.
- "Crash" in these tests means opening a second session over the in-memory stores while the first is still open. No real storage backend was crashed.

## Validation

- `@quereus/store`: 2069 passing (2056 before, plus 13), run as three parallel shards covering all 94 spec files. Typecheck passes.
- `yarn lint` passes.
- Against the rebuilt store: `@quereus/sync` 879, `@quereus/plugin-leveldb` 89 and `@quereus/plugin-indexeddb` 179 passing.
- Store-backed SQL logic files `5x`, `41.*`, `95-*`, `06.6` and `13.*`: 104 passing. The rest of `yarn test:store` was not run.
