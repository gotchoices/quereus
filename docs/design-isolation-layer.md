# Isolation Layer Design

## Overview

This document describes a **generic transaction isolation layer** that can wrap any `VirtualTableModule` to provide ACID transaction semantics with read-your-own-writes and savepoint support. It does **not** provide snapshot isolation or write-write conflict detection — see [Isolation Level Provided](#isolation-level-provided) below.

The goal is to decouple **storage** concerns from **isolation** concerns:

- **Storage modules** (memory, LevelDB, IndexedDB, custom) focus on persistence and indexing
- **Isolation layer** provides consistent transaction semantics across all modules

This enables module authors to implement simple read/write logic while getting full transaction support "for free."

---

## Topic documents

| Document | Covers |
| --- | --- |
| [Isolation Layer — Challenges and Mitigations](design-isolation-challenges.md) | The six hard problems this design has to solve, and what the layer does about each: merge iteration, cursor validity during mutation, commit failure recovery, per-read overlay overhead, large-transaction storage, and DDL against a table other connections hold overlays on (including the overlay poison rules). |

---

## Motivation

### Current State

The memory virtual table module (`@quereus/quereus`) implements its own transaction isolation using `inheritree` B+Trees with copy-on-write inheritance. This works well but:

1. The isolation logic is tightly coupled to the storage implementation
2. Other modules (store, sync, custom) must re-implement isolation from scratch
3. Each implementation has different semantics and edge cases

The store modules (`quereus-store`) currently have no read isolation—queries see committed data only, not pending writes from the current transaction.

### Desired State

A composable isolation layer that:

- Wraps any underlying module transparently
- Provides read-your-own-writes isolation semantics (not a stable snapshot — see below)
- Handles savepoints via nested layers
- Is well-tested in one place rather than per-module

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                   IsolationModule                        │
│                                                          │
│  ┌────────────────────────────────────────────────────┐ │
│  │         Overlay Module (e.g., memory vtab)         │ │
│  │                                                     │ │
│  │  - Stores pending inserts, updates, tombstones     │ │
│  │  - Supports range scans, index lookups, etc.       │ │
│  │  - Savepoints via module's own transaction support │ │
│  │  - Any module that supports isolation can serve    │ │
│  └────────────────────────────────────────────────────┘ │
│                          │                               │
│                          │ row-level merge               │
│                          ▼                               │
│  ┌────────────────────────────────────────────────────┐ │
│  │           Underlying Module (any)                   │ │
│  │                                                     │ │
│  │  - LevelDB / IndexedDB store                       │ │
│  │  - Custom module without isolation                 │ │
│  │  - Any VirtualTableModule supporting query/update  │ │
│  └────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────┘
```

### Key Principle: Row-Level Composition

The isolation layer operates purely at the **row level**, merging query results from two modules:

1. **Overlay module** — Stores uncommitted changes (inserts, updates, deletes as tombstones)
2. **Underlying module** — Stores committed data

Both modules are accessed through the standard `VirtualTable` and `VirtualTableConnection` interfaces. The isolation layer has no knowledge of BTrees, blocks, LevelDB, or any implementation details.

### Why Use a Module as Overlay Storage?

Using an existing module for overlay storage provides:

- **Range scan support** — The overlay module already implements efficient range iteration
- **Secondary index support** — The overlay module maintains its own indexes
- **Savepoint support** — The overlay module's transaction semantics handle savepoints
- **Consistency** — Same query semantics for overlay and underlying data

The isolation layer's only job is merging two row streams.

### Overlay Module Selection

The overlay module is configurable and can be any module that supports isolation:

| Overlay Module | Use Case |
|----------------|----------|
| Memory vtab | Default; fast, ephemeral, suitable for most transactions |
| LevelDB/IndexedDB | Large transactions, crash recovery of uncommitted work |
| Same as underlying | Uniform storage, useful for testing |

The key requirement is that the overlay module must support the capabilities needed for isolation (particularly savepoints if the isolation layer exposes savepoint support).

### Per-Connection Overlay Architecture

The isolation layer uses a **per-connection overlay** architecture:

```
IsolationModule
├── underlyingTables: Map<"schema.table", UnderlyingTableState>
│   └── underlyingTable (shared across all connections)
│
└── connectionOverlays: Map<"dbId:schema.table", ConnectionOverlayState>
    ├── Connection 1: overlayTable, hasChanges
    ├── Connection 2: overlayTable, hasChanges
    └── ...
```

**Key properties:**

1. **Underlying tables are shared** — All connections read from the same committed data
2. **Overlays are per-connection** — Each database instance gets its own overlay per table. Catalogs are per-connection too: when one connection ALTERs a shared table, the others' next connect to it fails with `SCHEMA` (see [schema.md § Catalogs are per connection](schema.md#catalogs-are-per-connection)); a foreign overlay stranded by the ALTER is poisoned separately, so its commit still throws `CONSTRAINT`
3. **Overlays are created lazily** — No memory overhead until first write in a transaction
4. **Schema is discovered lazily** — Supports modules that load schema from persistent storage

This architecture ensures:
- Read-your-own-writes: A connection sees its own uncommitted changes
- Isolation: Other connections don't see uncommitted changes
- Efficiency: No overlay created for read-only transactions

#### Table identity: the connect-time name is authoritative

Both maps above are keyed on the same `(schemaName, tableName)` pair, and the commit flush
(`commitConnectionOverlays`) crosses between them: it strips the `dbId:` prefix from an overlay
key and looks the remainder up in `underlyingTables`. If the two maps ever key the same table
differently, that lookup misses and the staged rows are dropped — while the commit still reports
success.

The single identity for a table is therefore the `(schemaName, tableName)` pair passed to
`IsolationModule.create()` / `.connect()`, threaded into `IsolatedTable`'s constructor and used
for every keyed lookup it performs (overlay, pre-overlay savepoints, in-flight build coalescing,
the registered connection's qualified name).

`IsolatedTable` must **never** take its identity from `underlyingTable.schemaName` /
`.tableName`. `VirtualTable.tableName` is contracted bare (see `packages/quereus/src/vtab/table.ts`),
but an underlying module may violate that and report a schema-qualified name — `lamina-quereus`
does, using the field as a catalogue lookup key. Keying off the connect-time pair makes the two
maps agree by construction, whatever the underlying self-reports.

The same reasoning rules out keying off `underlyingTable.tableSchema` — that field is documented
as possibly populated lazily by the underlying module, so it may be absent at construction time.

#### Invariant: every staged overlay resolves to an underlying table at commit

Keying the two maps consistently is necessary but not sufficient — the entries must also both
still *exist* when `commitConnectionOverlays` crosses between them. The table-lifecycle hooks are
what keep that true, and each has to do explicit work:

- **`destroy()` (DROP TABLE)** removes the `underlyingTables` entry, so it also resolves the
  `connectionOverlays` and `preOverlaySavepoints` entries for that table across **every** db id.
  DROP TABLE is not transaction-scoped: the table is gone for all connections, so no overlay
  against it can ever be flushed. Who gets told differs by overlay. The **dropping connection's
  own** overlay is discarded silently (it issued the DROP). A **foreign** overlay with staged rows
  is **poisoned** and kept — sweeping it let that connection commit against an empty overlay set
  and report success after its rows were discarded, which is silent cross-connection data loss. A
  **foreign** overlay with no staged rows is discarded; nothing is lost. `preOverlaySavepoints` is
  swept for every key whose overlay did not survive (without this the single-table case leaked the
  overlay and its savepoint set for the lifetime of the `Database`); a surviving poisoned overlay
  keeps its set, which its owner's rollback reaps. See
  [*ALTER / DROP overlay poison*](design-isolation-challenges.md#alter--drop-overlay-poison).
- **ALTER TABLE … RENAME TO** evicts the cached underlying handle for the old name (the underlying
  module may have closed it — `StoreModule` closes and re-opens stores during a rename) and
  re-keys any staged overlay onto the new name. That one step (`adoptRename`) runs from
  **`renameTable()` when the underlying has that hook** and from **`finalizeRename()` when it does
  not** — exactly one route per rename. `renameTable`'s presence mirrors the underlying's, because
  the engine reads it as "this module can rename" and refuses an `alter primary key` rebuild
  without it; absence is still a working rename — a backend filing storage by a module argument
  needs no work — so the bookkeeping cannot travel with the hook. It must **re-connect** a fresh
  underlying under the new name whenever it carried an overlay across, using
  the vtab module name and args from the renamed table's catalog entry — found under the **old**
  name on the `renameTable` route (the engine swaps the catalog only *after* that hook returns) and
  under the **new** name on the `finalizeRename` route. With no overlay carried across there is
  nothing to flush, so the eviction alone suffices and the next `connect()` re-resolves lazily.
  It deliberately does **not** re-key `preOverlaySavepoints`: that set is maintained and cleared by
  the callbacks of the `IsolatedTable` the registered `IsolatedConnection` was built from, and that
  instance keeps the pre-rename name for the rest of the transaction. Moving the set would leave the
  old-name instance clearing a key nobody owns while the moved set leaked into the next transaction,
  where a matching `rollback to savepoint` depth would wrongly discard that transaction's overlay.
  The first statement after the rename registers a new connection under the new name and
  `Database.registerConnection` replays the active savepoint stack onto it, so nothing is lost.

A staged overlay (`hasChanges === true`) that still fails to resolve at commit is a violation of
this invariant, and `commitConnectionOverlays` raises `StatusCode.INTERNAL`. It never silently
drops the rows: doing so reported a *successful* commit that persisted nothing, and — because the
skipped overlay also never reached the clear-loop — left a zombie overlay that kept merging into
every later read on that `Database`, so the connection that lost the data was the last to notice.
A **clean** overlay (`hasChanges === false`) that fails to resolve staged nothing, so it is simply
discarded.

The invariant has a second dependency that lives outside this layer: **the wrapper's registered
`IsolatedConnection` must survive the underlying module's rename.** `Database` commits by calling
`commit()` on every registered connection — the loop is name-agnostic — so that connection is the
only thing that ever drives `commitConnectionOverlays`. An underlying module that evicts *every*
connection registered under the old table name (rather than only the ones it created itself)
therefore deletes the sole path from the staged overlay to storage, and the commit reports success
having written nothing. `StoreModule.renameTable` therefore evicts on class identity (`instanceof
StoreConnection`) *and* an exact qualified-name match, never on the name alone. See **Evicting
connections on `renameTable`** in [`module-authoring-transactions.md`](module-authoring-transactions.md#connection-registration) — the same rule binds
any module that means to be wrappable.

#### Mid-transaction rename on a store-backed table is a partial commit

`StoreModule.renameTable` DDL-commits its module-wide `TransactionCoordinator` — every table's
pending ops, not only the renamed table's — before it relocates the physical stores, because a
directory move cannot be rolled back through the coordinator. So an `alter table … rename to`
issued inside a transaction against a store-backed table *is*, by construction, a partial commit
of the store module's pending writes. Every other schema change that commits the coordinator
([Store § DDL that implicitly commits](store.md#ddl-that-implicitly-commits)) is one too.

What the coordinator holds in mid-transaction is the rows derived for store-hosted materialized views, which reach the store directly while their source rows are staged in overlays. Committed alone, they would stay after a `rollback` removed the source rows. So the store calls `beforeEarlyCommit` first, a hook the wrapper sets on the module it wraps. `IsolationModule` then applies every overlay of that database to its underlying table without committing, and drops the overlays. The store's commit covers both.

A `rollback` after that finds no overlay with those rows and does not remove them. It discards only what was staged since. The savepoints open at that point are recorded as older than the table's next overlay, so a `rollback to` one of them discards that overlay whole. If a row cannot be applied, the statement fails and the overlays are poisoned: applying them again at commit would write some rows twice, so the transaction can only be rolled back.

When the coordinator holds nothing, the store commits nothing and does not call the hook. The overlays stay staged, a rename carries the renamed table's overlay to its new name, and a `rollback` discards them.

---

## Isolation Level Provided

It's worth being precise about what level of isolation this layer actually delivers,
since "MVCC-style" and "isolation layer" can suggest snapshot isolation. It does not
provide that. The actual guarantee is **read-committed reads plus read-your-own-writes**:

- **Read-your-own-writes** — a connection always sees its own uncommitted overlay
  changes (inserts/updates/deletes it has staged but not yet committed).
- **Reads of shared state are live, not a snapshot** — the merged read path
  (`IsolatedTable.query`) merges the overlay against the *live* underlying table on
  every read, and the underlying table is shared across all connections. If another
  connection commits between two reads in this transaction, the second read can
  observe that commit. There is no point-in-time view captured at `BEGIN`.
- **No write-write conflict detection** — this layer does not detect when two
  connections write the same row in overlapping transactions. At commit, each
  connection's overlay is flushed to the underlying independently. For a **column**
  both changed, whichever connection flushes last wins, silently overwriting the
  other's value. A column only the other connection changed keeps that connection's
  value ([Changed columns](#changed-columns)).
- **Snapshotting, if needed, is the underlying module's job** — a module wrapped by
  this layer (the `underlying` module) is free to provide its own stable-snapshot
  reads; the isolation layer neither provides nor blocks that. If a consumer needs
  guaranteed snapshot isolation on top of a non-snapshotting underlying module, the
  intended extension point is an optional snapshotting pass-through module inserted
  *below* the isolation layer — no such module exists today.

This is intentional scope, not a gap to be closed here: this layer's job is
read-your-own-writes plus savepoints on top of an arbitrary underlying module: not
cross-connection consistency, which is a storage-layer concern.

---

## Core Concepts

### Overlay Storage

The overlay is a virtual table instance (typically from the memory vtab module) that stores uncommitted changes for a connection. It mirrors the schema of the underlying table, including:

- Primary key columns
- All data columns
- Secondary indexes

The overlay table has two additional private columns: a marker to distinguish tombstones (deleted rows) from regular rows, and the list of columns the transaction changed in the row.

### Change Types

The overlay stores three types of changes as rows:

1. **Insert** — New row not present in underlying module (stored as regular row)
2. **Update** — Modified row replacing one in underlying module (stored as regular row)
3. **Delete** — Tombstone marking a row as removed (stored with tombstone marker)

Reads don't distinguish inserts from updates—both are simply "this PK should return this row." The distinction only matters at commit time when applying to the underlying module.

### Merge Semantics

When reading, the isolation layer merges overlay changes with underlying data:

```
For each row from underlying module:
  - If overlay has tombstone for this PK → skip row
  - If overlay has update for this PK → emit overlay row instead
  - Otherwise → emit underlying row

For each insert in overlay not yet emitted:
  - Emit at correct sort position
```

This is analogous to LSM-tree merge or 3-way merge in version control.

### Run-time row window

`FilterInfo.limit` and `FilterInfo.offset` count rows of the stream the plan sees, which on a merged read is the merged stream, not either input. So a merged read strips both before querying the underlying and the overlay, and applies them to the merged output itself (`IsolatedTable.mergedQueryWithConnection`): skip `offset` rows, then stop after `limit`.

- **`limit`** is the row bound the planner granted on a plan asked with `BestAccessPlanRequest.limit` (`limit + offset` of a LIMIT above an absorbed ORDER BY, the one-row `min` / `max` boundary read). The planner's proof that nothing between the scan and the LIMIT discards a row cannot see the merge, which drops committed rows the transaction deleted or re-keyed. Forwarded, it would let those rows fill the bound and stop the underlying before the rows that replace them are read (`select min(id)` after `delete … where id = 1` answering NULL).
- **`offset`** is `OrdinalSlice`'s seek-to-kth-row directive, set only for an underlying that advertises `supportsOrdinalSeek`. Forwarded, the underlying would seek to the kth *committed* row, while staged inserts and deletes shift every position; nothing above the leaf re-applies the skip.

`getBestAccessPlan` still forwards `request.limit` / `offset` unchanged, so the underlying keeps its limit-aware pricing (the store's `rowsToProduce`) and any plan that only exists under a bound. That is safe because a module may only take its stop from `FilterInfo.limit`, never from the request ([Module authoring](module-authoring.md)). The no-overlay fast path — no staged rows for the table, or a committed-snapshot read — forwards `FilterInfo` untouched, so the underlying keeps its early stop there.

---

## Transaction Lifecycle

### Begin Transaction

1. Create new `OverlayState` for this connection (or inherit from existing if nested)
2. Call `underlyingConnection.begin()` to start underlying transaction

### Read Operations

1. Execute query against overlay first
2. Execute same query against underlying module
3. Merge results using primary key ordering
4. For secondary-index scans: the set of PKs the overlay modified (tombstones included, so the
   underlying's shadowed rows drop from the merge) comes from the overlay's key index, and the
   overlay's live rows from a seek of the overlay's own copy of the scan's index, or from a full
   overlay scan when no such copy serves the read. The isolation layer itself re-applies the
   query's pushed constraints to those rows and sorts them by the scan's (indexKey, PK) key
   before merging — the overlay is never handed the underlying's FilterInfo, because an
   underlying module may drive the scan under an index it minted per plan (e.g. lamina's
   `_compound_v_0`), a name no table schema (and therefore no overlay) declares. See
   [Index Scan Merge](#index-scan-merge)

#### Committed-snapshot reads get their own underlying handle

A `committed.<table>` read (the engine's concurrent committed-read path, which connects with
`_readCommitted: true`) bypasses the overlay entirely — `IsolatedTable.query` delegates
straight to the underlying. That handle is **not** the memoized writer handle:
`IsolationModule.connect` routes a `_readCommitted` connect to a dedicated
`underlying.connect(...)` and never reads or writes `underlyingTables` on that path.

Sharing the writer handle would tear the read. `commitConnectionOverlays` flushes staged rows
through it incrementally — Phase 1 begins the underlying and applies row by row, Phase 2
commits — so a read landing between the phases observes a half-applied batch, defeating the
underlying's own atomic commit one level up.

The dedicated handle is deliberately **not memoized** either. A `_readCommitted` memory table
pins its read layer at the first scan pull and serves that layer for the life of the instance,
so a handle cached for the table's lifetime would serve the same committed state forever and
keep that committed layer reachable for as long as the table exists. Not memoizing also keeps `destroy` / `renameTable` / the
attach seams free of a second eviction.

`IsolatedTable.disconnect()` releases the handle it opened (and only that one). This is
required, not tidy: on the memory path `disconnect` is what removes the reader's connection,
and with it the committed layer it pinned, from the manager. `IsolatedTable.createConnection()` throws on a committed instance — a
`_readCommitted` connection must not join the writer's transaction.

Consequently `IsolationModule.readCommittedSnapshot` **mirrors the underlying** rather than
declining unconditionally: the wrapper adds no tearing window of its own, but it cannot promise
more than the underlying delivers (an underlying that ignores `_readCommitted` — the store
stack — hands back a handle indistinguishable from the writer's).

### Write Operations

1. Apply change to overlay only (insert/update/delete)
2. Update overlay's primary index
3. Update overlay's secondary indexes
4. Do NOT write to underlying module yet

### Savepoint

1. Call `overlayConnection.savepoint(n)` to create savepoint in overlay module
2. The overlay module handles the savepoint semantics internally

### Rollback to Savepoint

1. Call `overlayConnection.rollbackToSavepoint(n)` to revert overlay changes
2. The overlay module discards changes made after the savepoint
3. Discard the key index of every overlay of the `Database` (see [Index Scan Merge](#index-scan-merge)); the next merged read rebuilds it. The code does this first, before step 1, which is sound because no merged read runs between the two inside the rollback broadcast

### Commit

The database drives commit as a **sequential loop over registered connections**, and the
isolation layer registers **one covering connection per table**. So a transaction that wrote
to *N* tables has *N* connections in that loop. The database commits covering connections
(`isCovering`) before every other connection, so the first connection the loop reaches is
the flush, and the underlying module's own connections (and any maintained-table backing
connections, which commit last) are still open to take the flushed rows into the same
underlying commit. To keep a multi-table commit atomic, the flush
does **not** run per connection; instead the **first** covering connection's commit drives one
transaction-wide, two-phase flush across **every** overlay the db-transaction staged
(`IsolationModule.commitConnectionOverlays`), and clears them all — so the remaining
connections in the loop find their overlay already gone and no-op. (Earlier, each connection
flushed *and committed* its own underlying table independently; table A's underlying commit
landed durably before table B had even applied, so a failure in B left A committed — a torn
transaction. The two-phase flush below is the fix.)

**Phase 1 — apply all (no commit).** For every staged overlay, `begin()` its underlying table
and apply the overlay's rows via `update()` calls, **tombstones (deletes) first, then
inserts/updates**, but do **not** commit. The delete-before-insert ordering matters when one
commit both writes a row and evicts a different row on a shared secondary UNIQUE (e.g. an
`INSERT OR REPLACE` that replaces a PK-colliding row *and* evicts a UNIQUE-colliding row at
another PK): the delete must free the constrained value before the colliding write, or the
underlying rejects it on a UNIQUE conflict. Each PK appears at most once in the overlay, so
reordering across PKs never inverts a same-PK delete/insert pair. The insert/update flushes
are issued as **trusted writes** (`trustedWrite: true`): the underlying module skips its own
per-write PK/UNIQUE re-enforcement and just persists the already-validated final state. This
is required because a value-swap cycle (e.g. two rows exchanging a UNIQUE value within one txn)
has no conflict-free row-by-row apply order — an intermediate row would transiently duplicate a
UNIQUE value and a naive per-write check would wrongly reject it. The merged-view pre-checks are
therefore the sole authority for the final committed state; secondary-index maintenance still
runs incrementally per write, and a transient duplicate index value is harmless because index
keys are suffixed with the PK. Rows whose UNIQUE columns were merged with another connection's
change are the exception ([Changed columns](#changed-columns)). Any `constraint` result returned
by a trusted `update()` here is a violated invariant (the merged-view pre-checks should have resolved
it before commit) and is thrown as an INTERNAL error rather than silently swallowed.

**Phase-1 invariant — the flush must not read an underlying table once it has begun writing
that table.** Deciding insert-vs-update for a live overlay row is a read: a full-PK lookup that
drives the underlying's primary index (`planLiveWrites`), and it also supplies the committed row an
update is merged onto. Every one of those lookups
is therefore resolved **up front**, before the first `update()` of that table's flush lands. An
underlying module is under no obligation to serve reads — least of all index-driven ones — over
its own uncommitted writes: a module that only authors its compound/secondary index entries when
the write batch resolves must *refuse* an index walk over staged state rather than answer from a
silently stale index (lamina's staged collection does exactly this). Probing inline in the write
loop consequently failed every probe after the first, breaking any transaction that wrote two or
more rows to one table with a compound primary key. Hoisting the probes is answer-preserving
because each PK appears at most once in the overlay, so no write in the flush can change another
entry's existence answer. The invariant is
per table, not per commit: Phase 1 may legitimately probe table B after writing table A.

**How the flush looks the rows up.** An underlying table that offers the optional
`VirtualTable.getRowsByPrimaryKeys(pks)` is asked for 256 keys at a time, so the lookups for
N rows take about N / 256 storage round trips rather than N. The store offers it.
The memory module does not, since its lookups make no round trip, and a module without it gets
one `probeRowByPk` per key. The method's contract is exact and positional, which `query()`'s is
not, so a result of the wrong length or a row under another key throws an INTERNAL error: read as
"no such row", it would make the flush insert over a row that exists, or drop an update. `IsolatedTable` does not
forward the method, because the underlying table's answer leaves out the staged rows. Declined
alternative: a list-of-keys `FilterInfo` through `query()`. The layer cannot tell whether a module
serves an un-negotiated one correctly, and the store does not serve one for `TIMESPAN` or `JSON`
keys.

**An inserted row costs two storage reads, one of them batched.** The first is the staging-time
conflict check, which has to answer at the row that causes the conflict. The second is the
flush's lookup, which cannot reuse the first because another connection may commit in between.
The store's `trustedWrite` insert does not read the key a third time; it checks only this
transaction's pending writes, where an entry already at the key means two overlay rows share one
stored key, and throws. An updated row costs one more single read, for the old row that index
upkeep and the change event need. Not detected: a second module instance on the same storage (two
browser tabs on one IndexedDB database) writing the same key between the flush's lookup and its
commit. The flush then replaces that row and leaves its index entries behind. A third read never
closed that gap, because the write could land after it too.

**Phase 2 — commit all.** Once **every** overlay has applied, `commit()` the affected
underlying tables. For a `quereus-store` underlying (whose tables share one module-wide
`TransactionCoordinator`) Phase 1's begins/applies all accumulate in that single coordinator,
so the first `commit()` flushes **every** table's ops in one atomic coordinator commit — a
single `AtomicBatch.write()` on a provider that exposes `beginAtomicBatch` (IndexedDB, LevelDB)
— and the remaining commits no-op. For an underlying with per-table transaction domains (the
default memory vtab) each table commits independently.

**On any Phase-1 error:** roll back every underlying begun so far and rethrow. Nothing was
committed, so the transaction aborts atomically.

Finally, clear all overlay state (and, per connection, its pre-overlay savepoint set).

### Changed columns

A staged row is a whole row, but most of its columns only repeat what the transaction read. So
that a commit writes no more than its transaction changed, each update carries the names of the
columns it changed (`UpdateArgs.changedColumns`, computed by the engine), and the overlay keeps
them with the staged row, in the private column after the tombstone (`changed-columns.ts`):

- The first update of a committed row stores its list; a later update of the same staged row
  stores the union.
- `NULL` means **every column**: an inserted or replaced row, a row moved to another key, a
  tombstone, a deleted key written again, and an update whose caller sent no list. A union with
  `NULL` is `NULL`.

At commit, a row **without** a list is written whole, as an insert or an update. For a row **with**
a list, the flush takes the committed row it finds and replaces only the listed columns, and passes
the list on as `changedColumns`. When it finds no row, another connection deleted it, and nothing is
written, just as an `update` that finds no row changes nothing.

The list is stored in the row so that `rollback to savepoint` restores it together with the row. It
holds column **ids** that `ConnectionOverlayState.columnIds` maps to positions, and every
in-transaction ADD or DROP COLUMN updates that map. Positions would shift under a DROP COLUMN, also
in the rows a savepoint still holds. Names would go wrong when a column is renamed and another one
takes its old name. A dropped column falls out of the list. A column added in mid-transaction with a
value computed per row (`default (new.x || '!')`) counts as changed in every list, because the
staged row's value was computed from the staged row.

**Rules that span columns.** The checks ran against the staged row, so a merged row can break a rule
that neither change broke alone. When the merge altered a column that a UNIQUE constraint or its
partial predicate reads, the row is written without `trustedWrite`, after all others and under
ABORT, and a conflict fails the commit with a CONSTRAINT error that names the other connection.
The module checks such a row only where its UNIQUE columns differ from the committed row. If the other
connection gave this row a value that the transaction staged on a **different** row, the merged row
equals the committed one there, nothing is checked, and both rows keep the value. That is the general
limit of trusted writes, not of the merge: it happens just the same when the transaction never touched
the first row (see the gate's visible effect under *Every overlay write arm runs this check*).
Other merged rows stay trusted, since a swap of UNIQUE values could not pass a row-by-row check. A
`check` over two columns, a foreign key over several columns and a stored generated column are
**not** evaluated again. Replicas that merge column by column have the same limit.

**What it depends on.** The merge uses the row the underlying's reads return. A module whose reads
show the state as of the transaction's begin returns the old row, so it must itself write only the
listed columns ([Changed columns in the module contract](module-authoring-mutations.md#changed-columns)).

### Rollback

1. Discard overlay state entirely
2. Call `underlyingConnection.rollback()`

---

## Capability Discovery

Modules should advertise their isolation support so consumers can make informed decisions.

### Capability Interface

```typescript
interface ModuleCapabilities {
  /** Module provides transaction isolation (read-your-own-writes; not necessarily snapshot reads — see the module's own docs for the actual isolation level) */
  isolation?: boolean;

  /** Module supports savepoints within transactions */
  savepoints?: boolean;

  /** Module persists data across restarts */
  persistent?: boolean;

  /** Module supports secondary indexes */
  secondaryIndexes?: boolean;

  /** Module supports range scans (not just point lookups) */
  rangeScans?: boolean;

  /**
   * Module owns ADD-COLUMN NOT-NULL-backfill semantics and opts out of the
   * engine-generic rejection of NOT-NULL-without-usable-DEFAULT on non-empty
   * tables (see `vtab/capabilities.ts` for full docs).
   */
  delegatesNotNullBackfill?: boolean;
}

interface VirtualTableModule {
  // ... existing methods

  /** Returns capability flags for this module */
  getCapabilities?(): ModuleCapabilities;
}
```

### Usage

```typescript
const module = db.getModule('store');
const caps = module.getCapabilities?.() ?? {};

if (!caps.isolation) {
  // Wrap with isolation layer, or warn user
  console.warn('Module does not provide isolation; queries may see partial writes');
}
```

### Wrapped Module Capabilities

When the isolation layer wraps a module, it augments the capabilities:

| Capability | Underlying | Wrapped Result |
|------------|------------|----------------|
| `isolation` | `false` | `true` |
| `savepoints` | `false` | `true` |
| `persistent` | (passthrough) | (passthrough) |
| `secondaryIndexes` | (passthrough) | (passthrough) |

---

## Secondary Index Handling

### Why the Overlay Must Have Matching Indexes

Consider a table with a secondary index on `email`:

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE);
CREATE INDEX idx_email ON users(email);
```

A query like:

```sql
SELECT * FROM users WHERE email = 'alice@example.com';
```

Uses the secondary index. If the overlay only tracks by primary key:

1. Query asks underlying module's index for `email = 'alice@example.com'`
2. Underlying returns row with `id = 5`
3. But overlay might have deleted id=5, or updated its email to something else!

The merge handles this by excluding every PK the overlay touched from the underlying's
stream and contributing the overlay's live rows instead (filtered to the query's window and
sorted by the scan's sort key — see *Read Operations* above). The merged read seeks the
overlay by the scan's index name only when the overlay's own schema declares an index of that
name and key, and never relies on the seek being exact; the name may be one the underlying
minted per plan, which no overlay declares. The overlay copies the underlying's secondary
indexes and UNIQUE constraints so that:
- A merged secondary read, and the merged UNIQUE check, can seek the staged rows instead of
  scanning them all ([Index Scan Merge](#index-scan-merge), [Non-PK UNIQUE
  Conflict](#non-pk-unique-conflict-checkmergeduniqueconstraints))
- The overlay's own module natively enforces the table's UNIQUE constraints on staged rows
  (narrowed to live rows, below)
- Mid-transaction index DDL can validate the staged rows and adopt the new structure into an
  already-open overlay, keeping it in the same schema shape as the underlying

### Overlay Table Schema

The isolation layer creates an overlay table with:
- Same columns as underlying table
- Same primary key
- Same secondary indexes and UNIQUE constraints, each narrowed to live rows (below)
- Two private columns after the table's own: the tombstone marker, then the list of [changed columns](#changed-columns)

This is handled automatically when the isolation layer creates the overlay table instance.

A tombstone carries its row's primary key and `NULL` in every other column, so it is not a
row a UNIQUE structure should ever judge. Every copied secondary index and every copied
UNIQUE constraint therefore gets `<tombstone column> = 0` AND-ed onto whatever partial
predicate it already carried (`createOverlaySchema` in `isolation-module.ts`), scoping it to
live overlay rows only. Without this, a UNIQUE structure whose columns are entirely inside
the primary key would see two tombstones — or a tombstone and a live row — sharing a PK as
colliding duplicates, since tombstones carry real PK values. (A UNIQUE structure over an
ordinary, non-PK column never showed this: a tombstone's value there is `NULL`, and SQL
treats `NULL`s as distinct.) The overlay's own **primary-key** uniqueness is deliberately
*not* narrowed — it must keep covering tombstones so a re-insert at a tombstoned PK is
detected and converted into an overwrite rather than a fresh insert.

### Index Scan Merge

When scanning via secondary index:

1. Take the set of PKs the overlay modified (tombstones included) from the overlay's **key
   index**, then gather candidate overlay rows and, for each live (non-tombstone) one, keep it
   only if it satisfies the query's pushed constraints. The candidates come from an **overlay
   seek** when one serves the read (below), otherwise from ONE full overlay scan. Either way
   the isolation layer re-applies the window itself (`buildConstraintMatcher`): the seek is a
   request the overlay module never negotiated, it deliberately returns a superset, and the
   scan returns every staged row.
   The matcher compares each constrained column the way the *underlying* filters its own
   stream: the index key column's collation normally, but the declared type's `compare` for
   a **semantic-ordering** column (TIMESPAN, JSON — see [types-ordering.md § Semantic
   ordering](types-ordering.md#semantic-ordering)), via `constraintComparator`. That is a correctness
   requirement, not a refinement — the underlying claimed the window's filters *handled*, so
   no residual `Filter` survives above the merge to re-check what this matcher lets through
   or drops, and a plain text compare inverts such a column in both directions (`'PT1M'`
   sorts above `'PT1H'`, `'PT180M'` below it). A claimed filter that never became a seek key
   or bound (`IS NULL`, `LIKE`) is outside that window, so the matcher never sees it. It
   reaches staged rows through the `Filter` the engine reattaches above the merge
   ([OPT-024](invariants.md#opt-024--an-unconsumed-claimed-filter-is-reattached)).
2. Sort the kept overlay rows by the scan's `(indexKey…, pk…)` sort key — the full scan emits
   PK order and several seeks emit in seek order, so the merge cannot rely on the overlay's
   emission order.
3. Execute the index scan on the underlying table → committed rows in sort-key order.
4. Merge the two sorted streams by sort key:
   - Underlying row whose PK is in the modified set → skip (overlay shadows it)
   - Otherwise interleave overlay and underlying rows by sort key

**The overlay seek** (`planOverlayIndexSeeks` in `overlay-seek.ts`, run by
`IsolatedTable.overlayCandidates`) keeps a merged secondary read's cost independent of how many
rows the transaction has staged. Every overlay copies the table's secondary indexes under the
same names and key columns, narrowed to live rows (see *Overlay Table Schema*), so the staged
rows inside the read's window are all in the overlay's copy of the scanned index. A seek plan
exists only when:

- the access path is a secondary `index` walked by `eqSeek` or `multiSeek`;
- the overlay schema declares an index of exactly the path's name (the memory module resolves
  names case-sensitively) with the descriptor's key columns: same columns, order, direction,
  and collation (`undefined` read as BINARY);
- the EQ constraints bind a leading prefix of that key. The prefix stops at the first column
  whose seek would not compare the way the window does: a semantic-ordering column, a column
  the window compares under its declared collation while the index key has none, or a
  collation-blind text type under a non-BINARY collation (`keyHonorsCollation`, shared with
  the UNIQUE check).

When every prefix column carries one value, one seek binds them all (an equality on the
leading columns of a longer key is a prefix seek, which the memory module serves). An `in (…)`
list seeks once per distinct value of the leading column alone, leaving the other columns to
the window, because a composite list arrives as per-column value lists whose cross product
could be large. The window itself (`buildMultiSeekWindowMatcher`) matches a multi-seek's keys
whole — `inCount` keys of `seekWidth` values — not one value set per column: the key list of an
OR of whole keys (`(a = 1 and b = 10) or (a = 2 and b = 20)`) is not a cross product, the planner
consumes that OR into the seek, and a per-column reading would admit a staged `(1, 20)`. A NULL seek value is never seeked. Rows reached by two seeks (`in ('a', 'A')`
under NOCASE) are dropped by primary key, using the key index's encoding. The plan's seeks
return a superset of the window's rows, never fewer, so the window match afterwards returns
exactly what a full scan would.

An overlay copy of a partial base index holds only the live rows its base predicate admits, so
the seek skips staged rows outside the predicate, as the underlying's own partial index skips
its committed ones. Neither built-in backend plans a partial index today (memory and store
both exclude them from access planning), so only a third-party underlying reaches this.

The full overlay scan remains for an index name the underlying minted for one plan, for range
plans (`rangeSeek`, `prefixRangeSeek`, `multiRangeSeek`), for `unorderedIndex` paths and
`moduleSeek` plans, when the leading key column cannot be seeked (above), and when the plan
has more seeks than the overlay has rows (the key index's size): a large `in (…)` key set
against a few staged rows costs more in per-seek overhead than one scan of those rows.

The modified set cannot come from an overlay index seek: an updated row sits in the overlay's
indexes under its new values, and tombstones are in no overlay index (each copied index is
narrowed to live rows). So it is maintained instead. The key index
(`ConnectionOverlayState.keyIndex`, `overlay-key-index.ts`) holds the PK of every overlay
row, live and tombstone. `IsolatedTable.writeOverlay`, the one path every overlay write in
`IsolatedTable` takes, adds the key of each row a write puts in, and discards the whole index
on any write that could take a key out. A discarded index is rebuilt by one overlay scan on
the next merged read that needs it. Keys are only ever added to a live index. Discarding
replaces the field and never mutates the old object, and each read probes a **snapshot**
frozen when it starts. A statement that writes the table it is reading (a cascade, a
key-changing update) therefore cannot hide a committed row from a read whose staged-row list
was collected before the write. That matches the single up-front scan this replaced.
A rebuild stores its result only if no invalidation, and no write made while the index was
stale, landed during its scan (`ConnectionOverlayState.keyIndexEpoch`); otherwise the result
serves that one read and the next read rebuilds again.

The index is discarded on:

- a delete (except the one that `restageAsTombstone` immediately writes back as a deletion
  marker at the same key), a REPLACE that evicted other staged rows (`evictedRows`), an `ok`
  that echoes no row, an update whose old key differs from the written row's, and any failed
  or throwing write;
- `rollback to savepoint`, including the statement savepoint a failed statement rolls back:
  every overlay of that `Database` (`IsolationModule.invalidateOverlayKeyIndexes`);
- `alter table`, `create index`, `drop index`: every overlay of the table, in a `finally`
  (ALTER rewrites deletion markers outside `writeOverlay`, and `set collate` on a key column
  changes the key encoding).

Commit, rollback and the ALTER PRIMARY KEY overlay swap discard the overlay state, and the
key index goes with it. Every discard goes through `IsolationModule.releaseOverlayTable`, which
destroys the staging table and removes its connection from the `Database`; a connection left
registered would receive every later begin, savepoint and commit call.

The set of PKs modified in the overlay (used to exclude shadowed underlying rows)
is keyed with the engine's canonical `serializeRowKey` encoder — one string
normalizer per PK column, drawn from that column's declared collation — **not**
`JSON.stringify`. `JSON.stringify` throws on a bigint PK value and ignores
collation, so under a NOCASE PK a case-only key rewrite (`'abc'` → `'ABC'`) would
fail to shadow the underlying row and surface both. The canonical encoder tags
bigint safely and maps collation-equal keys to identical strings, agreeing with
`getComparePK`/`keysEqual`. The encoder is built by `makePkKeySerializer`
(`overlay-rows.ts`), a thin wrapper over the engine's `makePkIdentitySerializer`
(`@quereus/quereus`, `util/key-serializer.ts`) — the single implementation of "are these
two primary keys the same row?", shared with the sync engine's per-row metadata keying, so
the two layers cannot drift.

Those normalizers resolve through the **owning connection** (`db.getKeyNormalizerResolver()`,
bound in the `IsolatedTable` constructor beside `getCollationResolver()`), never a
process-global built-ins table — otherwise a collation registered or overridden with
`db.registerCollation` would key the overlay row differently from the comparator that
merges it, and the staged row would again fail to shadow the base row. As a consequence, a
text PK column under a collation registered **without** a `normalizer` raises `collation
<name> has no key normalizer` on this path rather than silently under-shadowing; primary-key
scans, which need only the comparator, are unaffected. A PK column whose declared type can
never hold text (`n integer collate mycoll`) takes the identity normalizer and never
consults the collation, matching the engine's own hash-key sites.

---

## Key Ordering

### Which index is being scanned (scan-order source of truth)

Before it can merge, the layer must know the order the underlying scan emits — primary-key
order, or `(secondaryIndexKey…, pk…)` order. It reads that from **`FilterInfo.accessPath`**,
the planner's typed, validated {@link AccessPath} record (`resolveScanIndex` in
`isolated-table.ts`), **not** by pattern-matching the free-text `idxStr` wire string. The map is:

| `accessPath.kind`            | Merge order chosen                                             |
|------------------------------|---------------------------------------------------------------|
| `fullScan` / `empty`         | primary key (see the full-scan contract below)                |
| `index`, `role: 'primary'`   | primary key — **regardless of the index's name** (an alias like `_primary_1` still merges by PK); reversed when the descriptor sets `reverse` |
| `index`, `role: 'secondary'` | `(indexKey…, pk…)`, using the descriptor's full `keyColumns`; reversed when the descriptor sets `reverse` |
| `unorderedIndex`             | none — a set merge (`mergedUnorderedQuery`): drop the underlying rows whose primary key the overlay touched, then append the overlay's in-window live rows. Output order is unspecified, which is sound because the plan claimed no order (the planner kept any `Sort`) |
| `unresolvedIndex`            | **INTERNAL error** (see below)                                |

This holds **regardless of the plan kind**, not only for a plain unbounded or bounded-range
scan: a `multiSeek` (`plan=5`, e.g. `WHERE pk IN (3, 1, 2)`) on an index with `role:
'primary'` still merges by primary key, so the underlying module owes its own primary-key
order (reversed when the descriptor sets `reverse`) for its multi-seek too — not the
order its seek keys were handed to it (seek-argument order, i.e. the order the `IN` list
appears in the SQL text). A multi-seek that visits keys in seek-argument order instead
mis-pairs overlay rows against stale stored rows whenever that order does not already
happen to match key order (fix/bug-isolation-multiseek-merge-order). Both shipped
backends — the in-memory table (`scan-layer.ts`) and the persistent store
(`store-table-scan.ts`) — sort their multi-seek keys under the index's own key comparator
before visiting them for exactly this reason; see `docs/module-authoring.md` for the
contract as stated to third-party module authors.

The merges differ in how much they lean on that order. The secondary-index merge (`mergedSecondaryIndexQuery`) drops shadowed committed rows by membership in the set of primary keys the transaction touched, so an underlying stream that is out of order *within one index value* only misplaces staged rows among that value's rows; the unordered merge shares that step (`collectOverlayDelta`) and does not interleave at all; it is the primary-key merge (`mergeStreams`) whose shadowing depends on order.

A `moduleSeek` window (`plan=8`, the filters a module listed in `moduleSeekFilters`) is a **conjunction**: `buildConstraintMatcher` requires every EQ value and every range bound to hold, so `x = 1 and x = 2` admits no staged row — unlike the other seek kinds, where several EQ constraints on one column encode an `IN` list. It compares under the index key column's collation when the descriptor holds the column, else BINARY (never the table column's declared collation): the planner accepted each listed filter only when its collation matched exactly that, so the matcher reproduces the predicate the module enforces.

`role` is authoritative, not `name`. A module that mints a per-plan alias for its primary
key (lamina-quereus appends a counter: `_primary_` → `_primary_1`, `_primary_2`, …) is still
recognised as a PK walk because it returns an `indexDescriptor` with `role: 'primary'`. When
that primary walk reaches the overlay `MemoryTable` — which only knows its PK index by the
canonical name `_primary_` — `adaptFilterInfoForOverlay` retargets the FilterInfo's index name
to `_primary_` via the engine's `retargetFilterInfoIndex`, so the overlay re-plans the same
primary-key scan instead of failing to resolve a non-existent secondary index of the alias name.

**Full-scan merge contract.** A `fullScan` (or provably-`empty`) access path merges by primary
key because every underlying module the isolation layer wraps emits an unbounded scan in
primary-key order. That is a contract the underlying owes, not an inference the layer draws from
any string. The layer's own internal scans (overlay-merge, ALTER/DROP INDEX overlay migrations,
the commit flush, PK point lookups) build their FilterInfo through the engine's
`makeFullScanFilterInfo` / `makeIndexEqSeekFilterInfo` helpers, which always populate
`accessPath`; a hand-built FilterInfo that omits it makes a *dirty-overlay* read throw INTERNAL
(a clean, no-overlay read takes the fast path and never inspects `accessPath`).

**A FilterInfo the module did not negotiate is a seek REQUEST, not a contract — verify before you
believe.** A module owes the constraints in a FilterInfo only when it claimed them through its own
`getBestAccessPlan`; that claim is what earns the engine the right to drop the residual predicate.
Absent it, the answer may be **any superset** of the rows asked for, up to the whole table — a
module that cannot seek the requested columns (the documented, correct behaviour when a column's
logical type orders by meaning rather than by stored bytes, e.g. `TIMESPAN` or `JSON`) simply
scans. Two families of read inside this layer hit that case, and each re-checks the answer itself.

*Hand-built FilterInfo* — the scans above call `VirtualTable.query()` directly, bypassing the
planner, so no negotiation happened at all and no engine sits above the call:

- The three primary-key probes (`getUnderlyingRow`, `getOverlayRow`, and the commit flush's
  lookup when the underlying has no `getRowsByPrimaryKeys`) go through `probeRowByPk` in
  `pk-probe.ts`, which compares each row's
  key to the requested one under the PK's declared collations and semantic-ordering comparators —
  the same `PkEquals` the write path's "same logical key" test uses. The check runs over the
  **whole** iteration, not just row #1: stopping early would turn a false positive ("some row came
  back ⇒ the key is taken") into a false negative that lets a genuine duplicate key through.
- The UNIQUE-conflict search (`findUnderlyingUniqueConflict`) seeks when it can and full-scans
  when it cannot, and re-applies `rowMatchesUniqueConstraint` per returned row either way.

*Someone else's negotiated FilterInfo* — a merged read negotiates with the **underlying** module
and then reads the **overlay**, which claimed nothing. Both merged paths therefore re-apply the
window over the overlay's stream with `buildConstraintMatcher`: `mergedSecondaryIndexQuery` because
its candidates are a deliberate superset (seeks of the overlay's own index that ignore trailing
bounds and extra `in (…)` values, or a full overlay scan), and
`queryOverlayAsMergeEntries` because a host-supplied scan-only `IsolationConfig.overlay` may answer
the underlying's seek with the whole overlay. Tombstones bypass the matcher deliberately — they
carry null non-PK columns, and an out-of-window tombstone can only shadow a primary key the
underlying stream does not carry.

Correspondingly, `makeIndexEqSeekFilterInfo` reports `aConstraintUsage[].omit: false`. `omit` is
an **output** of `getBestAccessPlan` — the module's own claim that it applied a filter — and a
hand-built FilterInfo cannot assert it on the module's behalf.

**The INTERNAL error a module earns by aliasing without a descriptor.** If a module names an
index anything other than `_primary_` or a real schema index and does **not** return an
`indexDescriptor`, the engine cannot resolve it and records `accessPath.kind:
'unresolvedIndex'` (warning at plan time). The merge then has no way to know the scan's sort
order, so `resolveScanIndex` throws a `QuereusError` (`StatusCode.INTERNAL`) naming the
offending index rather than guessing primary-key order — guessing would silently reorder rows
(the exact corruption this design removes). Fix is on the module: return an `indexDescriptor`
from `getBestAccessPlan` (see `docs/module-authoring.md`). Note this fails loud only on the
merged read path; a committed-snapshot (`readCommitted`) or no-overlay read bypasses the merge.

### The Problem

For merge iteration to work correctly, both inputs must be in one order. Different modules may use different orderings:

| Module | Ordering |
|--------|----------|
| Memory vtab | Its layer BTrees' primary-key comparator (`createPrimaryKeyFunctions`): per-column logical type, declared collation, and `DESC` direction |
| Store module | Binary-encoded keys (lexicographic byte order), with the same collation and direction folded into the bytes |

The underlying scan alone sets the merge order, because its rows are read lazily in whatever order the module emits them. The overlay's own order, a memory table's by default, plays no part. If an input departs from the merge order, the merge moves past a committed row before the staged row that shadows it comes up, and a read returns both.

### Solution: Module-Provided Comparator

The underlying module must provide its key comparison function:

```typescript
interface IsolationCapableTable extends VirtualTable {
  /** Compare two rows by primary key, using module's native ordering */
  comparePrimaryKey(a: SqlValue[], b: SqlValue[]): number;

  /** Extract primary key values from a row */
  extractPrimaryKey(row: Row): SqlValue[];

  /** Compare index keys for a given index */
  compareIndexKey(indexName: string, a: SqlValue[], b: SqlValue[]): number;
}
```

The isolation layer neither passes these comparators to the overlay module nor validates that the two modules' orderings match. On each merged read it collects the overlay's rows for the query's window and sorts them under the merge comparator, so the overlay can emit in any order, and a host-supplied `IsolationConfig.overlay` owes no particular one. For a scan with `reverse: true` on its index descriptor, the merge comparator is the negated forward comparator. The underlying's scan must agree with its own `comparePrimaryKey`; the layer does not check this.

The cost is that the overlay is no longer read lazily: a merged scan under a `limit` reads every staged row in its window before yielding anything. The overlay holds one transaction's staged writes, and a seek is still narrowed by the overlay's own query. Measured on a memory underlying with every row staged, a `limit 1` scan takes about 3 ms at 1,000 staged rows and 60 ms at 50,000, while a primary-key seek stays near 1 ms at both sizes. The same early read means a statement that writes to a table while reading it sees the staged rows as of the start of its scan, not the ones it has just written.

`comparePrimaryKey` is optional. When the underlying table does not expose it — every
store-backed table today — `IsolatedTable` falls back to its own comparator, which walks the
PK columns under their declared collations and declared `DESC` directions. Any underlying whose
native key order is not reproducible that way (a custom encoding, a locale-aware byte order)
**must** expose `comparePrimaryKey`.

### Collation Considerations

For text columns with non-binary collation (`NOCASE`, `RTRIM`, or one registered with
`db.registerCollation`):

- The underlying module's comparator must respect the collation
- Collation names resolve against the **owning connection** (`db.getCollationResolver()`, and
  `db.getKeyNormalizerResolver()` for the secondary-index merge's modified-PK set), never
  a process-global registry — an application may replace `NOCASE`/`RTRIM` per database
- The overlay's rows are sorted under the underlying's comparator for the merge, so the two need not iterate in the same order
- The overlay's own key comparator must still agree with the underlying's on which keys are **equal**, or one stored row can correspond to two staged rows
- A collation named on a **text** PK column must carry a `normalizer` if the table is ever
  scanned through a secondary index inside a transaction with pending writes

The store's *physical key bytes* are a separate matter: they come from an encoder registry that
does not consult the database, so a custom or overridden collation governs comparison but not
key layout. See the `COLLATE` section of `docs/sql.md` for the caveat this places on a store
table's `PRIMARY KEY` collation.

---

## Cross-Layer Constraint Detection

### Why Resolve at Write Time

UNIQUE and PRIMARY KEY constraints span the merged view: a write that does not
collide within the overlay may still collide with an un-tombstoned row in the
underlying table. Deferring detection to flush time would make overwrites silent
and lose the chance to honour `ON CONFLICT IGNORE`/`REPLACE` semantics. Detection
therefore happens in `IsolatedTable.update()` before the overlay write proceeds.

### PK Conflict (`checkMergedPKConflict`)

Called when an INSERT or PK-changing UPDATE produces a new PK with no overlay
entry at that key:

- Underlying has no row at the PK → no conflict.
- Underlying has a row → ABORT returns a constraint result (with `existingRow`
  populated), IGNORE silently no-ops, REPLACE returns null and lets the insert
  proceed (the overlay row will become an UPDATE at flush).

### Non-PK UNIQUE Conflict (`checkMergedUniqueConstraints`)

For each declared non-PK UNIQUE constraint:

- Skip if the new row is null on any constrained column (SQL NULL semantics).
- For partial UNIQUE (`create unique index ... where <predicate>`), skip the
  whole check when the new row's predicate does not unambiguously evaluate to
  TRUE — the row is outside the index's scope and contributes nothing to
  uniqueness. Predicate compilation is memoized per `UniqueConstraintSchema`
  identity via a `WeakMap`, so the hot write path doesn't recompile.
- Search the **merged view** — this connection's overlay superimposed on the
  underlying committed rows — for a row matching on all constrained columns,
  excluding the writer's own PK(s). The merged view splits cleanly along the
  overlay boundary, and each half is searched the way it is cheap to search:

  ```
  merged view  =  (overlay rows)  ∪  (underlying rows with no overlay entry)
  ```

  - **Phase 1 — seek the overlay** (`findOverlayUniqueConflict`). The overlay is
    the transaction's write set. The lookup is an **index seek** on the overlay's own
    copy of the rule's index when one resolves and passes the same gate as Phase 2
    (below), else the full scan, so a write costs the same however many rows the
    transaction has already staged. Skip tombstones and the writer's own PK(s); a
    matching live overlay row IS the merged row (its overlay value — not any stale
    underlying value — is what the merged view holds for that PK), so a candidate
    moved off the value earlier in the same txn no longer counts, and one moved
    *onto* it correctly does.
  - **Phase 2 — seek the underlying** (`findUnderlyingUniqueConflict`). Look up
    underlying rows matching the constrained columns, skipping the writer's own
    PK(s) **and** any PK the overlay already owns (Phase 1's territory, whatever
    the underlying still says). The lookup is an **index seek** when
    `seekableUniqueIndex` names an index (below) — the index a `CREATE UNIQUE
    INDEX` built, or the one the underlying module reports enforcing a rule declared
    in the table definition — else the full scan;
    either way the per-column match still runs, so a module that ignores the index
    hint and returns extra rows stays correct. `getOverlayRow` now fires only for
    the candidates the seek returned, not once per underlying row.

  Both phases run the same matcher (`rowMatchesUniqueConstraint`) so they compare
  identically, and — for a partial UNIQUE — evaluate the predicate against the
  merged row. Together they cover the merged view exactly once with no row visited
  twice. Phase 1 runs first, so when the constraint was *already* violated an
  overlay-side conflict is reported in preference to an underlying one; under a
  satisfied constraint at most one conflicting row exists, so this tie-break only
  changes *which* row is named in that pre-violated case.
- ABORT returns the constraint result; IGNORE no-ops; REPLACE writes a
  tombstone for the conflicting PK so the row is evicted at flush, then continues.
  The evicted row is surfaced in the same user-facing schema shape whether it came
  from Phase 1 (an overlay row) or Phase 2 (an underlying row).

**When a phase may seek (`seekableUniqueIndex`).** When the table searched has an index
that enforces the constraint over exactly its columns, AND every key column's index bytes
are keyed under the collation this check *enforces* under. Both phases share this one
gate. Phase 2 asks the underlying about the rule itself. Phase 1 asks the overlay about
the overlay's own copy of the rule, found in the overlay schema's rule list by
`derivedFromIndex`, else by name, else as the one unnamed rule over the same column list
(`overlayUniqueConstraintFor`; no single match means the full scan). Every overlay index
and rule is narrowed to live rows, so the index found holds exactly the live staged rows
inside the rule's scope. Which index:

- A constraint synthesized from a `CREATE UNIQUE INDEX` → that index, while
  `derivedFromIndex` still names a live entry in the searched table's schema indexes
  (`tableSchema.indexes` for the underlying, the overlay schema's copies for the overlay).
- Any other constraint (`u integer unique`, table-level `unique (a, b)`) → the index the
  searched table's module names through the optional
  `VirtualTable.getUniqueConstraintIndex(uc)`.
  Both built-in backends enforce such a rule with an index the engine-facing schema does
  not list — a hidden `_uc_*` (or the rule's own name), or a reused user index over the
  same columns — and only the module knows which one it built, so the isolation layer
  asks rather than deriving a name. The hook's contract: the index covers exactly
  `uc.columns`, holds every in-scope stored row, an equality seek returns every row equal
  under the enforcement collation, and `query()` resolves its name even when the
  engine-facing schema does not list it. Memory answers from the same resolver its own
  enforcement uses (`findIndexForConstraint`, skipping a covering materialized view, which
  is another table); the store answers with `findIndexForUniqueConstraint` and resolves a
  seek's index name against its materialized schema (`resolveIndexFromIdxStr`), so the
  hidden index is read through its own index store. A module without the hook gets the
  full scan.

The collation half is what makes the seek sound rather than merely fast: the seek
*replaces* the full scan, so a window narrower than the enforcement-equal set silently
loses a UNIQUE violation. It demanded BINARY outright while the store keyed every index
column under the table-wide key collation `K` and ignored the connection's collation
registry — seeking a `NOCASE` index for `'B@X'` physically missed a committed `'b@x'`.
Index key bytes now resolve their normalizers through the connection's registry and
encode under the index column's own effective collation (`docs/store.md` § Collation
Support), which for an index-derived UNIQUE *is* the enforcement collation. So the gate
now asks, per constrained column:

- never-text (`integer`, `real`, `blob`) → seekable; key bytes are type-native.
- enforcement collation BINARY → seekable; BINARY equality is byte identity.
- otherwise seekable only when a key-encoding backend keys the column under that same
  collation — `pkKeyCollationName`'s answer. A collation-aware column (`text`, `any` —
  `compare` honors the handed collation) does (seekable); a collation-blind text-capable
  column (`json`, the temporal types) keys hard-`BINARY` while the check still compares
  under the declared name, so it is **not** seekable and keeps full-scanning.

Equality is all the seek needs — order preservation is a range concern and no range is
built here (`makeSecondaryIndexEqSeekFilter` emits one EQ per key column), so a custom
equality-only collation is fine.

**Every overlay write arm runs this check before writing the overlay.** The
overlay's own memory module sees only overlay rows, and the commit flush writes
the underlying with `trustedWrite` (the underlying skips its own UNIQUE
re-check), so an arm that skipped the merged check would let a collision with a
committed row reach the flush — an opaque INTERNAL error at commit, a duplicate
stored, or (under a UNIQUE `on conflict ignore`) the staged row silently dropped
by the underlying. The arms are: a plain INSERT; an INSERT reviving a PK
tombstoned earlier in the transaction; a PK-REPLACE INSERT over a live overlay
row; a PK-changing UPDATE (of an overlay or an underlying row); a same-PK UPDATE
of an underlying-only row; and a same-PK UPDATE of a row already live in the
overlay. The two same-PK UPDATE arms are gated on `uniqueColumnsChanged` (the
engine's shared same-PK UPDATE gate — memory and store use the same function): the
check runs only when a UNIQUE column, or a column a partial UNIQUE's predicate
references, changed, because the check costs an overlay lookup and a committed-side
lookup per constraint that an update leaving those columns alone does not need (and
where Phase 1 falls back to the full overlay scan, an ungated bulk UPDATE of a
non-UNIQUE column over N rows would cost O(N²)). The
staged-row arm compares against the overlay row; the underlying-only arm compares
against the committed row, fetched by one primary-key lookup — a row with no overlay
entry is in the merged view with exactly its committed values, so leaving every
UNIQUE-relevant column unchanged cannot add a duplicate the merged view does not
already hold. When that committed row is not found, the check runs. A target that
is a tombstone is never gated: the write revives it, and the stale values a
deleted overlay row keeps may since have been claimed by another row. The gate's
one visible effect: because the flush writes trusted, two connections can each
commit one side of a duplicate; a later ungated update of an unrelated column of
one of those rows would have reported it, the gated update does not — the same
behaviour as the backends' own same-key gates. A gated committed-only row still
enters the overlay, whose own UNIQUE enforcement compares it with the rows this
transaction staged; a collision there (a value staged here, then committed on this
row by another connection) is not resolved by the overlay — its REPLACE would delete
the staged row outright and revive a committed row that row shadowed — so the write
runs under ABORT and a UNIQUE violation falls back to the full merged check
(`writeUncheckedCommittedRow`).

The check always receives the **statement's** OR clause, so each constraint
resolves statement OR > its own `on conflict` default > ABORT. It never receives
the PK-folded action `update()` hands the overlay write (`args.onConflict ??`
the PK's default): that action is for the PK alone, and passing it would let a
`primary key on conflict replace` silently delete a row colliding on a plain
UNIQUE. Once the merged check has passed or REPLACE-tombstoned every live
conflict, the PK-folded action the overlay sees is inert for secondary UNIQUEs.

### Tombstones for Evicted Rows

`insertTombstoneForPK` writes a row with PK columns populated and all other
columns (including the constrained UNIQUE columns) set to NULL, plus the
tombstone marker. The null UNIQUE columns ensure the tombstone itself never
matches a future merged-view UNIQUE check, and the underlying scan skips any
PK that has a tombstone in the overlay.

### Trade-offs

- Non-PK UNIQUE checks seek the backing index on both sides (O(log n) in the overlay
  plus O(log n) in the underlying) rather than scanning, collated or not, for an
  index-derived constraint and — on the built-in backends and the default memory
  overlay — for one declared in the table definition. The O(n) full scan of the
  underlying remains for an underlying module without `getUniqueConstraintIndex`. The
  full scan of the overlay remains for a host-supplied overlay module without
  `getUniqueConstraintIndex` (on a rule declared in the table definition), and for an
  overlay schema in which the rule's copy or its index cannot be found. Both sides keep
  scanning for a constraint over a collation-blind (`json` / temporal) column enforced
  under a non-BINARY collation (see `seekableUniqueIndex`). The overlay's own UNIQUE
  enforcement covers overlay-only conflicts; the merged-view search fills the
  underlying-only gap.
- Same-PK REPLACE returns null instead of carrying the replaced row back to
  the DML executor, so FK CASCADE side-effects do not fire for replacements
  resolved through the isolation layer (tracked separately).
- Merged secondary and unordered reads take the overlay's modified keys from a maintained key
  index ([Index Scan Merge](#index-scan-merge)) rather than a per-read overlay scan. Cost:
  memory proportional to the overlay, and one more structure every overlay write path must
  keep in step (a path that cannot must invalidate). Declined alternative: probe the overlay
  by primary key for each committed row the read returns. That needs no second structure, but
  is slower than a set lookup for a large read over a small overlay, which is the common case.
- Merged secondary reads take their in-window staged rows from equality seeks of the overlay's
  copy of the scanned index ([Index Scan Merge](#index-scan-merge)), so an indexed equality or
  `in (…)` read costs the same however much the transaction has staged. A full overlay scan, O(staged
  rows) per read, remains for an index name the underlying minted, for range plans, for
  unordered paths, for module-specific seeks, and for a semantic-ordering (or otherwise
  unseekable) leading key column, and for an `in (…)` list longer than the overlay's row count.

---

The six hard problems this design has to solve — and how each is handled — live in
[Isolation Layer — Challenges and Mitigations](design-isolation-challenges.md).

---

## Relationship to Memory VTab

### Current Memory VTab Architecture

The memory vtab uses `inheritree` BTrees for both storage and isolation in a tightly integrated design:

- Base data stored in BTrees
- Transaction layers created via BTree copy-on-write inheritance
- Efficient single-layer design, but couples storage and isolation

### Future Options

**Option A: Keep Memory VTab Special**

Memory vtab continues using integrated approach for performance. Isolation layer used only for store and custom modules.

- Pros: No performance regression for memory vtab
- Cons: Two isolation implementations to maintain

**Option B: Unify Under Isolation Layer**

Create a "raw memory module" (BTrees, no isolation) and wrap with isolation layer.

- Pros: Single isolation implementation, simpler memory vtab
- Cons: Some performance overhead, two layers of BTrees

**Recommendation:** Start with Option A. Measure performance of Option B. Migrate if overhead is acceptable.

---

## API Surface

### Wrapping a Module

```typescript
import { IsolationModule } from '@quereus/isolation';
import { StoreModule } from '@quereus/store';
import { MemoryModule } from '@quereus/quereus';

// Create underlying module (the persistent storage)
const storeModule = new StoreModule(leveldb);

// Create overlay module (for uncommitted changes)
const overlayModule = new MemoryModule();  // Or another StoreModule, etc.

// Wrap with isolation
const isolatedModule = new IsolationModule({
  underlying: storeModule,
  overlay: overlayModule,
});

// Register with database
db.registerModule('store', isolatedModule);
```

### Checking Capabilities

```typescript
const caps = isolatedModule.getCapabilities();
// { isolation: true, savepoints: true, persistent: true, ... }
```

### Transparent Usage

Once wrapped, usage is identical to any other module:

```sql
CREATE VIRTUAL TABLE users USING store (...);
BEGIN;
INSERT INTO users VALUES (1, 'Alice');
SELECT * FROM users WHERE id = 1;  -- Returns Alice (read-your-own-write)
ROLLBACK;
SELECT * FROM users WHERE id = 1;  -- Returns nothing
```

---

## Testing Strategy

### Unit Tests

- `OverlayState`: insert, update, delete, iteration, savepoints
- `MergeIterator`: all combinations of overlay/underlying states
- Secondary index tracking: insert, update, delete propagation

### Property-Based Tests

Using fast-check or similar:

- Generate random sequences of operations
- Apply to isolated module and a reference implementation
- Verify results match

### Integration Tests

- Wrap memory vtab with isolation layer, run existing memory vtab tests
- Wrap store module with isolation layer, verify read-your-own-writes
- Multi-table transactions with mixed modules

---

## References

- [SQLite Virtual Table docs](https://sqlite.org/vtab.html) — Transaction semantics
- [LSM-Tree](https://en.wikipedia.org/wiki/Log-structured_merge-tree) — Similar merge concepts
- Memory VTab source — Reference implementation for overlay module with isolation support

