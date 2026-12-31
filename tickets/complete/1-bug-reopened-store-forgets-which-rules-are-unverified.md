description: A stored database now remembers, across closing and reopening, which of its rules its rows are not known to satisfy. Before, it trusted every rule again and queries could silently leave out rows that had no parent.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/constraint-verification-record.ts
  - packages/quereus-store/src/common/store-module-catalog.ts
  - packages/quereus-store/src/common/store-module-schema-sync.ts
  - packages/quereus-store/src/common/store-module.ts
  - packages/quereus-store/src/common/store-table-base.ts
  - packages/quereus/src/schema/manager.ts
  - packages/quereus-store/test/constraint-verification-persistence.spec.ts
  - docs/store-catalog-persistence.md, docs/module-capabilities.md
----
# The store saves which constraints are unverified

The engine marks a foreign key, CHECK or NOT NULL *unverified* when the stored rows are not known to satisfy it. The store saves those marks in one catalog entry, `\x00meta\x00constraint_verification`, and puts them back when tables are loaded or declared again. No row is stored before the mark it needs. The design is in `docs/store-catalog-persistence.md` § Unverified constraints.

Follow-up tickets already on the board: `store-saves-doubt-before-a-schema-change-writes`, `loaded-foreign-key-without-its-parent-is-unverified`, `detached-table-keeps-its-not-null-doubt`. Two questions wait in `tickets/blocked/`: how a constraint is verified again, and whether databases written before this entry should be trusted.

## Review findings

**Fixed in this pass**

- *A statement reported an error although its row stayed pending.* The implementer had flagged this from reading the code, and a run confirmed it. Inside an explicit transaction, when the entry could not be written, `insert` failed with "Could not save which constraints …", yet the row stayed in the transaction. A caller who retried the insert, or committed anyway, was misled. `StoreModuleCatalog.whenSchemaPersisted` now leaves an explicit transaction to its commit, which tries again and stores no row if it fails. One test added; also run by hand behind the isolation wrapper. The docs section says who reports the failure.
- *The error at the end of a schema change did not say that the change is in effect*, which the contract of `VirtualTableModule.whenSchemaPersisted` asks for. It does now.

**Tripwire, recorded as a `NOTE:` in `whenSchemaPersisted`**

- A transaction that only changes the schema, or is rolled back, leaves a failed save in the log until the next stored row, schema change or close.

**Checked, nothing found**

- *Order of writes*, by reading: added doubt is queued ahead of the event's catalog writes and removed doubt behind them; the retry in `whenSaved` cannot overwrite a later text; no `persistQueue` task awaits `whenVerificationSaved`, so it cannot wait for itself.
- *Every path that stores new rows*, by reading: the coordinator's commit, writes outside a transaction, `applyExternalRowChanges` and the backing host's `replaceContents` all wait for the save.
- *Refills*, by reading: the scan before `markRefilledRulesVerified` covers the whole contents, not only the changed rows, and foreign keys are cleared only while `foreign_keys` is on.
- *Behaviour*, with a throwaway script over the in-memory provider: tables declared again without a rehydrate; drop and create again; parent dropped with `foreign_keys` off; a key added with it off, then its column and the constraint renamed; an ALTER inside a transaction with unchecked rows; a key verified again and the table then altered (the doubt does not come back); a maintained table with an orphan, before and after its source is corrected.
- *Generated constraint names*: the saved DDL writes them out, so a recorded name still means the same constraint after an earlier one was dropped.
- *Tests*: each covers a separate behaviour and none mocks an owned module. None cut.
- *Docs*: the sections the change touches match the code, and no other page still says that the state is not saved.

**Seen, no ticket**

- `store-module-schema-sync.ts` has 1,401 lines (the implementer's `wc -l`). The new format and state already have a file of their own, and what was added is event wiring that belongs to this layer.
- The gaps the implementer listed are either in the tickets above or need two failures at once. No new ticket was filed.

## Validation

All pass after the fix: store (2,234), isolation (512), LevelDB (89), IndexedDB (202), React Native LevelDB (89), NativeScript (78), bundle (14), sync (902), sync-client (119), sync-coordinator (166), the engine suite (11,869) and the engine's logic tests in store mode (11,862); also the store's typecheck, `yarn lint` and `docs:check`. After those runs only a code comment changed.

Not run: `bench:gate` (the fix adds no store operation), the quoomb-web suite, and the strict variants `test:fork-strict`, `test:context-strict`, `test:repr-strict` and `test:columns-strict`.
