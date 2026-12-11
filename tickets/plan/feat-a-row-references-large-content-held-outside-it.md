description: An application that keeps photos, video or documents in a table has every byte of them inside the row today, so reading or writing one loads the whole value into memory, and Quereus's own storage and sync packages carry it as text. Give the engine one standard way for a row to hold a short reference to large content that the table's storage module keeps outside the row and reads and writes as a stream.
files:
  - packages/quereus/src/types/logical-type.ts            # LogicalType: the trait that marks a reference type
  - packages/quereus/src/vtab/module.ts                   # VirtualTableModule: the optional content-store method
  - packages/quereus/src/core/table-handle.ts             # Table: where a host reaches a table's content store
  - packages/quereus/src/vtab/events.ts                   # tryGetEventEmitter: the house pattern for an optional module service
  - packages/quereus/src/common/types.ts                  # SqlValue, isSqlValue, StatusCode — SqlValue does NOT change
  - packages/quereus/src/common/errors.ts                 # the typed errors
  - packages/quereus/src/vtab/table.ts                    # UpdateArgs, VirtualTable.update — do NOT change
  - packages/quereus/src/planner/analysis/required-columns.ts  # computeRequiredColumns: why a value in the row is always loaded by DML
  - packages/quereus-store/src/common/serialization.ts    # serializeRow: a blob is base64 inside JSON
  - packages/quereus-sync/src/metadata/column-version.ts  # encodeSqlValue: a blob is base64 inside JSON on the wire
  - docs/module-authoring.md
  - docs/usage-types.md
  - docs/errors.md
difficulty: hard
----

# A row references large content held outside it

## Where this comes from

GitHub #40 (Sereus Chat) asks for large BLOB values: chunked storage, streaming reads and writes, lazy fetch, "known but not here yet" as a state, and garbage collection by the engine. Optimystic has since built the storage half for its own tables: a `blobref` column type holding a content identifier, and a blob service that stores, moves and reclaims the bytes outside transactions (Optimystic `docs/blobs.md`). Optimystic then drafted a request to Quereus for SQLite-style incremental blob I/O (its ticket `quereus-reads-and-writes-a-range-of-a-large-value`). That draft was reviewed against this codebase and against what other databases did, and is **withdrawn** in favour of the contract below. The reasons are in *The first proposal, and why it is withdrawn*, so the same ideas are not proposed a second time.

## What is true today

- A blob is a whole `Uint8Array` everywhere. `SqlValue` (`packages/quereus/src/common/types.ts`) has no lazy member, and nothing brands a value: a blob is `instanceof Uint8Array` and any other object is JSON. 48 sites in `packages/quereus/src` test `instanceof Uint8Array` and 56 test `typeof x === 'object'` (counted by grep on 2026-12-11).
- A module is handed whole rows and hands whole rows back. `VirtualTable.update` receives `UpdateArgs.values` and must return the stored row, which the executor passes to RETURNING, change tracking, materialized-view maintenance, foreign-key actions and data events.
- A scan can skip columns nothing reads (`FilterInfo.requiredColumns`), but a DML statement reads its rows whole (`computeRequiredColumns`), so `update T set Name = ?` loads every large value in the rows it touches.
- Quereus's own persistent module stores a row as JSON with each blob in base64 (`serializeRow` in `packages/quereus-store/src/common/serialization.ts`), and sync sends a blob the same way (`encodeSqlValue` in `packages/quereus-sync/src/metadata/column-version.ts`). So the cost #40 reports on Optimystic is paid by `quereus-store` and `quereus-sync` too.
- `substr` cannot take a byte range of a blob: it declares its first argument as text, so the blob is decoded as UTF-8 and sliced by code point (`func/builtins/string.ts`; `docs/sqlite-test-crosscheck.md` records "BLOB byte-substr n/a").

## What other systems teach

From each system's own documentation; none of it was re-measured for this ticket.

| System | What it did | What went wrong | Rule taken here |
|---|---|---|---|
| SQLite incremental blob I/O (`sqlite3_blob_open`) | A handle on one column of one row, by rowid | Does not work on views, virtual tables or tables without a rowid. The handle expires when anything changes the row. A value cannot change size, so a write is two steps (`zeroblob`, then write ranges). Reading the row by SQL still loads the value | Do not address content by a row's position. No in-place ranged writes. |
| PostgreSQL TOAST | Moves a large value out of the row invisibly | Any use needs the whole value in memory, capped at 1 GB. `bytea` doubles in size as hex on the text protocol. Logical decoding emits an "unchanged TOAST" placeholder where the value should be, which every consumer must special-case | Invisible storage suits medium values, not large ones. Never put a placeholder in a row. |
| PostgreSQL large objects (`lo_*`) | A separate namespace of objects, referenced from rows by number | Deleting the row leaves the object (`vacuumlo`, `lo_manage` exist to clean up). Not carried by logical replication. Separate permissions | Content lives exactly as long as a committed row references it. |
| Oracle LOB locators | A locator in the row, read and written through `DBMS_LOB` | A write is `EMPTY_BLOB()`, then select for update, then write. A locator cannot outlive its transaction. Temporary LOBs leak until freed | No placeholder-then-fill. No handle a caller must free. |
| SQL Server `text`/`image`, then `varbinary(max)`, then FILESTREAM | Separate large types with their own read and write statements | The separate types were deprecated. FILESTREAM needs a second API and a transaction token | Do not build a second family of statements. |
| MySQL | `TINYBLOB` to `LONGBLOB`; a value must fit `max_allowed_packet` | Four types that differ only in size limit; one large value fails the whole packet | Type says what a value is, not how big it may be. |
| JDBC `setBinaryStream` | A stream bound as a statement parameter | Drivers differ and many read it all into memory. The upload runs inside the transaction, and the statement cannot be retried | Bytes are stored before the transaction, not during it. |
| MongoDB GridFS; the "pointer to S3 in a row" pattern | The application or driver splits content into chunks, or stores it elsewhere and keeps a key | Not atomic with the row. Orphaned chunks and dangling keys. Abandoned uploads are kept until someone sweeps them | The storage module owns chunking, liveness and abandoned uploads. |
| Git LFS, IPFS, Fossil | A short pointer in the tracked data; bytes in a content-addressed store; Fossil calls a referenced-but-absent blob a *phantom* | — | A reference is a content identifier. "Known but not here" is an ordinary state. |
| W3C `Blob` | Immutable, size known up front, `slice`, `stream`, always asynchronous even for ten bytes | — | How a value is read is fixed by its type, never by its size. |

## Rules the design keeps

1. **A row holds a reference; content never passes through a row, a parameter, an expression or a statement record.** The reference is an ordinary text value. `SqlValue`, `UpdateArgs`, comparison, hashing, serialization, `mutationStatement`, change capture and sync are untouched.
2. **Reading by reference is a property of the column's type, not of a value's size.** A `blob` column stays inline and whole. A query never works for small rows and fails for the one large row.
3. **Content is immutable.** Equal references mean equal bytes. Changing content means storing new content and updating the reference.
4. **Bytes are stored before the transaction that references them.** Storing is its own operation: streamed, cancellable, holding no engine lock. The statement binds the reference, so it is small, retryable and can be re-executed on another machine.
5. **Liveness comes from committed rows.** Nothing is unlinked by hand. Content stored and never referenced is reclaimed after a holding period the module states.
6. **"Not here yet" is its own answer**, distinct from not found, corrupt and busy.
7. **Reads are ranged, streamed and stateless.** No handle to open, close or leak; a read ends when its consumer stops.
8. **Size and locality are answered without reading bytes.**
9. **Bytes only.** Large text is content the application decodes. No character offsets.

## Proposed contract

Three additions, all optional for a module. Names are proposals.

**A trait on the type.** `LogicalType.contentReference?: true` marks a type whose values are references to content held by the table's module. The type stays what a reference type is today: `PhysicalType.TEXT`, a synchronous `validate` that checks the grammar, compared as text. Optimystic's `blobref` gains the trait and changes nothing else.

**A content store, provided by the module that stores the rows.**

```ts
export interface ContentStore {
	/** Store a stream. Resolves once the content is durable on this machine. */
	put(source: AsyncIterable<Uint8Array>, options?: { signal?: AbortSignal }): Promise<{ ref: string; size: number }>;
	/** What this machine knows about the content, without reading it. */
	stat(ref: string, options?: { probe?: boolean }): Promise<ContentStat>;
	/** The bytes from `offset` (default 0) for `length` (default to the end), in order. */
	read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array>;
}
export interface ContentStat { ref: string; size?: number; locality: 'here' | 'partial' | 'elsewhere' | 'unknown' }
export interface ContentReadOptions { offset?: number; length?: number; from?: 'anywhere' | 'here'; waitMs?: number; signal?: AbortSignal }
```

This is deliberately the common part of Optimystic's `BlobService` (`put`, `stat`, `read`), so that service satisfies it as it stands. A module may return a richer object; pins, durability events and file-path access stay module-specific. A single-machine store answers `here` or `unknown` and ignores `probe`, `from` and `waitMs`.

What a store guarantees, checked by a conformance suite the engine exports for module authors:

- `put` holds a bounded amount in memory whatever the content's size, and equal bytes it stores give equal references.
- Content `put` here stays readable here for at least the module's stated holding period, and for as long as a committed row of the module's tables references it.
- `read` yields exactly the requested range clipped to the size, in order; a slice once yielded is final. It ends with a typed error and nothing past the fault. A consumer that stops early releases whatever the read held.
- `put`, `stat` and `read` take no engine lock, may run while a transaction is open, and are not part of it: a rollback does not undo a `put`.
- A module may accept a reference whose content it does not hold. Reading it then reports "not here", which is the state a row replicated ahead of its bytes is in.

**Routing by table.** A module offers `getContentStore?(db, schemaName, tableName)`, read the way `tryGetEventEmitter` reads `getEventEmitter`. A host reaches it from the handle `Database.getTable` already returns: `Table.getContentStore()`, `undefined` when the module has none. The store belongs to the table because a reference means something only where its bytes are kept: two tables on two networks have two stores.

**What the engine itself does.**

- Refuses `create table` and `alter table … add column` for a column of a reference type on a module that offers no content store, naming the column and the module. A reference column with nowhere to keep content is the "pointer to S3" failure.
- Exports the typed errors: content not available here (with the module's own error as `cause` and its reason), content corrupt (`StatusCode.CORRUPT`), and not a reference (`StatusCode.MISMATCH`, which `validate` already gives).
- Nothing in the planner or executor. A reference column is indexed, keyed, joined, grouped, returned and replicated as the text it is.

```ts
const store = db.getTable(undefined, 'Attachment')!.getContentStore()!;
const { ref, size } = await store.put(fileStream);
await db.exec('insert into Attachment (Id, Name, ByteSize, Content) values (?, ?, ?, ?)', [id, name, size, ref]);

const row = await db.get('select Content from Attachment where Id = ?', [id]);
for await (const bytes of store.read(row.Content, { offset: 0, length: 65536 })) { /* … */ }
```

## The first proposal, and why it is withdrawn

It had three parts, each modelled on SQLite or JDBC.

**A capability flag, `largeValues: 'out-of-line'`.** Redundant: the presence of the store is the gate. `ModuleCapabilities` already has five flags nothing reads (`packages/quereus/src/vtab/capabilities.ts`), and a flag beside a method is two things that can disagree.

**`Database.openValue(table, column, key)` returning a handle with `read`, `stream` and `close`.**

- It saves memory only if the row does not already carry the value, and here the row always does: a DML statement reads its rows whole and `update` receives and returns full rows. If the row instead holds a reference, opening by key is `read(ref)` with an extra lookup.
- It addresses a base table and a primary key. A view, a lens or a decomposed table has neither, which is the limit SQLite's version has.
- It leaves open what a handle means: whether it sees the open transaction's writes, what happens when the row changes or the transaction ends, and what an unclosed handle holds. Those are the questions that made SQLite's handles expire and Oracle's locators fail across transactions.
- It reported "not here yet" as `StatusCode.BUSY`, which `docs/errors.md` defines as a write conflict to be answered by retrying the transaction.

**A stream bound as a statement parameter (`LargeValueSource`), delivered to the module on a side map with `null` in the row.**

- `isSqlValue` refuses a class instance at every ingress. This would admit, as a parameter, something that is not a value.
- The row says `null` while the column is "treated as non-NULL". The row `update` returns is what RETURNING, change tracking, materialized views, foreign-key actions and events read, so each would see a NULL that is not one. This is PostgreSQL's "unchanged TOAST" placeholder again.
- `mutationStatement` is rebuilt from the row's values so another machine can re-execute it. A consumed stream cannot be written into it or replayed. Optimystic's validated transactions depend on that record.
- The upload runs inside `update`, under the engine's execution lock, for as long as the source takes, and the statement cannot be retried once the stream is consumed.

## Other alternatives rejected

- **A lazy handle as a member of `SqlValue`** (PostgreSQL's TOAST pointer, Oracle's locator). The right model if content must be usable in expressions, but every one of the sites counted above would have to recognise it or silently treat it as JSON; comparison, collation and `LogicalType` are synchronous; and the handle still needs a text form for statements, events and sync, which is the reference. The reference is that text form without the hazard.
- **Storing a plain `blob` value out of line above a size threshold, invisibly.** The query that works on small rows would wait on a network or fail on the large one, and an `update` of another column would fetch the value and store it again. A module may still keep medium values outside its row structure as a private optimisation, since `FilterInfo.requiredColumns` lets it skip them on reads; that needs nothing from the engine.
- **`zeroblob` and ranged writes into a stored value.** Two steps and a row holding a placeholder between them, and immutable content cannot be written in place.
- **Leaving it to each storage plugin.** A real option: Optimystic's `blobref` and blob service already work without any of this. What it costs is a different type name, service and error vocabulary per module, no engine check that a reference column has a store, and `quereus-store` and `quereus-sync` with no pattern to adopt.

## Questions the plan must settle

The first two are the maintainer's to answer; route them to `blocked/` with the recommendation rather than choosing.

- **Who names the type and owns the grammar.** (a) The engine supplies only the trait, and each module registers its own type and grammar — recommended for now: it is the smallest change, and `blobref` is already in applications' schemas. (b) The engine names one standard type and each store validates references at write. (c) The engine also fixes one grammar (for example the IPFS content identifier Optimystic uses), which makes a reference portable between modules and puts a hashing and chunking format in the engine. (b) and (c) are worth judging when a second module has a store.
- **The status code for "not here yet".** Recommended: a new `StatusCode` with its own error class, since no existing code means it and `BUSY` means something a caller acts on differently. The alternative is a class on an existing code, matched by class as `RelationNotFoundError` is.
- Whether `getContentStore` may be asynchronous. Optimystic resolves a table's network lazily, so its `plugin.blobsFor(table)` is.
- How a built-in module tracks which content its rows reference: its own bookkeeping beside its rows, or committed adds and removes fed to the store from the engine's change log. Decide with the first built-in store, not before.
- Whether SQL gets `content_size(ref)` and `content_locality(ref)`. A scalar function has only a value, so the engine would have to route by the argument's column. Neither may appear in a written value, because another machine re-executing the statement would compute a different answer (`docs/determinism.md`).

## Edge cases and interactions

- A `put` aborted part way, and a `put` whose reference is never inserted: both reclaimed after the holding period, neither readable by a reference nobody was given. Conformance suite.
- A read of `length` 0, of an `offset` at and past the size, and of a range ending past the size. Conformance suite.
- A reference inserted into a table on a different store than the one it was put to: well-formed, accepted, and reads "not here". Document it; do not try to detect it.
- `insert into B select Content from A` on one store copies references and no bytes. Inspection.
- A reference column as a primary key (a content-keyed table), in a unique constraint and in an index. Ordinary text; one test that such a table round-trips.
- `alter table … add column` of a reference type on a module with no store, and a table moved to such a module. Refused. Test.
- A transaction that rolls back after a `put`: the content stays for the holding period, so a retry need not store it again. Conformance suite.
- Hermes and browsers: the interface uses `AsyncIterable<Uint8Array>` and `AbortSignal` only, no `Blob`, `ReadableStream` or `Buffer`.

## Suggested order

1. The trait, the interface, the errors, the routing, the DDL refusal, the conformance suite and the documentation. Optimystic needs only this to adopt the contract, and asks that it ship first.
2. A content store for the memory module, so an application's tests run without a storage plugin.
3. `quereus-store` keeps content outside its row JSON.
4. `quereus-sync` sends references and fetches content separately.

Park beside this, not in it: `substr` over a blob should slice bytes (see *What is true today*).
