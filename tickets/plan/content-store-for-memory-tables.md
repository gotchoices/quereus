description: An application that keeps large content, such as photos, outside its table rows can only do so when a storage plugin that supports it is loaded, so its tests and any purely in-memory use cannot run on the engine alone. Give the built-in in-memory tables a content store of their own.
prereq: content-store-contract-and-table-routing, reference-column-refused-without-a-content-store, content-store-conformance-suite, content-reference-type-is-named-by-the-engine-or-the-module
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/memory/module.ts                      # MemoryTableModule: gains getContentStore; getBackingHost (l.551) is the nearest existing per-table service
  - packages/quereus/src/vtab/memory/layer/manager.ts               # where a commit publishes a table's committed rows (commitTransaction), relevant to tracking references
  - packages/quereus/src/vtab/content-store.ts                      # the interface and the two range helpers (from the contract ticket)
  - packages/quereus/src/vtab/test-support/content-store-conformance.ts  # the suite this store must pass
  - packages/quereus/test/vtab/_reference-content-store.ts          # the test double the suite's own spec uses today
  - packages/quereus/test/content-reference-column-gate.spec.ts     # its fixture modules were written so this change does not break them
  - packages/quereus/src/util/hash.ts                               # the engine's only hash (FNV-1a over a string)
  - packages/quereus/src/core/database.ts                           # each Database registers its own MemoryTableModule (l.280)
  - packages/quereus-isolation/src/isolation-module.ts              # forwards getContentStore; also uses a private MemoryTableModule for uncommitted rows (l.228)
  - docs/module-content-store.md                                    # § Current limitations says no built-in module provides a store
  - docs/memory-table.md                                            # the memory module's own document (9,907 words on 2026-12-11, cap 12,000)
  - docs/module-capabilities.md                                     # the getContentStore inventory row: memory changes from "—" to provided
difficulty: hard
----

# A content store for memory tables

## Where this comes from

The engine is gaining a standard way for a row to hold a short text *reference* to large *content* (a photo, a video, a document) that the table's storage module keeps outside the row. Three tickets add the engine's part: `content-store-contract-and-table-routing` (the `ContentStore` interface with `put`, `stat` and `read`; the `contentReference` flag on a column type; `VirtualTableModule.getContentStore`; `Table.getContentStore()`), `reference-column-refused-without-a-content-store` (a reference column can be declared only where the module has a store) and `content-store-conformance-suite` (a suite a store author runs). After those, the only module that provides a store is Optimystic, which is outside this repository.

This ticket is step 2 of the original plan: the built-in memory module provides a store. It comes before the persistent store module and sync (both in `backlog/`), because it is the smallest real implementation, and the questions it has to answer are the ones those two inherit.

## Use case

An application stores attachments with a module such as Optimystic in production:

```ts
const store = db.getTable(undefined, 'Attachment')!.getContentStore()!;
const { ref, size } = await store.put(fileStream);
await db.exec('insert into Attachment (Id, Name, ByteSize, Content) values (?, ?, ?, ?)', [id, name, size, ref]);
```

Its unit tests open a `Database` with no plugin, so `Attachment` is a memory table. Today the `create table` is refused (no store), or, before the refusal existed, `getContentStore()` returned `undefined`. The application has to fake the store or skip the tests. The same holds for a tool or a demo that runs entirely in memory.

## What is wanted

- `MemoryTableModule` has `getContentStore`, and returns a store for every table it holds.
- That store meets every guarantee in `docs/module-content-store.md` § What a store guarantees, and passes `runContentStoreConformance` with the `lifetime` and `transaction` hooks supplied through a real `Database` and real committed rows.
- The same host code that works against another module's store works against it, including a reference column used as a primary key, in a unique constraint and in an index.
- Content lives no longer than the module instance: nothing survives the process, and that is documented.
- It works unchanged when the memory module is the wrapped module behind the isolation wrapper (`IsolationModule` in `@quereus/isolation`), which forwards `getContentStore` and shows the wrapped module a row only when it commits.
- `docs/module-content-store.md` no longer says that no built-in module provides a store; `docs/module-capabilities.md` and `docs/memory-table.md` describe it.

## Questions the plan must settle

1. **The type name and the reference format.** These depend on the answer to `content-reference-type-is-named-by-the-engine-or-the-module`, which is why that ticket is a prerequisite. If each module names its own type (the recommended answer), decide the memory store's type name and format, where it is registered (the type registry is one per process and a second registration of a name replaces the first: `packages/quereus/src/types/registry.ts:62-121`), and what a host does to run a schema that names another module's type (for example `blobref`) on memory tables. A helper that builds the memory store's type definition under a name the host chooses is one candidate.

2. **How references are derived from bytes.** The contract requires equal bytes to give equal references and different bytes different ones. The engine has no hash that resists collisions and runs on every supported platform: `packages/quereus/src/util/hash.ts` has FNV-1a over a string, and the one SHA-256 in the repository is Node's (`packages/plugin-loader/src/node-remote.ts:154`). Candidates: a small SHA-256 written in TypeScript; the platform's `crypto.subtle` where present (check Hermes and NativeScript before relying on it; it hashes a whole buffer, not a stream, which a memory store can live with); or a fast non-cryptographic hash with a byte comparison on a match, which a store that holds every byte in memory can afford. Whatever is chosen here is likely to be reused by the persistent store.

3. **How the store knows which content committed rows reference.** The source design left this open on purpose ("decide with the first built-in store, not before"). Candidates: the module keeps a count per reference, adjusted when a commit publishes a table's rows; or reclamation scans the committed rows of every table that has a reference column and keeps what it finds. Things the answer has to handle: an update that replaces a reference, a delete, `drop table`, a rollback and a rolled-back savepoint (neither may count), two rows or two tables holding the same reference, a column added or retyped to a reference type on a table with rows, and a materialized view over a reference column held by the same module.

4. **The holding period.** Its default, how a host configures it, and how a test makes it elapse without waiting (the conformance suite's `expireHolding` hook needs this). Also when reclamation runs: on a timer, at commit, on demand, or some mix; a timer must not keep a Node process alive and must behave on every platform.

5. **The scope of one store.** `getContentStore(db, schemaName, tableName)` is asked per table. Decide whether one store serves every table of a module instance (so `insert into B select Content from A` needs no copy, and a reference is kept alive by a row in either) or each table has its own. Each `Database` registers its own `MemoryTableModule` (`packages/quereus/src/core/database.ts:280`), but a host can register one instance with several databases.

6. **Memory.** The contract's bound on working memory in `put` is about memory beyond the content itself. A memory store necessarily holds every byte. Decide whether it copies chunks in or keeps them as given (the contract forbids keeping a source's chunk object), whether there is a size limit and what error exceeding it raises, and say plainly in the docs that this store is for tests and small in-memory use.

7. **Integrity.** Whether the memory store checks stored bytes against their reference on read. If it does not, it supplies no `damage` hook and the conformance suite skips that case; say so.

8. **What happens to the test double.** `packages/quereus/test/vtab/_reference-content-store.ts` exists so the suite's own spec has something to pass and deliberately faulty variants to fail. Decide whether the suite's spec also runs against the memory store (it should), and whether the passing variant of the test double is then still needed.

9. **The stability tier.** `docs/module-content-store.md` is Experimental. `docs/stability.md` says what each tier measures. With a second implementation passing the suite, decide whether to propose Beta, and say what is still missing if not.

## Edge cases the plan should cover

- A transaction that calls `put`, inserts the reference and rolls back: the content stays for the holding period and is then reclaimed.
- A row whose reference is replaced by an update, and a row deleted: the old content is reclaimed after the holding period once no other committed row holds it.
- The same content referenced from two tables of the module, with one row deleted.
- A reference in a row whose content was never `put` to this store: accepted, and reading it ends with the not-on-this-machine error.
- A table dropped while a host still holds its store object; a database closed with reads in progress.
- The memory module behind the isolation wrapper: an uncommitted row holding a reference is in the wrapper's private table, which is itself a table of a separate `MemoryTableModule` instance (`packages/quereus-isolation/src/isolation-module.ts:228`). That instance will have `getContentStore` too. Nothing asks it for a store, and its rows must not count as references for the wrapped module's store; confirm both.
- The fixture modules in `packages/quereus/test/content-reference-column-gate.spec.ts` are built from a fixed list of a memory module's members so that they stay without a store after this change; confirm they still do.
- Platforms: browsers, Node, React Native on Hermes, NativeScript. No `Buffer`, `Blob`, `ReadableStream` or Node import.
