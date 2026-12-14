description: An application that keeps photos or documents outside its table rows can only do so when a storage plugin that supports it is loaded, so its tests and any purely in-memory use cannot run on the engine alone. Give the engine's built-in in-memory tables somewhere to keep that content themselves.
prereq: sha256-for-content-addressing
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/vtab/memory/content-store.ts                    # new: MemoryContentStore, the reference format, the liveness scan
  - packages/quereus/src/vtab/memory/module.ts                           # MemoryTableModule: the constructor option, getContentStore (getBackingHost at l.632 is the nearest existing per-table service)
  - packages/quereus/src/vtab/memory/layer/manager.ts                    # currentCommittedLayer (l.519) is what the liveness scan reads; commitTransaction (l.572) publishes it by one assignment
  - packages/quereus/src/vtab/memory/layer/scan-layer.ts                 # scanLayer (l.386): the synchronous walk of a layer's rows
  - packages/quereus/src/vtab/memory/layer/interface.ts                  # the Layer interface the scan needs
  - packages/quereus/src/vtab/content-store.ts                           # the interface and the two range helpers
  - packages/quereus/src/util/sha256.ts                                  # from the prereq ticket
  - packages/quereus/src/util/hash.ts                                    # toBase64Url, which the reference format uses
  - packages/quereus/src/index.ts                                        # export the store's options type and the reference helper
  - packages/quereus/test/vtab/memory-content-store.spec.ts              # new: the conformance run and the rules the suite cannot reach
  - packages/quereus-isolation/test/content-store-forward.spec.ts        # new: the same rules behind the isolation wrapper
  - packages/quereus-isolation/src/isolation-module.ts                   # forwards getContentStore (l.375); its overlay is a private MemoryTableModule (l.228)
  - packages/quereus/test/content-reference-column-gate.spec.ts          # its fixture modules were written so this change does not break them
  - packages/quereus/test/core/content-store-conformance.spec.ts         # the suite's own spec, over the test double — unchanged
  - docs/module-content-store.md                                         # § Current limitations, and a new section for this store
  - docs/memory-table.md                                                 # the memory module's own document (9,907 words on 2026-12-11, cap 12,000 — keep the addition short)
  - docs/module-capabilities.md                                          # the getContentStore inventory row: the memory column changes from "—"
  - docs/usage-types.md                                                  # § Working with Large Content says no built-in module provides a store
difficulty: hard
----

# A content store for memory tables

## Where this comes from

A row can hold a short text **reference** to large **content** — a photo, a video, a document — that the table's storage module keeps outside the row. The engine's part landed in three tickets: `content-store-contract-and-table-routing` (the `ContentStore` interface, `VirtualTableModule.getContentStore`, `Table.getContentStore()`), `content-reference-type-is-named-by-the-engine-or-the-module` (the standard column type `contentref`) and `reference-column-refused-without-a-content-store` (such a column may be declared only where the module has a store). The whole contract is `docs/module-content-store.md`; every bracketed code below ([P4], [L2] …) is one of its numbered guarantees.

Until now no module in this repository provides a store, so a reference column can only be declared against a storage plugin from outside it. An application whose production module keeps content outside the row therefore cannot open a plain `Database` in a unit test:

```ts
const store = db.getTable(undefined, 'Attachment')!.getContentStore()!;
const { ref, size } = await store.put(fileStream);
await db.exec('insert into Attachment (Id, Name, ByteSize, Content) values (?, ?, ?, ?)', [id, name, size, ref]);
```

With no plugin, `Attachment` is a memory table and the `create table` is refused. The same holds for a tool or a demo that runs entirely in memory. This ticket makes the memory module provide a store, which is also the smallest honest implementation of the contract and the one the persistent store (`feat-store-keeps-large-content-outside-its-row-json`) and the sync work (`feat-sync-sends-references-and-fetches-content-separately`) build on.

## The design

### One store per module instance

`getContentStore(db, schemaName, tableName)` returns the **same** store object for every table the instance holds, and `undefined` for a name it does not hold. All of a module instance's tables live in one heap, which is what the contract's "the store belongs to the table" rule is really about — two tables on two networks have two stores, two tables in one process do not. Consequences, all of them wanted:

- `insert into B select Content from A` copies no bytes and needs no second `put`, for any two tables of the instance.
- Content stays live while a committed row of **any** of the instance's tables holds its reference.
- A second `MemoryTableModule` is a second, separate store. That is what keeps the isolation wrapper's private overlay module (`isolation-module.ts:228`) out of the picture: its uncommitted rows live in its own instance's tables and can never keep the wrapped module's content alive.

Each `Database` constructs its own `MemoryTableModule` (`core/database.ts:280`), so by default a store is per database. A host that registers one instance with two databases gets one store across both; since the instance's `tables` map is keyed by `<schema>.<table>` alone, those databases already share table identity, so nothing new is introduced. Create the store lazily, on the first `getContentStore` call, so an instance nobody asks allocates nothing.

### The reference

```
mem1-<43 characters of unpadded base64url>      e.g. mem1-ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0
```

The 43 characters are `toBase64Url` (`util/hash.ts`) of the content's 32-byte SHA-256 digest (`util/sha256.ts`, from the prereq ticket). A pure function of the bytes, so [P4] holds by construction and a repeated `put` of the same content finds it already stored.

- **Grammar:** `/^mem1-[A-Za-z0-9_-]{43}$/`. `stat` and `read` reject text that does not match with `QuereusError(…, StatusCode.MISMATCH)` ([S3], [D2]).
- **The `mem1-` prefix is this store's own**, so a reference from another module's store is refused as malformed rather than reported as content this machine happens not to hold. The engine deliberately fixes no reference format (`docs/module-content-store.md` § Rejected alternatives); a later store may share the derivation — the SHA-256 helper is engine-wide — without sharing the prefix.
- **Columns are declared `contentref`**, the engine's built-in type. This store registers **no type of its own**: `contentref` needs no registration, resolves whether `strict_type_names` is on or off, and makes the same schema run against a plugin's store in production and the memory store in a test, which is the whole point of the ticket. Malformed text is accepted into a row and refused at the read, exactly as the standard type documents.

### How content is held

Content is copied, on arrival, into blocks of `blockBytes` (default 65,536), which is also the largest chunk a read yields. Copying is required — [P1] forbids keeping a source's chunk object, because a source may reuse its buffer — and fixed blocks give reads a chunk size independent of how the source divided the content, so a range crosses a block boundary.

`put`:

1. Run a reclamation sweep if one is due (below), then pull the source once, in order, copying bytes into blocks and feeding each completed block to the `Sha256` hasher. Check `signal` between chunks.
2. On an abort, a source error, or a `maxTotalBytes` overrun: call the source iterator's `return`, drop the blocks, record nothing, rethrow ([P5]). Nothing is readable under any reference, because nothing is recorded until step 3.
3. Finalize the digest, build the reference. If the store already holds it, drop the new blocks and keep the existing ones (identical by [P4]); either way set the entry's stored-at time to now, which restarts the holding period ([P6]).
4. Resolve with `{ ref, size }`. Zero bytes is valid content with a valid reference ([P3]).

`stat`: `{ ref, locality: 'here', size }` for content held, `{ ref, locality: 'unknown' }` otherwise ([S2], [U1]), `MISMATCH` for malformed text. `probe` is accepted and ignored — one machine, nobody to ask ([S1], [D8]).

`read` is an `async function*`, which is what satisfies [D1]: nothing in the body runs until the consumer's first `next()`, so every failure arrives through the iterator. In order: `resolveContentReadRange` (`MisuseError`), then the reference's form (`MISMATCH`) [D2], then `signal`, then `length === 0` → return without consulting the content [D3], then the lookup → `ContentUnavailableError(ref, 'unknown')` when absent, then `clipContentRange` and the walk, checking `signal` between chunks and yielding no empty chunk [D4] [D6]. The walk yields **views into the stored blocks**, not copies: the contract permits it ([D5] — "it may be a view of memory the store keeps") and it keeps a read allocation-free, which is what a memory store is good for. Leave a `NOTE:` at the site saying a host that writes into a yielded chunk corrupts the stored content and that, this store having no integrity check, nothing would notice; copying on read is the fix if it ever bites.

`read` touches nothing but the store's own entries, so it takes no engine lock, runs beside an open transaction, and completes normally after the table it came from is dropped or its `Database` closed ([T1], [D7]).

### Liveness: reclamation scans the committed rows

[L1]–[L3] say content is kept while a committed row of a table this store serves holds its reference, and reclaimed after its holding period once none does. The store answers "which references are live?" by **scanning**, at reclamation time, the committed rows of every table the module instance holds that has a reference column — not by keeping a count adjusted as rows are written.

Counting was the alternative and is the wrong trade here. A count has to be adjusted on every path that changes committed rows, and the memory module has many: the ordinary commit, a rebased commit under a sibling connection, a savepoint snapshot promoted at commit, a wholesale `replaceAllRows` for a materialized view fill, the DDL rebuilds, and the backing-host maintenance writes. A path that forgets to adjust reclaims live content, which is the one failure this store must not have. The scan reads only what is actually committed, so a rollback, a rolled-back savepoint, a `drop table`, an `alter` that adds or retypes a reference column, and a maintained-table refresh are all correct with no code of their own.

How it works:

- For each table of the instance, read `manager.currentCommittedLayer` and walk it with `scanLayer(layer, { indexName: 'primary', descending: false })` — the synchronous generator the module's own scans use.
- Take the column list from **`layer.getSchema()`**, not from the manager's `tableSchema`: the layer's rows are shaped by the layer's own schema, so a column index must be read against it. Collect the string value of each column whose `logicalType.contentReference` is true, skipping a row shorter than the index (a reshaped image) and anything that is not a string.
- Everything collected is one `Set<string>` of live references. Then delete every entry whose stored-at time is at or past its holding period and whose reference is not in the set.

**The whole scan runs synchronously, in one JavaScript turn.** This is a correctness requirement, not a performance choice. A commit publishes a table's new committed layer by a single assignment to `_currentCommittedLayer` over immutable BTrees (`layer/manager.ts` — `commitTransaction`, and the audit in `module.ts` under `readCommittedSnapshot`), so a synchronous scan sees a consistent committed state for every table at once and takes no lock. If the scan awaited between two tables, a coordinated commit of `insert into B … ; delete from A` could publish A's delete and not yet B's insert between them, and the content would be reclaimed while a committed row held it. `reclaim()` returns a `Promise<void>` to match the conformance hook, but its body must not yield.

Leave a `NOTE:` at the scan saying it is O(committed rows × reference columns) and runs to completion without yielding; if a memory table with a reference column ever grows large enough for a sweep to show up as a pause, the fix is a count maintained at the commit seam, and the paths it would have to cover are listed above.

### The holding period and when reclamation runs

- Default **600,000 ms** (ten minutes) — comfortably longer than any plausible transaction, as the contract asks. Configurable.
- Content is expired once `now() - storedAt >= holdingPeriodMs`. Note the `>=`: the conformance `expireHolding` hook advances a test clock by the period, and `>` would leave it unexpired. (The spec below advances past the period, so both the store and its test say the same thing twice.)
- **No timer.** A repeating timer would keep a Node process alive and behaves differently on each platform. A sweep runs in exactly two places: at the start of a `put`, when one is due, and when a host calls `reclaim()`.
- "Due" means `now() >= nextSweepAt`, and a completed sweep sets `nextSweepAt = now() + holdingPeriodMs`. Without that, a single referenced entry — which stays past its own expiry forever, legitimately — would make every subsequent `put` sweep. So content with no committed reference is reclaimed within two holding periods of its `put` rather than exactly one, which is what [L2] allows ("reclaimed after its holding period"; the contract promises no bound on the delay).
- A process that stores content once and then never stores again, and never calls `reclaim()`, keeps unreferenced content until it exits. Say so in the docs; it is not worth a timer.

### Options

Second parameter of `MemoryTableModule`, after the existing optional event emitter (every current call site passes one argument or none, so nothing breaks):

```typescript
export interface MemoryContentStoreOptions {
	/** How long content no committed row references is kept, from the end of the put that stored it. Default 600000. */
	holdingPeriodMs?: number;
	/** The clock the holding period is measured against. Default `Date.now`. A test passes one it can advance. */
	now?: () => number;
	/** Bytes per stored block, which is also the largest chunk a read yields. Default 65536. */
	blockBytes?: number;
	/** The most content, in bytes, this store will hold. Default: no limit. */
	maxTotalBytes?: number;
}
```

Export `MemoryContentStoreOptions` and a `memoryContentReference(bytes: Uint8Array): string` helper from `packages/quereus/src/index.ts`. A `put` that would take the store past `maxTotalBytes` is rejected with `QuereusError(…, StatusCode.FULL)`, detected as bytes arrive rather than after buffering them, and releases the source like any other failed `put`.

### What this store does not do

- **No integrity check, so no `ContentCorruptError`.** Bytes sit in JS memory, where nothing but a bug can change them, and verifying on read would mean re-hashing the whole content every time. The conformance subject supplies no `damage` hook and the suite skips `read: damaged content`.
- **No restart.** Content lives as long as the module instance and no longer; nothing survives the process. No `reopen` hook, so the suite skips `read: after a restart`.
- Both belong in the docs, beside the statement that this store is for tests and small in-memory use.

## Edge cases & interactions

How each is covered — by construction, by inspection, or by a named test below.

- **A `put`, an insert of its reference, then a rollback.** The pending layer is never published, so the scan never sees the row; the content stays for its holding period and is then reclaimed. *By construction (the scan reads only `currentCommittedLayer`); pinned by the uncommitted-row test.*
- **A rolled-back savepoint.** Same reason. *By construction.*
- **An update that replaces a reference, and a delete.** The scan sees only the rows that are there now. *By construction.*
- **The same content referenced from two tables of the instance, one row deleted.** The live set is a union over all tables. *Test: content shared by two tables.*
- **`drop table`.** `destroy` removes the manager from the instance's `tables` (`module.ts:1409`), so its rows stop counting from then on. *By inspection.*
- **A column added, or retyped, to a reference type on a table that already has rows.** The next scan reads the current layer's schema and so sees the new column. Values already in it keep whatever content the store holds under them. *By construction.*
- **A materialized view over a reference column, hosted by the same module.** Its manager is in the same `tables` map and is scanned like any other; whether its derived column carries the flag decides whether its rows join the live set. Either answer is safe: a derived row exists only while the source row it came from does, and the source table is scanned too, so a materialized view is never the only holder of a reference. *By inspection — say this at the scan site, so nobody later "fixes" it.*
- **A reference in a row whose content was never `put` to this store** (replicated ahead of its bytes, or stored elsewhere). Accepted in the row — nothing validates a reference on write — and the read ends with `ContentUnavailableError` [U1]. *Covered by the suite's `unheldReference` cases.*
- **A table dropped, or a `Database` closed, while a host still holds the store object.** The store is the module's, not the table's, and a read touches only its own entries, so reads in progress complete and later ones still work. A closed `Database` clears its catalog, which destroys every table and empties `tables`, so the store then reports no live references at all. *By inspection.*
- **Behind the isolation wrapper.** `IsolationModule` forwards `getContentStore` only when the wrapped module has it (`isolation-module.ts:375`), so wrapping the memory module exposes the memory store and wrapping `@quereus/store` still exposes none — even though the wrapper's own overlay module is a `MemoryTableModule` that now has a store. Nothing asks the overlay for one, and its per-connection tables belong to a different instance, so an uncommitted row there cannot keep the wrapped module's content alive. *Test: the isolation spec below; the `@quereus/store` half by inspection (`isolated-store.ts:76` builds the overlay the same way).*
- **The fixture modules of `test/content-reference-column-gate.spec.ts`.** They forward a fixed list of a memory module's members precisely so that they stay store-less after this change. Confirm the file's eight cases still pass; do not touch it.
- **Two `put`s of the same bytes at once.** Both compute the same reference and write the same entry; last writer wins over identical blocks. *Covered by the suite's `put: two at once of the same bytes`.*
- **Zero-byte content, an `offset` at or past the size, a `length` of 0.** *Covered by the suite.*
- **Platforms.** `Uint8Array`, `AsyncIterable` and `AbortSignal` only; `Date.now` is the one platform call and it is injectable; no timer, so nothing holds a Node process open. *By inspection and the type check.*

## Tests

The conformance suite is the contract, so most of the checking is one call. Four small tests cover what the suite cannot reach, and nothing else is worth writing: do not test that `getContentStore` returns an object, the block size, or the base64url encoding — the tests below all go through them.

`packages/quereus/test/vtab/memory-content-store.spec.ts`:

- **The conformance run.** `runContentStoreConformance` with `createStore` building, per case, a `Database`, a `MemoryTableModule` registered under a second name (`memcontent`) with `holdingPeriodMs` and an advanceable `now`, and `create table Held (Content contentref primary key)` — which also exercises a reference column as a primary key. Hooks: `unheldReference` from `memoryContentReference` over bytes no case stores; `malformedReference` a plain non-reference string; `lifetime.reclaim` → `store.reclaim()`, `expireHolding` → advance the clock past the holding period, `addReference` / `removeReference` → an insert and a delete on `Held`, committed; `transaction` → `begin` / `rollback` on the database; `dispose` → close it. Assert `result.skipped` names exactly `read: damaged content` (`damage`) and `read: after a restart` (`reopen`), so a later change that quietly drops a hook is caught, and that everything else passed.
- **The default memory module has a store.** A plain `new Database()`, `create table Attachment (Id integer primary key, Content contentref)`, `put` a few kilobytes, insert the reference, read it back from the row and stream the content through `store.read`, asserting the bytes. This is the use case the ticket exists for, and the only test that goes through the module nobody configured.
- **An uncommitted row keeps nothing alive; a committed one does** ([L3], which the suite explicitly cannot reach). `put`, `begin`, insert the reference, expire the holding period, `reclaim()` → the content is gone and the read fails with `ContentUnavailableError`; then `rollback`. Then `put` again, insert and commit, expire, `reclaim()` → still held.
- **Content shared by two tables.** `put` once, insert the reference into A and into B, commit, delete A's row, commit, expire, `reclaim()` → still held; delete B's row, commit, expire, `reclaim()` → reclaimed.

`packages/quereus-isolation/test/content-store-forward.spec.ts`:

- **The wrapper forwards the memory store, and its overlay does not count.** Wrap a `MemoryTableModule` with `IsolationModule`, declare a table with a `contentref` column, and assert `getContentStore()` is the wrapped module's store; then repeat the uncommitted/committed check above through the wrapper, where the uncommitted row is in the overlay and the wrapped module does not see it at all until commit. One test, two assertions.

## Docs

- **`docs/module-content-store.md`** — § Where a reference column may be declared: the worked refusal message says `module 'memory' provides no content store`, which stops being true. Name a module that has none instead (the surrounding prose says a module may provide stores for only some of its tables, so an invented plugin name reads fine). § Current limitations: the first bullet ("No built-in module provides a store") is now false. Replace it with what is still missing: the persistent store does not keep content outside its row JSON, references are not yet sent separately by sync, and no two stores share a reference format. Add a short § The memory module's store — one store per module instance, the `mem1-` reference and that columns are declared `contentref`, the ten-minute holding period, that a sweep runs on `put` and on `reclaim()` and never on a timer, that there is no integrity check and no restart, and plainly that it is for tests and small in-memory use. Keep the § Checking a store table honest about the two cases this store skips.
- **`docs/module-capabilities.md`** — the `getContentStore` inventory row: the memory column changes from `—` to a one-line statement of what it provides (one store per module instance, in-memory, no restart). The store column stays `—`.
- **`docs/memory-table.md`** — one short subsection under § Current Limitations or beside the other per-table services, saying the module provides a content store, pointing at `docs/module-content-store.md`, and naming the two limits (no restart, no integrity check). It has roughly two thousand words of headroom under the 12,000-word cap and a notice fires at 11,500 — keep this to a paragraph.
- **`docs/usage-types.md`** § Working with Large Content: "This needs a storage module that provides one — no built-in module does today" becomes "the built-in memory module provides one, so this works on a plain `Database`", and the example's module note follows.
- **`docs/stability.md` tier: leave `docs/module-content-store.md` at Experimental.** Beta asks for a surface that is "complete, tested, and used in earnest"; there is one in-tree store, no persistent one, nothing on the wire, and no real use yet. Say that much in § Current limitations so the next person does not have to re-derive it.

## TODO

**Phase 1 — the store.**

- Write `packages/quereus/src/vtab/memory/content-store.ts`: `MemoryContentStoreOptions`, `memoryContentReference`, the reference grammar, the block store, `put` / `stat` / `read` / `reclaim`, and the liveness scan over a narrow structural interface (`{ readonly currentCommittedLayer: Layer }`) that `MemoryTableManager` already satisfies, so the file does not import the module.
- Put the two `NOTE:`s in: the yielded views, and the synchronous unbounded scan.

**Phase 2 — the module.**

- `MemoryTableModule`: the second constructor parameter, the lazily created store, and `getContentStore(db, schemaName, tableName)` returning it for a table the instance holds and `undefined` otherwise. Document on the method that the store is instance-wide and why.
- Export `MemoryContentStoreOptions` and `memoryContentReference` from `packages/quereus/src/index.ts`.

**Phase 3 — tests.**

- `packages/quereus/test/vtab/memory-content-store.spec.ts` (four tests above).
- `packages/quereus-isolation/test/content-store-forward.spec.ts` (one test).
- Run `packages/quereus/test/content-reference-column-gate.spec.ts` and `test/core/content-store-conformance.spec.ts` unchanged and confirm both are green.

**Phase 4 — docs and validation.**

- The five document edits above.
- `yarn workspace @quereus/quereus run lint`, `yarn build`, `yarn docs:check`, `yarn test` (foreground, no redirection).
