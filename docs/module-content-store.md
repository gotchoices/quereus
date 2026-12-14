# Content References and Content Stores

> **Stability: Experimental** — see [Stability Tiers](stability.md#tiers).

An application that keeps photos, video or documents in a table has every byte of them inside the row: reading or writing one value loads the whole thing into memory. This document describes the arrangement that replaces it. The row holds a short text **reference**; the table's storage module keeps the **content** — an immutable sequence of bytes of any size — outside the row, in a **content store**, and stores and reads it as a stream. The engine's part is small and declarative: a flag on the column's type, one standard column type that sets it, an interface, one optional module method, one method on the table handle, and two error classes. A satellite of [Virtual Table Module Authoring Guide](module-authoring.md).

Terms used throughout: a **reference** is the short text value a row holds; a **reference type** is a column type whose values are references — the engine registers one, `contentref`, and a storage module may register its own beside it; a **host** is the application code that calls the `Database` API; a store's **holding period** is how long it keeps content that no committed row references, counted from the end of the `put` that stored it, and each module states its own.

## Rules the design keeps

1. **A row holds a reference; content never passes through a row, a parameter, an expression or a statement record.** The reference is an ordinary text value. `SqlValue`, `UpdateArgs`, comparison, hashing, serialization, mutation statements, change capture and sync are untouched.
2. **Reading by reference is a property of the column's type, not of a value's size.** A `blob` column stays inline and whole. A query never works for small rows and fails for the one large row.
3. **Content is immutable.** Equal references mean equal bytes. Changing content means storing new content and updating the reference.
4. **Bytes are stored before the transaction that references them.** Storing is its own operation: streamed, cancellable, holding no engine lock. The statement binds the reference, so it is small, can be retried, and can be re-executed on another machine.
5. **Liveness comes from committed rows.** Nothing is unlinked by hand. Content stored and never referenced is reclaimed after the holding period.
6. **"Not on this machine yet" is its own answer**, distinct from not found, corrupt and busy.
7. **Reads are ranged, streamed and stateless.** There is no handle to open, close or leak; a read ends when its consumer stops.
8. **Size and locality are answered without reading bytes.**
9. **Bytes only.** Large text is content the application decodes. There are no character offsets.

## What the engine adds

Nothing in the planner or the executor changes. A reference column is indexed, keyed, joined, grouped, returned and replicated as the text it is.

| Addition | Where | What it is |
| --- | --- | --- |
| `LogicalType.contentReference?: true` | `types/logical-type.ts` | The marker that a type's values are references. Requires `physicalType: PhysicalType.TEXT`; `registerType` refuses anything else. Nothing in planning or execution reads it. |
| `CONTENT_REFERENCE_TYPE`, registered as `contentref` | `types/content-reference-type.ts` | The standard reference type, a built-in like TEXT. Its `validate` accepts text and nothing more: the engine fixes no reference format, so each store checks its own. |
| `ContentStore`, its option and result types | `vtab/content-store.ts` | The interface a module provides per table: `put`, `stat`, `read`. |
| `resolveContentReadRange`, `clipContentRange` | `vtab/content-store.ts` | The shared read-option check and range arithmetic every store calls, so two stores cannot differ on a bad argument or on how a range past the end is cut. |
| `VirtualTableModule.getContentStore?` | `vtab/module.ts` | The optional module method. Presence is the capability. |
| `Table.getContentStore()` | `core/table-handle.ts` | How a host reaches a table's store. |
| `ContentCorruptError` | `common/errors.ts` | The bytes do not match their reference. |
| `ContentUnavailableError` | `common/errors.ts` | The content is not held on this machine and was not fetched. |

```typescript
interface ContentStore {
  /** Store a stream. Resolves once the content is durable on this machine. */
  put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult>;
  /** What this machine knows about the content, without reading it. */
  stat(ref: string, options?: ContentStatOptions): Promise<ContentStat>;
  /** The bytes from `offset` for `length`, in order. Every failure arrives through the iterator. */
  read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array>;
}

type ContentLocality = 'here' | 'partial' | 'elsewhere' | 'unknown';

interface ContentPutResult { ref: string; size: number }
interface ContentStat { ref: string; size?: number; locality: ContentLocality }

interface ContentReadOptions {
  offset?: number;                   // first byte to yield; default 0
  length?: number;                   // how many at most; default: to the end
  from?: 'anywhere' | 'here';        // 'here' never fetches; default 'anywhere'
  waitMs?: number;                   // longest to wait for bytes this machine lacks
  signal?: AbortSignal;
}
```

The interface uses `AsyncIterable<Uint8Array>` and `AbortSignal` and nothing else from the platform — no `Blob`, `ReadableStream` or `Buffer` — so it holds on Node, browsers, React Native (Hermes) and NativeScript alike. `ContentPutOptions` carries only `signal`; `ContentStatOptions` only `probe`, which permits asking other machines. A module may return an object with more on it (pinning, durability events, access by file path); those stay specific to the module, and a host that wants them narrows the type itself.

`clipContentRange` is the second half of the pair: given a checked range and the content's byte count it returns the half-open `[start, end)` the read selects, with `start = min(offset, size)` and `end = size` when `length` is undefined, otherwise `min(offset + length, size)`. So an `offset` at or past the size selects nothing, and a range running past the end is cut at the end.

## Declaring a reference type

Two names can type a reference column. They differ in one thing: who checks that a value is a well-formed reference.

### The standard type, `contentref`

```sql
create table Attachment (Id text primary key, Name text, ByteSize integer, Content contentref);
```

`contentref` is one of the engine's built-in types, so there is nothing to register, it resolves whether `strict_type_names` is on or off, and one schema runs on every module that has a content store. It is declared as:

```typescript
{
	name: 'contentref',
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	validate: v => v === null || typeof v === 'string',
}
```

**It checks that a value is text and nothing more.** The engine fixes no reference format — each store derives references its own way — so `validate` cannot tell a reference from any other string. Text that is not a reference is accepted into a row and refused when it is **read**: `stat` and `read` reject it with `StatusCode.MISMATCH` [S3] [D2]. A host that wants a malformed reference refused by the `insert` itself declares the module's own type instead (below).

**No collation applies, and keys compare byte for byte.** `supportedCollations: []` makes `collate nocase` on such a column an error, and the type is not `collationAware`, so a `contentref` primary-key or index member keys under BINARY whatever the table's key collation is (`pkKeyCollationName`, mirrored by `resolvePkKeyCollations` in `@quereus/store`). Given no grammar, the engine assumes the strictest one it could be given: two references differing only in case are two different references.

**Nothing is coerced into a reference.** The type declares no `parse`, so a number, a blob or a JSON document written to a `contentref` column raises `StatusCode.MISMATCH` instead of being stringified into something reference-shaped.

**The name is reserved to the engine.** The type registry is process-wide and a second registration of a name replaces the first for every `Database` in the realm, so a module that registered its own definition under `contentref` would change what the standard name means everywhere, for other modules' tables included. A module registers its own name instead.

### A module's own type

A storage module may register a reference type of its own, normally from its `onRegister` hook and always before any DDL that names it. Its `validate` knows the module's grammar, so a malformed reference is refused where it is written. The grammar below is made up; the real one is the module's.

```typescript
db.registerType({
	name: 'blobref',
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	version: '1',
	validate: v => typeof v === 'string' && /^c1[a-z2-7]{52}$/.test(v),
});
```

- **The registry is process-wide.** One map is shared by every `Database` in the JavaScript realm ([types.md § Registering Custom Types](types.md#registering-custom-types)). A host running several processes registers its types in each.
- **An unregistered name becomes a BLOB column, silently**, when `strict_type_names` is off: the name is resolved by SQLite's affinity rules, and a name containing `blob` lands on BLOB. A process that forgot to register the type therefore gets no reference column and no error. Turn `strict_type_names` on, or register from `onRegister` so the module cannot be used without its type. This cannot happen to `contentref`, which is always registered.
- **Set `supportedCollations: []` and leave `isTextual` unset** when the reference grammar is case-sensitive. Otherwise a session `default_collation`, or the store module's default key collation (which applies to `isTextual` primary-key columns), could compare two references without regard to case and call distinct content equal.
- **Set `version`** as for any custom type, so a maintained table whose body uses the type has a derivation stamp. `contentref` needs none: derivation stamps skip the engine's own types, whose behaviour is versioned with the engine.

A schema that names a module's own type runs only where that type is registered. A process that wants the same DDL against another module — a memory table in a test, say — registers the name itself, and cannot host two modules whose reference types share a name but differ in format. `contentref` is the portable spelling; a module's own name is the checked one.

## Providing a store

```typescript
interface VirtualTableModule {
  getContentStore?(db: Database, schemaName: string, tableName: string): ContentStore | undefined;
}
```

**Presence of the method is the capability**, read by value (`typeof module.getContentStore === 'function'`) — there is no flag beside it. Return `undefined` for a table that keeps no content outside its rows; returning a store for one table and `undefined` for another is normal.

**It is synchronous, and must do no I/O.** Every `ContentStore` method is already asynchronous, so a module that resolves a table's storage lazily returns a store whose methods await that resolution. This keeps `Table.getContentStore()` synchronous and lets a schema check read presence without calling it.

**The store belongs to the table**, not the module, because a reference means something only where its bytes are kept: two tables on two networks have two stores. `schemaName` and `tableName` arrive in their stored spelling, as for `getBackingHost` ([module-authoring.md § Identifier casing in module-facing calls](module-authoring.md#identifier-casing-in-module-facing-calls)).

**Neither the method nor the store's methods may run SQL on `db`.** A host may call them while a statement of its own is executing — reading content for each row of a `db.eval` loop, for instance. The store takes no engine lock, so there is nothing to wait on, and a store that issued SQL would deadlock against the caller's own statement.

**A module that wraps another exposes the method exactly when the wrapped module has it.** `IsolationModule` does: `getContentStore` is classified `'mirrors'` in its `WRAPPER_HOOK_POLICY` and assigned in the constructor only when the underlying has it ([module-capabilities.md](module-capabilities.md)). Storing and reading content are outside transactions (rule 4), so the wrapper's per-connection table of uncommitted rows has nothing to stage and a plain forward is correct.

## Where a reference column may be declared

A table a user declares, and can write to, may have a column of a reference type only if its module has a content store. Otherwise the table would accept references to content nobody keeps, and the row and the content it names would drift apart with nothing to notice. The engine refuses the declaration, naming the column, its type and the module:

```
Cannot create table 'Attachment': column 'Content' of table 'main.Attachment' has type 'contentref',
which references content kept outside the row, and module 'store' provides no content store
```

Four statements are checked, each before it changes anything, so a refusal leaves no storage behind and no column half-altered: `create table`, `alter table … add column`, `alter table … alter column … set data type` (the new type is what is checked, so retyping *away* from a reference type always passes), and `alter table … drop maintained`. Each raises `StatusCode.UNSUPPORTED`, the code the engine already uses when a module lacks an optional ability. The remedy is a module with a store, or a different column type.

**The check reads only whether the module has the method**, by value (`typeof module.getContentStore === 'function'`). It never calls it: at `create table` the table does not exist yet, so there is nothing to ask about. A module that provides stores for only some of its tables therefore passes, and refuses the others itself from its own `create` or `alterTable`.

**A materialized view, and a table declared `create table … maintained as select …`, is not checked.** Its rows are computed, a user cannot write to it, and every reference in it was written first to a source table that *was* checked — a host reads the content through that source table's store, as it does for a view. Checking the derived table would forbid a materialized view over a reference column unless the view's own module could keep content, for no benefit. `alter table … drop maintained` is the moment such a table becomes ordinary and writable, which is why it is one of the four.

**Reopening a stored catalog is not checked**, following the rule the neighbouring create-time guards keep: a catalog written before a guard existed must still open. Two legitimate histories lead there — the type was registered without `contentReference` when the table was created and a later release of the module that owns the type added the flag; or the type name was not registered at all, so the column was typed by the name-affinity rules and a later process registered the name as a reference type. Such a table opens, reads and writes as before, and `Table.getContentStore()` answers `undefined` for it. New declarations on it are checked like any other, so adding a second reference column is refused. That includes the declarations the engine issues on the user's behalf: on a module that declines an in-place re-key, `alter table … alter primary key` rebuilds the table through a shadow `create table`, which this check refuses — reported against the user's table, with the original and its rows untouched.

## What a store guarantees

Normative. The bracketed codes are cited by the conformance suite's failure messages.

### `put`

- **[P1]** It consumes the source once, in order, and does not keep a chunk object after it has asked for the next one, because a source may reuse its buffer. Chunks may be any size, including empty.
- **[P2]** It holds a bounded amount of working memory whatever the content's size.
- **[P3]** It resolves once the content is durable on this machine, with the reference and the byte count. Zero bytes is valid content.
- **[P4]** Equal bytes give equal references however the source divided them, and different bytes give different references.
- **[P5]** If `signal` aborts or the source throws, the `put` rejects — with an error for which `isAbortError` is true, or with the source's own error unchanged — stops pulling the source and releases it (the source iterator's `return` runs), and leaves nothing readable under any reference. A later `put` of the same bytes succeeds.
- **[P6]** Each completed `put` starts the content's holding period again.

### `stat`

- **[S1]** It answers from what this machine already knows without reading content bytes. With `probe: true` it may ask other machines.
- **[S2]** It does not fail for a well-formed reference. Content this machine knows nothing about is `locality: 'unknown'`.
- **[S3]** For text that is not a reference it rejects with `StatusCode.MISMATCH`.

### `read`

- **[D1]** The call itself never throws. Every failure, a bad argument included, is delivered by the iterator. Declaring `read` as an `async function*` is what satisfies this: nothing in the body runs — the option check of [D2] included, which throws — until the consumer's first `next()`. A `read` that checks its options before returning an iterator breaks this rule.
- **[D2]** It checks its options with `resolveContentReadRange` before anything else (`MisuseError`), then the reference's form (`StatusCode.MISMATCH`).
- **[D3]** A `length` of 0 yields nothing and completes without consulting the content.
- **[D4]** Otherwise it yields exactly the bytes `clipContentRange` selects, in order, in chunks of the store's choosing, none of them empty. An `offset` at or past the size yields nothing and completes.
- **[D5]** A chunk once yielded is final: the store never writes to it again. The consumer treats it as read-only, since it may be a view of memory the store keeps.
- **[D6]** On a fault it ends with a typed error and yields nothing past the fault: `ContentCorruptError` when stored bytes fail the store's integrity check, `ContentUnavailableError` when the bytes are not here and were not fetched, an abort error when `signal` aborts.
- **[D7]** There is no handle. Any number of reads of the same content may run at once. A read ends when its consumer stops, and stopping releases whatever the read held.
- **[D8]** `from: 'here'` never fetches from another machine, and `waitMs` bounds how long a read waits for bytes this machine lacks. A store on one machine checks `probe`, `from` and `waitMs` and otherwise ignores them, and answers only `'here'` or `'unknown'`.

### How long content is kept

- **[L1]** Content stays readable on the machine it was `put` on for at least the holding period, and for as long as a committed row of a table this store serves holds its reference.
- **[L2]** Content that no committed row references is reclaimed after its holding period. Nothing is unlinked by hand. The contract promises no further delay after the last referencing row is removed.
- **[L3]** Only committed rows count. A row in an open transaction does not; behind the isolation wrapper the module does not see that row at all until commit.

### Transactions

- **[T1]** `put`, `stat` and `read` take no engine lock, may run while a transaction is open on the same database, and are not part of it: a rollback does not undo a `put`.

### References the store does not hold

- **[U1]** A module accepts, in a row, a well-formed reference whose content it does not hold. This is the state of a row replicated ahead of its bytes, and of a reference `put` to a different store. Reading it ends with `ContentUnavailableError`. The engine does not try to detect it.

## Checking a store: the conformance suite

`runContentStoreConformance`, exported from `@quereus/quereus` (`src/vtab/test-support/content-store-conformance.ts`), is the runnable form of the list above. It is framework-agnostic — it throws one `Error` on failure and returns a result object on success — so it runs under Mocha, Vitest or a plain script.

```ts
import { runContentStoreConformance } from '@quereus/quereus';

const result = await runContentStoreConformance({
	createStore: async () => ({ store: await openMyStore(), unheldReference, malformedReference }),
});
// result.skipped lists the cases that need a hook this call did not supply
```

It runs **every** case and reports all failures in one error, each on its own line as `[codes] case name: what was expected and what happened`. `createStore` is called once per case, so a fault in one case cannot change another; the stores may share storage, since every case uses bytes no other case uses. `largeContentBytes` (default 1048576, minimum 4096) sizes the content the range and streaming cases use — set it above the store's own chunk size so a range crosses a chunk boundary.

Beyond `store`, every field of the object `createStore` returns is optional, and a case that needs an absent one is reported in `result.skipped` with the hook's name rather than passed: `unheldReference` and `malformedReference` (a well-formed reference the store does not hold, and text its reference type rejects), `damage` (change a stored byte behind the store's back, so the integrity check fails), `reopen` (a store over the same storage, as after a restart), `lifetime` (`reclaim`, `expireHolding`, `addReference`, `removeReference`), `transaction` (`begin`, `rollback`), and `dispose`. **The suite never reads a clock and never waits for real time**: a store whose holding period is real time is given one the `expireHolding` hook can advance, and the caller's test framework supplies the timeout for a store that hangs.

| Code | Checked by |
| --- | --- |
| [P1] | `put: buffer-reusing source round-trips` |
| [P2] | Not checked — working-memory use is not observable from outside the store. The buffer-reusing source of [P1] catches the commonest violation, a store that keeps chunk objects. |
| [P3] | `put: buffer-reusing source round-trips`, `put: empty content`, `read: after a restart` (`reopen`) |
| [P4] | `put: equal bytes give equal references`, `put: different bytes give different references`, `put: two at once of the same bytes`, `put: empty content` (no chunks and only-empty chunks are the same zero bytes) |
| [P5] | `put: source failure is passed on`, `put: abort stops and releases the source`, `put: signal already aborted`. Its last clause — a failed `put` leaves nothing readable — is not checked: nobody was given a reference to probe. That the source iterator's `return` runs is checked only for an abort, where the source is still live: a store written as `for await (const chunk of source)` does not call `return` when the source's own `next` throws, since the iterator completed itself, and the suite does not insist it does. |
| [P6] | `lifetime: a repeated put starts the holding period again`, `lifetime: content can be stored again after it was reclaimed` (`lifetime`) |
| [S1] | Not checked — whether `stat` read content bytes is not observable on every platform. |
| [S2] | `stat: content held here`, `stat: reference not held` (`unheldReference`) |
| [S3] | `stat: malformed reference` (`malformedReference`) |
| [D1] | `read: bad options arrive through the iterator` |
| [D2] | `read: bad options arrive through the iterator`, `read: options are checked before the reference` (`malformedReference`) |
| [D3] | `read: ranges`, `read: reference not held` (`unheldReference`) |
| [D4] | `read: ranges` |
| [D5] | `read: yielded chunks are final` |
| [D6] | `read: signal already aborted`, `read: the signal aborts mid-read`, `read: reference not held` (`unheldReference`), `read: damaged content` (`damage`). The mid-read case is vacuous for a store that answers the whole content in one chunk, since there is then no moment between chunks to abort in. A second read of damaged content may end with `ContentUnavailableError` instead of `ContentCorruptError`: a store may quarantine content a read found corrupt. |
| [D7] | `read: two at once`, `read: a consumer that stops early`. Its last clause — stopping releases what the read held — is only observed as "later reads still work". |
| [D8] | `read: single-machine options on held content`. That `from: 'here'` never fetches and that `waitMs` bounds a wait are not checked: they need a second machine and a measurement of real time. A store that spans machines needs its own tests for them. |
| [L1] | `lifetime: kept through reclamation inside the holding period`, `lifetime: kept while a committed row references it` (`lifetime`) |
| [L2] | `lifetime: unreferenced content is reclaimed`, `lifetime: reclaimed after the last reference is removed` (`lifetime`) |
| [L3] | Not checked — the suite reaches rows only through `addReference`, which is defined as a commit. That an uncommitted row keeps nothing alive is the module's to test, including behind the isolation wrapper, where it does not see the row until commit. |
| [T1] | `transaction: a rollback does not undo a put` (`transaction`), as far as one open transaction goes. |
| [U1] | `stat: reference not held`, `read: reference not held` (`unheldReference`). That a module accepts such a reference **in a row** is not checked: that is a property of the module's tables, not of the store. |

## The memory module's store

The memory module (`src/vtab/memory/content-store.ts`) provides a store, so a reference column can be declared, stored to and read back on a plain `Database` with no plugin loaded. **It is for tests and small in-memory use**: the content sits in JavaScript memory and is gone with the process.

**One store per module instance.** `getContentStore` answers the same object for every table the instance holds, and `undefined` for a name it does not hold, so all of an instance's tables share one heap of content. `insert into B select Content from A` therefore copies no bytes between two of its tables, and content stays live while a committed row of *any* of them holds the reference. Each `Database` constructs its own instance, so by default a store is per database; a second `MemoryTableModule` is a second, separate store.

**References are `mem1-` followed by 43 characters** — the content's SHA-256 digest in unpadded base64url (`util/sha256.ts`, `util/hash.ts`). A pure function of the bytes, so [P4] holds by construction and a repeated `put` of the same content stores nothing new. The prefix is this store's own: a reference from another store is refused as malformed rather than reported as content this machine does not hold. **Columns are declared `contentref`**, the engine's built-in type; this store registers none of its own, so one schema runs against a plugin's store in production and the memory store in a test.

**The holding period is ten minutes** by default, and configurable along with the clock it is measured against, the block size and a byte limit (`MemoryContentStoreOptions`). A reclamation sweep runs at the start of a `put` when one is due, and whenever a host calls the store's own `reclaim()` — **never on a timer**, which would keep a Node process alive and behave differently on each platform. A sweep asks which references are live by scanning the committed rows of the instance's tables, so a rollback, a rolled-back savepoint, a `drop table` and an `alter` that adds a reference column are all correct with no code of their own. Two consequences: content no committed row references is reclaimed within *two* holding periods of its `put` rather than exactly one, which is what [L2] allows; and a process that stores content once, never stores again and never calls `reclaim()` keeps it until it exits.

**No integrity check and no restart.** Bytes in JavaScript memory cannot change but for a bug, and verifying on read would mean re-hashing the whole content every time, so there is no `ContentCorruptError` here and no `damage` hook; nothing survives the process, so there is no `reopen` hook either. The conformance run skips exactly `read: damaged content` and `read: after a restart` for those two reasons, and passes every other case.

## The holding period

The holding period is the longest a host may take between a `put` resolving and the commit of the row that holds the reference. A store counts only committed rows [L3], so a transaction that stays open longer than the period may have its content reclaimed before the row commits. The commit still succeeds — the engine does not check — and the reference then reads as not on this machine, like any reference whose content this machine lacks [U1]. A host that needs longer calls `put` again before committing, which starts the period again [P6] and stores nothing new [P4]. A module should state a holding period comfortably longer than its longest expected transaction.

**Copying a reference from another row** copies no bytes. `insert into B select Content from A` is safe when A and B share a store and A's row is still committed when the insert commits: the content is live throughout. A host that instead reads a reference, deletes the row that held it, commits, and writes the reference elsewhere later leaves a window with no committed reference, in which the content may be reclaimed.

## Reading through a view, a lens or a materialized view

`Database.getTable` returns a handle only for a stored table whose module is registered; for a view, a logical (lens) table, or an unknown name it returns `undefined`. A logical table has no storage module, so it has no store and no handle. A view or materialized view over a reference column yields the same reference text as the stored table does, and so does a replicated copy of the row.

So the host asks the **store of the stored table the reference was written to**, and reads the content through that handle whatever relation the reference arrived through.

## Errors

| What happened | What a store raises |
| --- | --- |
| The stored bytes fail the store's integrity check | `ContentCorruptError` (`StatusCode.CORRUPT`, carries `ref`) — see [errors.md](errors.md) |
| The content is not on this machine and was not fetched | `ContentUnavailableError` (`StatusCode.UNAVAILABLE`, carries `ref` and `locality`) — see [errors.md](errors.md) |
| The text is not a reference at all | `new QuereusError(message, StatusCode.MISMATCH)` — the same code a reference type's `validate` produces when such text is written to a row |
| A read's options are out of range | `MisuseError`, from `resolveContentReadRange`, delivered through the read's iterator [D1] |
| The caller's `signal` aborted | An error for which `isAbortError` is true |

## Current limitations

- **Only the memory module provides a store** (see the section above). `@quereus/store` does not: a persistent table keeps a reference column's value inline in its row JSON like any other text, so content put to the memory store is not persisted with the row that names it.
- **Nothing sends references separately on the wire.** Sync replicates the reference text as an ordinary column value and never fetches the content behind it, so a peer receiving such a row holds a reference whose content is not on its machine [U1].
- **No two stores share a reference format**, so a reference means nothing outside the store it came from — the `mem1-` prefix above is deliberately the memory store's own.
- **The surface stays Experimental** ([stability.md](stability.md#tiers)). Beta asks for a surface that is complete, tested and used in earnest; there is one in-tree store, no persistent one, nothing on the wire, and no real use yet.
- **The engine names a standard reference type but fixes no reference format.** `contentref` makes a schema portable; the bytes behind a reference stay each store's own, so a reference from one module's store means nothing to another's, and the standard type's `validate` cannot refuse text that is not a reference — a read does ([S3], [D2]).
- **There are no SQL functions over references** — no `content_size(ref)` or `content_locality(ref)`. A host calls `stat`. See *Rejected alternatives*.

## What other systems did

Taken from each system's own documentation; not re-measured here.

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

## Rejected alternatives

- **A handle opened by table, column and primary key (`Database.openValue`), as SQLite does.** It saves memory only if the row does not already carry the value, and a write statement reads its rows whole. It addresses a base table and a key, which a view, a lens or a decomposed table does not have. It leaves open what a handle sees of the open transaction, what happens when the row changes, and what an unclosed handle holds; those questions are why SQLite's handles expire and Oracle's locators fail across transactions.
- **A stream bound as a statement parameter, delivered to the module beside the row with `null` in the row.** `isSqlValue` refuses a class instance at every entry point. The row the module returns is what `returning`, change tracking, materialized views, foreign-key actions and events read, so each would see a NULL that is not one (PostgreSQL's "unchanged TOAST" placeholder again). The mutation statement is rebuilt from the row's values so another machine can re-execute it, and a consumed stream cannot be written into it. The upload would run under the engine's execution lock, and the statement could not be retried.
- **A lazy handle as a member of `SqlValue`** (PostgreSQL's TOAST pointer, Oracle's locator). Right if content had to be usable in expressions, but every site that tests `instanceof Uint8Array` or `typeof x === 'object'` (about a hundred in `packages/quereus/src`, counted by grep on 2026-12-11) would have to recognise it or silently treat it as JSON; comparison, collation and `LogicalType` are synchronous; and the handle would still need a text form for statements, events and sync, which is the reference.
- **Storing a plain `blob` value outside the row above a size threshold, invisibly.** The query that works on small rows would wait on a network or fail on the large one, and an update of another column would fetch the value and store it again. A module may still keep medium values outside its row structure privately, since a scan is told which columns it need not produce.
- **`zeroblob` and ranged writes into a stored value.** Two steps with a placeholder in the row between them, and immutable content cannot be written in place.
- **A capability flag beside the method.** The presence of `getContentStore` is the capability; a flag beside a method is two things that can disagree, and `ModuleCapabilities` already has five advisory flags the engine does not consult.
- **Reading the method structurally instead of declaring it on `VirtualTableModule`.** A declared optional member makes the isolation wrapper's policy record fail to compile until the member is classified; a structurally read one is invisible to it.
- **An asynchronous `getContentStore`.** Every store method is already asynchronous, so a module with lazy storage loses nothing, and a synchronous method lets `Table.getContentStore()` stay synchronous and lets the schema check read presence without calling it.
- **SQL functions `content_size(ref)` and `content_locality(ref)`.** A scalar function receives only a value, so the engine would have to find the store from the column the argument came from, which contradicts "nothing in the planner or executor"; and neither result may appear in a written value, because another machine re-executing the statement would compute a different answer ([determinism.md](determinism.md)). A host calls `stat`. Revisit if a consumer needs size or locality inside a query and can name how the store is chosen for an argument that is not a plain column.
- **Fixing the reference format in the engine as well as the name**, so a reference means the same bytes in every store and content could move between them. The format is more than a hash: a content identifier of this kind covers a tree of chunks, so the engine would own the hash function, the chunk size and the tree layout, and could change none of them afterwards without invalidating stored references. It also needs a collision-resistant hash that runs on Node, browsers, Hermes and NativeScript, which the engine now has (`util/sha256.ts`), but that is the smallest part of the problem. And every module would have to adopt it, including ones whose storage already has a native content address. Decided with one store implemented; revisit when two stores want content to move between them.
- **A synchronous `ContentStore.isReference(text)` the write path calls**, so the standard type could refuse a malformed reference at the `insert` rather than at the read. It puts a store call in row execution, which is what rule "nothing in the planner or executor" exists to prevent; and behind the isolation wrapper the module does not see the row until commit, so for the arrangement most hosts run the refusal would arrive at commit rather than at the statement anyway. A host that wants statement-time refusal declares the module's own reference type, whose `validate` already does it.
- **Leaving it to each storage plugin.** It works — a module outside this repository has already built the storage part for its own tables. It costs a different type name, service and error vocabulary per module, no engine check that a reference column has a store, and nothing for the store and sync packages to adopt.
