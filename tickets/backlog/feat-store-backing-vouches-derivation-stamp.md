description: Let the persistent store module record, per maintained table, that its stored rows are current, so a store opened without a clean-shutdown record can still reuse each such table's rows instead of recomputing them.
prereq: maintained-table-create-adopts-vouched-backing
architecture: docs/mv-backing-host.md
files:
  - packages/quereus-store/src/common/backing-host.ts (`StoreBackingHost`)
  - packages/quereus-store/src/common/store-module-schema-sync.ts (`rehydrateCatalog` — the clean-shutdown / durable stale-set trust basis)
  - packages/quereus/src/schema/manager.ts (`tryAdoptPreExistingBacking` — would consult the stamp per entry)
tradeoffs: The store already adopts after a clean close, and after a crash on atomic providers, so this only helps a non-atomic provider after a crash; the extra per-commit stamp bookkeeping may cost more than the rare refill it saves.
----
The engine now computes a derivation stamp for a maintained table and lets a backing host store it (`readDerivationStamp` / `stageDerivationStamp`, see docs/mv-backing-host.md § Derivation stamp). The store module does not implement them: it trusts stored backings at reopen through its catalog import (`trustBackings`), based on a clean-shutdown marker (non-atomic providers) or its durable stale-MV set (atomic providers).

Implementing the two methods in `StoreBackingHost` — and having catalog import accept a matching stamp as a per-table trust basis — would let a non-atomic store adopt a table whose stamp still matches after a crash, and would let a store-hosted `create table … maintained as` declared without a catalog adopt on create. The host obligations (void at the commit of any write to a source while the table's maintenance is not live; no torn commit between sources and backing) would have to be met by the store's module-wide coordinator, which for a non-atomic provider means voiding the stamp durably before source writes become durable.

Expected behaviour: with the store implementing the stamp, a reopen after a crash on a non-atomic provider adopts each maintained table whose stamp matches and refills the rest; behaviour on atomic providers and after a clean close is unchanged.

**The engine's edition.** After `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed`, the clean-shutdown marker and the saved set of stale views carry `BUILTIN_SEMANTICS_EDITION`, and a store whose number is another one fills every view again. A stamp contains the same number. When catalog import accepts a stamp as a reason to trust one table, that must not go around the check of the store's number: a stamp decides for its table, and a table without a matching stamp still needs both the entry and its edition.
