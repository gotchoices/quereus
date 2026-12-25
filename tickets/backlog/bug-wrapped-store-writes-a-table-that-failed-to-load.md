description: If a stored table fails to load because the app forgot to register a custom sort order, the table can still be written to, but its indexes are no longer updated, so later searches miss rows and duplicates are accepted.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # rehydrateCatalog: evicts the table after a failed index reconcile
  - packages/quereus-isolation/src/isolation-module.ts              # underlyingTables keeps the evicted instance
difficulty: medium
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: The reopen does report the missing collation, so a host that checks the error list and stops is safe.
----
# The isolation wrapper keeps using a table the store has evicted

When `rehydrateCatalog` cannot reconcile a table's indexes, for example because a collation is not registered, `StoreModule` records an error and evicts the table, so that using it fails. `IsolationModule` keeps its own map of connected tables (`underlyingTables`) and is not told. Its copy of the table is still writable, but no index of it is maintained.

## Reproduction (2026-12-24, in-memory providers, commits 0bf6ea84c and f3ed2e78f, and tag v6.4.0)

1. With a custom collation `CI` registered, create a store table with a UNIQUE column that uses it, insert a row, and close.
2. Reopen behind `IsolationModule` without registering `CI`. `rehydrateCatalog` reports "no such collation sequence: CI". Inserting `(2, 'two')` succeeds.
3. Close, and reopen with `CI` registered. There are no errors, and inserting `'TWO'` is accepted as a duplicate.

Every index of the table is affected, including a plain integer one: a lookup of a value inserted in step 2 returns nothing, while a scan finds it.

On a bare `StoreModule`, the insert in step 2 is refused with the same message as the reopen.

## Expected

Behind the wrapper, a table that failed to load refuses reads and writes, as it does on a bare store. Preferably an eviction in the underlying module always reaches the wrapper, so that this also holds for the other reasons the store drops a table instance.
