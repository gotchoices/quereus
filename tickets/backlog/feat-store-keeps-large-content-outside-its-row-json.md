description: The engine's own persistent storage writes a whole row as one piece of text, with any binary value encoded inside it, so a table holding photos or video reads and writes every byte of them whenever a row is touched. Let that storage keep large content outside the row, stored and read in pieces, the way the engine's content-store contract describes.
prereq: content-store-for-memory-tables
tradeoffs: Applications that need this today can use a storage plugin that already has it, and doing it here means a chunk format, reference counting across crashes and a reclamation pass in every key-value backend, which is a large amount of durable-format surface to own for a need no user of this storage has reported.
architecture: docs/module-authoring.md
files:
  - packages/quereus-store/src/common/serialization.ts                  # serializeRow (l.73): a row is JSON, a binary value is {"$blob": base64} inside it
  - packages/quereus-store/src/common/kv-store.ts                       # KVStore (l.134): get and put take and return a whole value; no ranged or streamed read
  - packages/quereus-store/src/common/store-module.ts                   # StoreModule: would gain getContentStore
  - packages/quereus-store/src/common/isolated-store.ts                 # createIsolatedStoreModule (l.79): the store behind the isolation wrapper, which forwards getContentStore
  - packages/quereus-store/src/common/store-module-schema-rewrite.ts    # reconcilePkCollations (l.41): gives an implicit-collation text primary key the store's NOCASE default
  - packages/quereus/src/vtab/content-store.ts                          # the ContentStore interface
  - packages/quereus/src/vtab/test-support/content-store-conformance.ts # the suite a store must pass
  - docs/store.md                                                       # the store's document (11,249 words on 2026-12-11, cap 12,000)
  - docs/module-content-store.md                                        # the contract
----

# The persistent store keeps large content outside its row JSON

## The problem

`@quereus/store` is the engine's persistent storage module. It keeps each row as one value in a key-value backend (LevelDB, IndexedDB, and the React Native and NativeScript backends). The value is JSON, and a binary column is written into that JSON as base64 (`serializeRow`, `packages/quereus-store/src/common/serialization.ts:73`). So:

- A binary value takes a third more space than its bytes.
- Reading any column of a row decodes the whole row, binary values included.
- Updating any column of a row re-encodes and rewrites the binary values.
- The backend interface reads and writes whole values (`KVStore.get` and `put`, `packages/quereus-store/src/common/kv-store.ts:134`), so there is no way to read part of a value or to write one without holding all of it in memory.

GitHub issue #40 reported this cost on another storage module. It applies here unchanged.

## What is wanted

The engine now has a contract for this (see `docs/module-content-store.md`): a column whose type is marked as a *reference type* holds a short text reference; the bytes are kept by the table's *content store*, which the storage module provides, and a host program stores and reads them as a stream through `put`, `stat` and `read`. The memory module gets a store first (`content-store-for-memory-tables`), which settles the reference format, the hash, and how a built-in module learns which content committed rows reference. This ticket is the same for the persistent store:

- `StoreModule` provides a content store for its tables, so a reference column can be declared on a store-backed table.
- Content is kept in the key-value backend in pieces small enough that `put` holds a bounded amount of memory and `read` can serve a byte range without reading the rest.
- Content is durable when `put` resolves and survives a restart.
- Content that no committed row references is reclaimed after the holding period, including content from a `put` that was interrupted by a crash.
- The store passes `runContentStoreConformance`, including the `reopen` and `damage` cases, on every backend.
- Rows with ordinary `blob` columns are unchanged. This ticket does not move inline `blob` values out of the row; the contract's rule is that reading by reference is a property of the column's type, never of a value's size.

## Things the plan will have to deal with

- **The backends differ.** LevelDB has ordered keys and atomic batches; IndexedDB has transactions that close when the event loop turns; the mobile backends have their own limits. A piece size and key layout that suit all of them, and whether the content of one database lives in its own key-value store or beside the rows.
- **Counting references across a crash.** A commit that adds or removes a reference and the bookkeeping that records it must be applied together or be recoverable, on backends whose stores do not share one atomic commit (see `AtomicBatch` in `kv-store.ts`).
- **The primary-key collation default.** The store gives a text primary-key column with no declared collation its NOCASE default (`reconcilePkCollations`, `packages/quereus-store/src/common/store-module-schema-rewrite.ts:41`), and it applies that to types marked `isTextual`. A reference whose format is case-sensitive, used as a primary key, must not be compared without regard to case. The contract document tells authors of reference types to set `supportedCollations: []` and leave `isTextual` unset; check that this is enough here, and test a table keyed by a reference.
- **The isolation wrapper.** The store is normally used behind `IsolationModule` (`createIsolatedStoreModule`), which forwards `getContentStore` and shows the store a row only at commit. Design and test against that composition, not the bare module.
- **Existing databases.** A database written before this change has no content area. It must open, and a reference column must be addable to it.
- **`docs/store.md` is 751 words under its cap.** The new material probably needs its own topic document.

## Out of scope

Sync (`feat-sync-sends-references-and-fetches-content-separately`). Fetching content from another machine: this store answers only `here` or `unknown`.
