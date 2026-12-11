description: An application that keeps photos, video or documents in a table has every byte of them inside the row today, so reading or writing one loads the whole value into memory. This adds the engine's part of a standard arrangement in which the row holds a short reference and the table's storage module keeps the content outside the row and reads and writes it as a stream.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/types/logical-type.ts            # add `contentReference?: true` to LogicalType, under "// Metadata"
  - packages/quereus/src/types/registry.ts                # refuse a reference type whose physicalType is not TEXT, beside assertValidQuantityDeclaration
  - packages/quereus/src/vtab/content-store.ts            # NEW: ContentStore, its option and result types, resolveContentReadRange, clipContentRange
  - packages/quereus/src/vtab/module.ts                   # add optional `getContentStore` to VirtualTableModule (after getBackingHost, ~l.494)
  - packages/quereus/src/core/table-handle.ts             # Table keeps the Database and gains getContentStore()
  - packages/quereus/src/core/database.ts                 # getTable (l.2757-2766) passes `this` to the Table constructor
  - packages/quereus/src/common/errors.ts                 # add ContentCorruptError
  - packages/quereus/src/index.ts                         # export the new types, the two helpers and the error
  - packages/quereus-isolation/src/hook-policy.ts         # classify getContentStore as 'mirrors'; this package does not compile until it is
  - packages/quereus-isolation/src/isolation-module.ts    # the forward, in wireSchemaLifecycleForwards (~l.368)
  - packages/quereus-isolation/test/hook-parity.spec.ts   # read only: its last block iterates the policy record, so it covers the new entry unchanged
  - packages/quereus/test/content-store-contract.spec.ts  # NEW: the two tests named below
  - docs/module-content-store.md                          # NEW: the topic document for this feature
  - docs/module-authoring.md                              # one row in the "Topic documents" table, nothing else (497 words under its cap)
  - docs/module-capabilities.md                           # inventory row, method-presence list, mirrors list
  - docs/usage-types.md                                   # new section after "Working with BLOBs"
  - docs/errors.md                                        # ContentCorruptError
  - docs/stability.md                                     # one Assignment row
  - docs/.stability.json                                  # classify the new doc
  - docs/types.md                                         # one sentence under "Registering Custom Types" (107 words under its cap)
  - packages/quereus/README.md                            # one line in the docs index (~l.184)
difficulty: medium
----

# The content-store contract: reference types, the store interface, and reaching a table's store

## Where this comes from

GitHub issue #40 (from the Sereus Chat application) asks for large binary values: chunked storage, streaming reads and writes, fetching on demand, "known but not on this machine yet" as a state, and reclaiming unused content. Optimystic (a storage module outside this repository) has built the storage part for its own tables: a column type named `blobref` whose value is a content identifier, and a service that stores, moves and reclaims the bytes outside transactions. This ticket adds the engine's part, so that any storage module can do the same thing under one set of names.

The plan was split. This ticket is the first piece and the others depend on it:

- `reference-column-refused-without-a-content-store` (implement) adds the schema check that a reference column is declared only where there is somewhere to keep its content.
- `status-code-for-content-not-held-on-this-machine` (blocked on a maintainer's choice, then implement) adds the error for "this machine does not hold that content".
- `content-store-conformance-suite` (implement) adds a test suite a module author runs against a store.
- `content-reference-type-is-named-by-the-engine-or-the-module` (blocked) asks whether the engine should name one standard reference type. Nothing here waits on it.

## Terms used in this ticket

- **Content**: an immutable sequence of bytes of any size (a photo, a video, a document).
- **Reference**: a short text value that identifies content. It is what the row holds.
- **Reference type**: a column type whose values are references. A storage module registers one (Optimystic's is `blobref`). The engine names none.
- **Content store**: the object a storage module provides for one table, through which a host program stores content and reads it back by reference.
- **Host**: the application code that calls the `Database` API.
- **Holding period**: how long a store keeps content that no committed row references, counted from the end of the `put` that stored it. Each module states its own in its documentation.
- **The isolation wrapper**: `IsolationModule` in `@quereus/isolation`, a module that wraps another module and keeps each connection's uncommitted rows in a private in-memory table until commit.

## What is true today (checked against the tree on 2026-12-11)

- A binary value is a whole `Uint8Array` everywhere. `SqlValue` (`packages/quereus/src/common/types.ts:24`) has no lazy member, and `isSqlValue` (same file, l.240) refuses any object that is not a plain object, an array or a `Uint8Array`.
- A module is handed whole rows and hands whole rows back: `UpdateArgs.values` (`packages/quereus/src/vtab/table.ts:18`).
- A scan can skip columns nothing reads, but a write statement reads its rows whole (`computeRequiredColumns`, `packages/quereus/src/planner/analysis/required-columns.ts:60`), so `update T set Name = ?` loads every large value in the rows it touches.
- The persistent store module writes a row as JSON with each binary value in base64 (`serializeRow`, `packages/quereus-store/src/common/serialization.ts:73`), and sync sends one the same way (`encodeSqlValue`, `packages/quereus-sync/src/metadata/column-version.ts:123`).
- `LogicalType` (`packages/quereus/src/types/logical-type.ts:56`) already carries optional traits read by the engine (`isNumeric`, `isQuantity`, `isTextual`, `isTemporal`, `collationAware`, `semanticOrdering`). A type is registered with `Database.registerType(name, definition)` (`packages/quereus/src/core/database.ts:2181`) or a plugin's `types` list; the registry is one per JavaScript process (`packages/quereus/src/types/registry.ts`).
- `Database.getTable(schemaName, tableName)` (`database.ts:2757`) returns a `Table` handle only for a stored table whose module is registered. For a view, a logical (lens) table, or an unknown name it returns `undefined`.
- `AbortSignal` is already part of the public API (`StatementOptions.signal`, `throwIfAborted`, `isAbortError`), so using it here is not a first use on any platform the README lists. `packages/quereus/src/util/abort-signal.ts` avoids `AbortSignal.any` for Hermes; this ticket uses only `signal.aborted` and the exported `throwIfAborted`.

## The rules the design keeps

These nine rules go into the new document as its second section, in this wording.

1. **A row holds a reference; content never passes through a row, a parameter, an expression or a statement record.** The reference is an ordinary text value. `SqlValue`, `UpdateArgs`, comparison, hashing, serialization, mutation statements, change capture and sync are untouched.
2. **Reading by reference is a property of the column's type, not of a value's size.** A `blob` column stays inline and whole. A query never works for small rows and fails for the one large row.
3. **Content is immutable.** Equal references mean equal bytes. Changing content means storing new content and updating the reference.
4. **Bytes are stored before the transaction that references them.** Storing is its own operation: streamed, cancellable, holding no engine lock. The statement binds the reference, so it is small, can be retried, and can be re-executed on another machine.
5. **Liveness comes from committed rows.** Nothing is unlinked by hand. Content stored and never referenced is reclaimed after the holding period.
6. **"Not on this machine yet" is its own answer**, distinct from not found, corrupt and busy.
7. **Reads are ranged, streamed and stateless.** There is no handle to open, close or leak; a read ends when its consumer stops.
8. **Size and locality are answered without reading bytes.**
9. **Bytes only.** Large text is content the application decodes. There are no character offsets.

## Design

Nothing in the planner or the executor changes. A reference column is indexed, keyed, joined, grouped, returned and replicated as the text it is. The additions are a marker on the type, an interface, an optional method on the module, a method on the table handle, and one error class.

### The marker on the type

```ts
// packages/quereus/src/types/logical-type.ts, in `LogicalType`, with the other metadata flags
/**
 * Values of this type are references to content that the table's storage module keeps outside
 * the row (see `ContentStore`, docs/module-content-store.md). The value itself stays an ordinary
 * text value: stored, compared, indexed and replicated as text. Requires a physicalType of TEXT.
 * Nothing in planning or execution reads this flag.
 */
contentReference?: true;
```

`registerType` in `packages/quereus/src/types/registry.ts` gains `assertValidContentReferenceDeclaration(type)`, called beside `assertValidQuantityDeclaration`: a type with `contentReference === true` and a `physicalType` other than `PhysicalType.TEXT` is refused with `QuereusError(StatusCode.ERROR)` and the message `Type '<name>' sets contentReference, which requires a physicalType of TEXT`. This is what makes rule 1 hold for every registered reference type.

### The store

New file `packages/quereus/src/vtab/content-store.ts`. It imports only `MisuseError`. It uses `AsyncIterable<Uint8Array>` and `AbortSignal` and nothing else from the platform: no `Blob`, `ReadableStream` or `Buffer`.

```ts
/** Where the bytes of some content are, as far as this machine knows. */
export type ContentLocality =
	| 'here'       // every byte is on this machine
	| 'partial'    // some bytes are on this machine
	| 'elsewhere'  // none are here, and another machine is known to hold it
	| 'unknown';   // this machine knows nothing about it

export interface ContentPutOptions {
	/** Aborting rejects the `put` and leaves nothing readable. */
	signal?: AbortSignal;
}

export interface ContentPutResult {
	/** The reference to store in a row. */
	ref: string;
	/** The number of bytes stored. */
	size: number;
}

export interface ContentStatOptions {
	/** Allow asking other machines. Default false: answer from what this machine already knows. */
	probe?: boolean;
}

export interface ContentStat {
	ref: string;
	/** Present whenever `locality` is 'here', and otherwise when this machine knows it. */
	size?: number;
	locality: ContentLocality;
}

export interface ContentReadOptions {
	/** First byte to yield. A non-negative integer. Default 0. */
	offset?: number;
	/** How many bytes to yield at most. A non-negative integer. Default: to the end. */
	length?: number;
	/** 'here' reads only bytes this machine holds and never fetches. Default 'anywhere'. */
	from?: 'anywhere' | 'here';
	/** The longest to wait for bytes this machine lacks. Non-negative. Default: the module's. */
	waitMs?: number;
	signal?: AbortSignal;
}

/**
 * Keeps content outside the rows of one table. Provided by the table's storage module
 * (`VirtualTableModule.getContentStore`) and reached by a host through `Table.getContentStore()`.
 * The guarantees every implementation owes are listed in docs/module-content-store.md
 * § What a store guarantees.
 */
export interface ContentStore {
	/** Store a stream. Resolves once the content is durable on this machine. */
	put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult>;
	/** What this machine knows about the content, without reading it. */
	stat(ref: string, options?: ContentStatOptions): Promise<ContentStat>;
	/** The bytes from `offset` for `length`, in order. Every failure arrives through the iterator. */
	read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array>;
}

/** The byte range a read asks for, after defaults. `length` undefined means "to the end". */
export interface ContentReadRange { offset: number; length: number | undefined }

/**
 * Checks a read's options and applies the defaults. Every store calls this first, so two
 * stores cannot differ on a bad argument. Throws MisuseError when `offset` or `length` is not
 * a non-negative safe integer, when `waitMs` is negative or not finite, or when `from` is
 * neither 'anywhere' nor 'here'.
 */
export function resolveContentReadRange(options?: ContentReadOptions): ContentReadRange;

/** The half-open byte range `[start, end)` of content of `size` bytes that `range` selects. */
export function clipContentRange(range: ContentReadRange, size: number): { start: number; end: number };
```

`clipContentRange` returns `start = min(offset, size)` and `end = size` when `length` is undefined, otherwise `min(offset + length, size)`. So an `offset` at or past the size selects nothing, and a range that runs past the end is cut at the end.

The interface is deliberately the common part of Optimystic's existing service (`put`, `stat`, `read`). A module may return an object with more on it (pinning, durability events, access by file path); those stay specific to the module, and a host that wants them narrows the type itself.

### The method on the module

```ts
// packages/quereus/src/vtab/module.ts, in VirtualTableModule, after getBackingHost
/**
 * Optional. The content store that keeps, outside the rows, the content referenced by
 * `tableName`'s columns of a reference type (`LogicalType.contentReference`), or undefined
 * when this table has none. Presence of the method is the capability, read by value
 * (`typeof module.getContentStore === 'function'`). A module that wraps another exposes it
 * exactly when the wrapped module has it.
 *
 * Synchronous: return the store without doing I/O. Every `ContentStore` method is already
 * asynchronous, so a module that resolves a table's storage lazily returns a store whose
 * methods await that resolution.
 *
 * The store belongs to the table, because a reference means something only where its bytes
 * are kept: two tables on two networks have two stores. Called by `Table.getContentStore()`,
 * outside any statement and without the execution mutex, any number of times; returning a new
 * object each time is fine. Neither this method nor the store's methods may run SQL on `db`:
 * a host may call them while a statement of its own is executing.
 * See docs/module-content-store.md.
 */
getContentStore?(db: Database, schemaName: string, tableName: string): ContentStore | undefined;
```

This is declared on the interface, not read structurally the way `tryGetEventEmitter` reads `getEventEmitter`. The reason is in `packages/quereus-isolation/src/hook-policy.ts`: its `WRAPPER_HOOK_POLICY` record is keyed by every optional member declared on `VirtualTableModule`, so a new declared member stops that package compiling until someone says what the wrapper does with it. A capability the engine reads structurally is invisible to that record (the `NOTE:` at l.58-67 says so, about `getEventEmitter`).

`schemaName` and `tableName` are passed in their stored spelling, as for `getBackingHost` (docs/module-authoring.md § Identifier casing in module-facing calls).

### The method on the table handle

`Table` (`packages/quereus/src/core/table-handle.ts`) has the module and the table's schema but not the database, and the hook needs the database. The internal constructor gains a fourth parameter, `db: Database` (a type-only import), kept as a private field; `Database.getTable` at `database.ts:2765` passes `this`. That is the only place a `Table` is constructed.

```ts
/**
 * The store that keeps this table's large content outside its rows, or undefined when the
 * table's module provides none for it. Asked of the module on each call. See
 * docs/module-content-store.md.
 */
getContentStore(): ContentStore | undefined {
	return this.module.getContentStore?.(this.db, this.schemaName, this.tableName);
}
```

There is no handle for a view, a logical table or a materialized view's defining query, because `Database.getTable` returns `undefined` for them. A host that reads a reference through one of those asks the store of the stored table the reference was written to.

### The isolation wrapper

`getContentStore` is classified `'mirrors'` in `WRAPPER_HOOK_POLICY`, with a comment giving the reason: storing and reading content are outside transactions (rule 4), so the wrapper's per-connection table of uncommitted rows has nothing to stage, and a plain forward is correct. In `IsolationModule`, declare the field `getContentStore?: (db: Database, schemaName: string, tableName: string) => ContentStore | undefined;` with a doc comment in the style of `getMappingAdvertisements` (l.847-857), and assign it in `wireSchemaLifecycleForwards` only when the wrapped module has it:

```ts
const underlyingContentStore = this.underlying.getContentStore;
if (underlyingContentStore) {
	this.getContentStore = (db, schemaName, tableName) =>
		underlyingContentStore.call(this.underlying, db, schemaName, tableName);
}
```

`test/hook-parity.spec.ts` needs no change: its `WRAPPER_HOOK_POLICY` block builds a backend with a member under every `'mirrors'` key and asserts each is absent over a backend without it and a function over one with it.

No other module in the repository wraps another, checked by reading every class and object that implements `VirtualTableModule`:

- `createIsolatedStoreModule` (`packages/quereus-store/src/common/isolated-store.ts:79`) builds an `IsolationModule` over the store module, so it gets the forward with no change.
- `makePartialHookModule` and `makeNameIndependentModule` (`packages/quereus-isolation/test/partial-hook-module.ts`) and `packages/quereus/test/no-alter-module.ts` build a module from a fixed list of an inner memory module's members. They stand for a backend that lacks hooks and need no forward.
- Every other test module is a subclass of `MemoryTableModule` or `StoreModule` and inherits whatever the base class has. `@quereus/sync`, `sync-coordinator`, the four storage plugins and `sample-plugins` contain no wrapping module.

### The error for corrupt content

```ts
// packages/quereus/src/common/errors.ts
/**
 * The bytes a store holds do not match their reference: the store's integrity check failed
 * while reading them. Carries StatusCode.CORRUPT.
 */
export class ContentCorruptError extends QuereusError {
	readonly ref: string;
	constructor(ref: string, message?: string, cause?: Error) {
		super(message ?? `Content '${ref}' is corrupt: the stored bytes do not match the reference`, StatusCode.CORRUPT, cause);
		this.name = 'ContentCorruptError';
		this.ref = ref;
		Object.setPrototypeOf(this, ContentCorruptError.prototype);
	}
}
```

Text that is not a reference needs no new class: a store reports it with `new QuereusError(message, StatusCode.MISMATCH)`, the same code the column type's `validate` produces when such text is written to a row.

The error for content that is not on this machine is NOT added here. Its status code is a maintainer's decision (`status-code-for-content-not-held-on-this-machine`), and that ticket adds the class and its documentation once answered. Until it lands, the new document says so under *Current limitations* and names no class.

## What a store guarantees

This list is the normative text of the new document's § What a store guarantees. Keep the bracketed codes in the document: the conformance suite (`content-store-conformance-suite`) cites them in its failure messages and in its table of what is checked.

**put**

- [P1] It consumes the source once, in order, and does not keep a chunk object after it has asked for the next one, because a source may reuse its buffer. Chunks may be any size, including empty.
- [P2] It holds a bounded amount of working memory whatever the content's size.
- [P3] It resolves once the content is durable on this machine, with the reference and the byte count. Zero bytes is valid content.
- [P4] Equal bytes give equal references however the source divided them, and different bytes give different references.
- [P5] If `signal` aborts or the source throws, the `put` rejects — with an error for which `isAbortError` is true, or with the source's own error unchanged — stops pulling the source and releases it (the source iterator's `return` runs), and leaves nothing readable under any reference. A later `put` of the same bytes succeeds.
- [P6] Each completed `put` starts the content's holding period again.

**stat**

- [S1] It answers from what this machine already knows without reading content bytes. With `probe: true` it may ask other machines.
- [S2] It does not fail for a well-formed reference. Content this machine knows nothing about is `locality: 'unknown'`.
- [S3] For text that is not a reference it rejects with `StatusCode.MISMATCH`.

**read**

- [D1] The call itself never throws. Every failure, a bad argument included, is delivered by the iterator.
- [D2] It checks its options with `resolveContentReadRange` before anything else (`MisuseError`), then the reference's form (`StatusCode.MISMATCH`).
- [D3] A `length` of 0 yields nothing and completes without consulting the content.
- [D4] Otherwise it yields exactly the bytes `clipContentRange` selects, in order, in chunks of the store's choosing, none of them empty. An `offset` at or past the size yields nothing and completes.
- [D5] A chunk once yielded is final: the store never writes to it again. The consumer treats it as read-only, since it may be a view of memory the store keeps.
- [D6] On a fault it ends with a typed error and yields nothing past the fault: `ContentCorruptError` when stored bytes fail the store's integrity check, the not-on-this-machine error when the bytes are not here and were not fetched, an abort error when `signal` aborts.
- [D7] There is no handle. Any number of reads of the same content may run at once. A read ends when its consumer stops, and stopping releases whatever the read held.
- [D8] `from: 'here'` never fetches from another machine, and `waitMs` bounds how long a read waits for bytes this machine lacks. A store on one machine checks `probe`, `from` and `waitMs` and otherwise ignores them, and answers only `'here'` or `'unknown'`.

**How long content is kept**

- [L1] Content stays readable on the machine it was `put` on for at least the holding period, and for as long as a committed row of a table this store serves holds its reference.
- [L2] Content that no committed row references is reclaimed after its holding period. Nothing is unlinked by hand. The contract promises no further delay after the last referencing row is removed.
- [L3] Only committed rows count. A row in an open transaction does not; behind the isolation wrapper the module does not see that row at all until commit.

**Transactions**

- [T1] `put`, `stat` and `read` take no engine lock, may run while a transaction is open on the same database, and are not part of it: a rollback does not undo a `put`.

**References the store does not hold**

- [U1] A module accepts, in a row, a well-formed reference whose content it does not hold. This is the state of a row replicated ahead of its bytes, and of a reference `put` to a different store. Reading it reports not on this machine. The engine does not try to detect it.

## Documentation

"Update existing docs" is the house rule, and `docs/doc-conventions.md` § Where new prose goes says when a topic gets its own file: a section over about 400 words becomes a satellite of its hub, named `docs/<hub>-<topic>.md`, classified in `docs/.stability.json`, and listed in the hub's "Topic documents" table. This topic is several thousand words and its hub, `docs/module-authoring.md`, is 497 words under the 12,000-word cap (measured with `wc -w` on 2026-12-11), so it is a satellite: `docs/module-content-store.md`, next to `docs/module-committed-reads.md`.

**Tier: Experimental.** No built-in module provides a store yet, two questions about the contract are with the maintainer, and the conformance suite has not run against a second implementation. Add `"docs/module-content-store.md": "Experimental"` to `docs/.stability.json`, the banner `> **Stability: Experimental** — see [Stability Tiers](stability.md#tiers).` under the H1, and one row in the `## Assignment` table of `docs/stability.md`: feature area "Content references and content stores — the `contentReference` type flag, `VirtualTableModule.getContentStore`, `Table.getContentStore`", tier Experimental, doc `module-content-store.md`.

### `docs/module-content-store.md`

Keep it under 4,000 words. Sections, in order:

1. H1 "Content References and Content Stores", the banner, and an intro that ends `A satellite of [Virtual Table Module Authoring Guide](module-authoring.md).`
2. **Rules the design keeps** — the nine rules above.
3. **What the engine adds** — the flag, the interface, the module method, the handle method; a statement that the planner and executor are unchanged.
4. **Declaring a reference type** — a registration example (below) and these points: the type is registered before any DDL that names it, normally from the module's `onRegister`; the registry is shared by every `Database` in the process; with `strict_type_names` off, an unregistered name is resolved by SQLite's affinity rules (a name containing `blob` becomes a BLOB column), so a process that forgot to register the type gets no reference column and no error; set `supportedCollations: []` and leave `isTextual` unset when the reference grammar is case-sensitive, so that neither a session `default_collation` nor the store module's default key collation (which applies to `isTextual` primary-key columns) compares references without regard to case; set `version` as for any custom type.
5. **Providing a store** — `getContentStore`, why it is synchronous and how a module with lazy storage returns a store whose methods wait, why the store belongs to the table, that it must not run SQL on the database, and that a wrapping module exposes it exactly when the wrapped one does.
6. **What a store guarantees** — the list above.
7. **The holding period** — the text under *Edge cases* below about a transaction that outlasts it, and the rule for copying a reference from another row.
8. **Reading through a view, a lens or a materialized view** — the paragraph in *The method on the table handle* above, expanded: a logical table has no storage module, so it has no store and no handle; a view or materialized view over a reference column yields the same text; the host asks the store of the stored table the reference was written to.
9. **Errors** — `ContentCorruptError`; `StatusCode.MISMATCH` for text that is not a reference; `MisuseError` for bad read options; abort errors.
10. **Current limitations** — one line each: no error class yet for content not on this machine; no built-in module provides a store; the engine names no standard reference type and fixes no grammar, so a reference from one module's store means nothing to another's; no SQL functions over references (see *Rejected alternatives*).
11. **What other systems did** — the table below.
12. **Rejected alternatives** — the bullets below.

Registration example for section 4 (a made-up grammar; the real one is the module's):

```ts
db.registerType('contentref', {
	name: 'contentref',
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	version: '1',
	validate: v => typeof v === 'string' && /^c1[a-z2-7]{52}$/.test(v),
});
```

Table for section 11, taken from each system's own documentation and not re-measured:

| System | What it did | What went wrong | Rule taken here |
|---|---|---|---|
| SQLite incremental blob I/O (`sqlite3_blob_open`) | A handle on one column of one row, by rowid | Does not work on views, virtual tables or tables without a rowid. The handle expires when anything changes the row. A value cannot change size, so a write is two steps (`zeroblob`, then write ranges). Reading the row by SQL still loads the value | Do not address content by a row's position. No ranged writes into stored content. |
| PostgreSQL TOAST | Moves a large value out of the row invisibly | Any use needs the whole value in memory, capped at 1 GB. `bytea` doubles in size as hex on the text protocol. Logical decoding emits an "unchanged TOAST" placeholder where the value should be, which every consumer must special-case | Invisible storage suits medium values, not large ones. Never put a placeholder in a row. |
| PostgreSQL large objects (`lo_*`) | A separate namespace of objects, referenced from rows by number | Deleting the row leaves the object (`vacuumlo`, `lo_manage` exist to clean up). Not carried by logical replication. Separate permissions | Content lives exactly as long as a committed row references it. |
| Oracle LOB locators | A locator in the row, read and written through `DBMS_LOB` | A write is `EMPTY_BLOB()`, then select for update, then write. A locator cannot outlive its transaction. Temporary LOBs leak until freed | No placeholder-then-fill. No handle a caller must free. |
| SQL Server `text`/`image`, then `varbinary(max)`, then FILESTREAM | Separate large types with their own read and write statements | The separate types were deprecated. FILESTREAM needs a second API and a transaction token | Do not build a second family of statements. |
| MySQL | `TINYBLOB` to `LONGBLOB`; a value must fit `max_allowed_packet` | Four types that differ only in size limit; one large value fails the whole packet | A type says what a value is, not how big it may be. |
| JDBC `setBinaryStream` | A stream bound as a statement parameter | Drivers differ and many read it all into memory. The upload runs inside the transaction, and the statement cannot be retried | Bytes are stored before the transaction, not during it. |
| MongoDB GridFS; a key to an object store kept in a row | The application or driver splits content into chunks, or stores it elsewhere and keeps a key | Not atomic with the row. Orphaned chunks and dangling keys. Abandoned uploads are kept until someone sweeps them | The storage module owns chunking, liveness and abandoned uploads. |
| Git LFS, IPFS, Fossil | A short pointer in the tracked data; bytes in a content-addressed store; Fossil calls a referenced but absent blob a *phantom* | — | A reference is a content identifier. "Known but not here" is an ordinary state. |
| W3C `Blob` | Immutable, size known up front, `slice`, `stream`, always asynchronous even for ten bytes | — | How a value is read is fixed by its type, never by its size. |

Bullets for section 12 (`### Rejected alternatives`), each one bullet in the document:

- **A handle opened by table, column and primary key (`Database.openValue`), as SQLite does.** It saves memory only if the row does not already carry the value, and a write statement reads its rows whole. It addresses a base table and a key, which a view, a lens or a decomposed table does not have. It leaves open what a handle sees of the open transaction, what happens when the row changes, and what an unclosed handle holds; those questions are why SQLite's handles expire and Oracle's locators fail across transactions.
- **A stream bound as a statement parameter, delivered to the module beside the row with `null` in the row.** `isSqlValue` refuses a class instance at every entry point. The row the module returns is what `returning`, change tracking, materialized views, foreign-key actions and events read, so each would see a NULL that is not one (PostgreSQL's "unchanged TOAST" placeholder again). The mutation statement is rebuilt from the row's values so another machine can re-execute it, and a consumed stream cannot be written into it. The upload would run under the engine's execution lock, and the statement could not be retried.
- **A lazy handle as a member of `SqlValue`** (PostgreSQL's TOAST pointer, Oracle's locator). Right if content had to be usable in expressions, but every site that tests `instanceof Uint8Array` or `typeof x === 'object'` (about a hundred in `packages/quereus/src`, counted by grep on 2026-12-11) would have to recognise it or silently treat it as JSON; comparison, collation and `LogicalType` are synchronous; and the handle would still need a text form for statements, events and sync, which is the reference.
- **Storing a plain `blob` value outside the row above a size threshold, invisibly.** The query that works on small rows would wait on a network or fail on the large one, and an update of another column would fetch the value and store it again. A module may still keep medium values outside its row structure privately, since a scan is told which columns it need not produce.
- **`zeroblob` and ranged writes into a stored value.** Two steps with a placeholder in the row between them, and immutable content cannot be written in place.
- **A capability flag beside the method.** The presence of `getContentStore` is the capability; a flag beside a method is two things that can disagree, and `ModuleCapabilities` already has five advisory flags the engine does not consult (`packages/quereus/src/vtab/capabilities.ts:40-60`).
- **Reading the method structurally instead of declaring it on `VirtualTableModule`.** A declared optional member makes the isolation wrapper's policy record fail to compile until the member is classified; a structurally read one is invisible to it.
- **An asynchronous `getContentStore`.** Every store method is already asynchronous, so a module with lazy storage loses nothing, and a synchronous method lets `Table.getContentStore()` stay synchronous and lets the schema check read presence without calling it.
- **SQL functions `content_size(ref)` and `content_locality(ref)`.** A scalar function receives only a value, so the engine would have to find the store from the column the argument came from, which contradicts "nothing in the planner or executor"; and neither result may appear in a written value, because another machine re-executing the statement would compute a different answer (docs/determinism.md). A host calls `stat`. Revisit if a consumer needs size or locality inside a query and can name how the store is chosen for an argument that is not a plain column.
- **Leaving it to each storage plugin.** It works: Optimystic's type and service do. It costs a different type name, service and error vocabulary per module, no engine check that a reference column has a store, and nothing for the store and sync packages to adopt.

### Other documents

- `docs/module-authoring.md`: one row in the "Topic documents" table: `| [Content References and Content Stores](module-content-store.md) | Keeping large content outside a table's rows: the reference-type flag, the \`ContentStore\` interface, \`getContentStore\`, what a store guarantees, and how long content is kept. |`. Add nothing else to this file; it is within 500 words of its cap and the checker prints a notice for it.
- `docs/module-capabilities.md`: add `getContentStore` to the "Method presence" list (l.18), a row to the Surface inventory (signaling: presence; unsupported path: `Table.getContentStore()` returns `undefined`; memory: —; store: —; isolation: mirrors the underlying; leveldb / indexeddb: —), and the name to the "mirrors" list (l.65).
- `docs/usage-types.md`: a new section "Working with Large Content" after "Working with BLOBs", under 300 words, with a section banner `> **Stability: Experimental** — see [Stability Tiers](stability.md#tiers).`, saying when to use a reference column instead of a `blob` column (content too large to hold in memory, or that should be fetched on demand), that it needs a storage module that provides a store, and this example, then a link to the new document:

```ts
const store = db.getTable(undefined, 'Attachment')!.getContentStore()!;
const { ref, size } = await store.put(fileStream);
await db.exec('insert into Attachment (Id, Name, ByteSize, Content) values (?, ?, ?, ?)', [id, name, size, ref]);

const row = await db.get('select Content from Attachment where Id = ?', [id]);
for await (const bytes of store.read(row.Content, { offset: 0, length: 65536 })) { /* … */ }
```

- `docs/errors.md`: a `ContentCorruptError` bullet in "Error Class Hierarchy" (thrown by a content store when the bytes it holds do not match their reference; uses `StatusCode.CORRUPT`; carries `ref`; Experimental, linking the new document).
- `docs/types.md`: one sentence of at most 25 words at the end of the paragraph that introduces `version` under "Registering Custom Types", saying a custom type may set `contentReference` and linking the new document. The file is 107 words under its cap; if `yarn docs:check` reports it over, drop the sentence.
- `packages/quereus/README.md`: add the new document to the "Module Authoring" line of the docs index as a further deep dive.
- `docs/invariants.md`: add nothing. It is 14 words under its cap, and how it grows is the open ticket `invariant-register-outgrows-word-cap`.

## Edge cases & interactions

- **A reference type declared with a physical type other than TEXT.** Refused at registration. Verified by a test (below).
- **`read` options that are negative, fractional, not finite, or past the safe-integer range; a `from` that is neither value.** `resolveContentReadRange` throws `MisuseError`. Verified by a test (below). That each store calls it, and delivers the error through the iterator, is checked by the conformance suite ticket.
- **A range at, past, or running past the end; a length of 0; content of 0 bytes.** `clipContentRange`. Verified by the same test.
- **A table whose module has no `getContentStore`.** `Table.getContentStore()` returns `undefined`. Verified by the type (`?.`) and by inspection.
- **A module that returns `undefined` for one table and a store for another.** Allowed and passed through. Inspection.
- **A module wrapped by the isolation wrapper.** The wrapper has the method exactly when the wrapped module does, and forwards to it. Verified by the existing `WRAPPER_HOOK_POLICY` test, which iterates the record. Presence is read by value, never with `in`: a mirrored hook is a declared field that the build emits as an own property valued `undefined` (the `NOTE:` at `hook-policy.ts:20-26`).
- **A host calls a store method while one of its own statements is executing**, for example reading content for each row of a `db.eval` loop. The store takes no engine lock and runs no SQL on the database, so there is nothing to wait on. A documented obligation on the module; inspection.
- **`Table.getContentStore()` on a handle kept after the table was dropped or the database closed.** The handle is a snapshot, as its class comment already says; the module decides what its store does then. Documented, not checked.
- **A transaction that stays open longer than the holding period between `put` and commit.** The store counts only committed rows [L3], so reclamation may remove the content before the row commits. The commit still succeeds, because the engine does not check, and the reference then reads as not on this machine, like any reference whose content this machine lacks [U1]. The holding period is therefore the longest a host may take between a `put` resolving and the commit of the row that holds the reference. A host that needs longer calls `put` again before committing, which starts the period again [P6] and stores nothing new [P4]. A module should state a holding period comfortably longer than its longest expected transaction. This is document text for section 7; the conformance suite ticket checks [P6] and that reclaimed content reads as not on this machine.
- **A reference copied from another row.** `insert into B select Content from A` copies references and no bytes, and is safe when A and B share a store and A's row is still committed when the insert commits. A host that reads a reference, deletes the row that held it, commits, and writes the reference elsewhere later leaves a time with no committed reference, in which the content may be reclaimed. Document text for section 7; inspection.
- **A reference written to a table on a different store than the one it was `put` to.** Well-formed, accepted, and reads as not on this machine [U1]. Document it; the engine does not detect it.
- **A reference column as a primary key, in a unique constraint, or indexed.** Ordinary text; nothing reads the flag. The sibling ticket `reference-column-refused-without-a-content-store` covers it inside its accepted-table test.
- **Hermes, browsers, NativeScript.** The interface uses `AsyncIterable<Uint8Array>` and `AbortSignal` only. Inspection: the new file imports nothing from Node and names no `Blob`, `ReadableStream` or `Buffer`.

## Tests

Two, in `packages/quereus/test/content-store-contract.spec.ts`. Everything else here is declarations, a forward and a getter, which the type checker and the existing wrapper-policy test cover.

- **`resolveContentReadRange` and `clipContentRange`**, table-driven. `undefined` gives `{ offset: 0, length: undefined }`; `{ offset: 5 }` gives `{ offset: 5, length: undefined }`; `{ offset: 0, length: 0 }` is accepted. Each of `{ offset: -1 }`, `{ offset: 1.5 }`, `{ offset: NaN }`, `{ offset: Infinity }`, `{ offset: 2 ** 53 }`, `{ length: -1 }`, `{ length: 2.5 }`, `{ waitMs: -1 }`, `{ waitMs: NaN }` and a `from` of `'nowhere'` throws `MisuseError`. Over 8 bytes: `{ offset: 4, length: 10 }` selects `[4, 8)`; `{ offset: 8 }` selects `[8, 8)`; `{ offset: 12, length: 3 }` selects `[8, 8)`; `{ offset: 0, length: 0 }` selects `[0, 0)`. Over 0 bytes, `{ offset: 0 }` selects `[0, 0)`.
- **A reference type must be text.** Registering `{ name: 'bad_ref_type', physicalType: PhysicalType.BLOB, contentReference: true }` throws a `QuereusError` whose message names the type; the same definition with `PhysicalType.TEXT` registers. Use type names no other test uses, because the registry is shared by the whole test process.

## TODO

- Add `contentReference?: true` to `LogicalType` and the registration check in `registry.ts`.
- Add `packages/quereus/src/vtab/content-store.ts` with the types and the two helpers.
- Add `getContentStore?` to `VirtualTableModule` with the doc comment above.
- Give `Table` the database and `getContentStore()`; pass `this` from `Database.getTable`.
- Add `ContentCorruptError` to `common/errors.ts`.
- Export from `packages/quereus/src/index.ts`: the types (`ContentStore`, `ContentLocality`, `ContentPutOptions`, `ContentPutResult`, `ContentStatOptions`, `ContentStat`, `ContentReadOptions`, `ContentReadRange`), `resolveContentReadRange`, `clipContentRange`, and `ContentCorruptError` on the existing errors line.
- Classify `getContentStore: 'mirrors'` in `WRAPPER_HOOK_POLICY` with its reason, and add the field and the forward to `IsolationModule`.
- Write the two tests.
- Write `docs/module-content-store.md` and make the edits listed under *Other documents*; classify the new doc in `docs/.stability.json`.
- Run `yarn docs:check`, `yarn build`, `yarn lint` and `yarn test`. `yarn docs:check` must print no over-cap failure for `module-authoring.md` or `types.md`.
