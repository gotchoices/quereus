# @quereus/sync

> **Stability: Experimental** — a research track; the API, the wire protocol, and the
> stored bytes may change or disappear without notice, in any release including a patch.
> See [Stability Tiers](../../docs/stability.md#tiers).

CRDT-based multi-master sync framework for [Quereus](https://github.com/gotchoices/quereus). Enables offline-first applications with automatic conflict resolution.

## Features

- **Multi-master replication**: Any replica can write, changes merge automatically
- **Column-level LWW**: Last-Write-Wins at the column level for fine-grained conflict resolution
- **Hybrid Logical Clocks**: Causally-ordered timestamps that work offline
- **Transport agnostic**: Bring your own WebSocket, HTTP, or WebRTC transport
- **Offline-first**: Local changes sync when connectivity returns
- **Schema sync**: DDL changes (CREATE TABLE, ALTER TABLE) propagate across replicas

## Installation

```bash
npm install @quereus/sync @quereus/store
```

## Quick Start

```typescript
import { Database } from '@quereus/quereus';
import { LevelDBProvider, LevelDBStore } from '@quereus/plugin-leveldb';
import { StoreEventEmitter, StoreModule } from '@quereus/store';
import { createSyncModule, createStoreAdapter } from '@quereus/sync';

// Create the database and its store with event emitter
const db = new Database();
const storeEvents = new StoreEventEmitter();
const storeModule = new StoreModule(new LevelDBProvider({ basePath: './data' }), storeEvents);
db.registerModule('store', storeModule);
const kv = await LevelDBStore.open({ path: './sync-metadata' });

// Load the stored tables BEFORE creating the sync module: while it opens, it records
// what the last run committed but did not get to record, and needs the tables for that.
await storeModule.rehydrateCatalog(db);

// Create sync module (tracks CRDT metadata, emits sync events).
// `db` is the Quereus Database; `storeModule` is the StoreModule the synced
// tables use — the adapter resolves each table through it, so inbound writes
// get table-owned key encoding, secondary-index maintenance, and post-apply
// reporting through the engine (materialized views, Database.watch).
//
// `transactionSource: db` wires local-change capture to the engine's
// transaction-commit boundary: the HLC ticks once per committed transaction and
// every fact of that transaction shares its base HLC (differing only by opSeq).
const { syncManager, syncEvents } = await createSyncModule(kv, {
  transactionSource: db,
  applyToStore: createStoreAdapter({ db, storeModule, events: storeEvents }),
  getTableSchema: (schema, table) => db.schemaManager.getTable(schema, table),
});

// Subscribe to sync events for UI
syncEvents.onRemoteChange((event) => {
  console.log('Remote changes applied:', event.changes.length);
});

// Get changes to send to a replica that asked for them
const changes = await syncManager.getChangesSince(peerSiteId);

// Or, pushing upstream to the server this replica follows: only what it wrote
const toPush = await syncManager.getChangesToPush(serverSiteId, sentWatermark);

// Apply received changes from a remote replica
const result = await syncManager.applyChanges(changeSets);
```

### Closing

A local commit is recorded for sync just after the engine commits it. Start no new statements, wait for the recording, and then close in this order:

```typescript
await syncManager.whenCommitsSettled(); // every commit so far is recorded
await kv.close();                       // the sync metadata
await db.close();                       // clears the table definitions, which recording reads
await storeModule.closeAll();           // the data
```

A process that stops without this loses no change. Each local transaction leaves a note in `kv` before it commits, and the next `createSyncModule` records what the notes still name, with a new timestamp. See [Pending captures](../../docs/sync-transactions.md#pending-captures) for the details and limits.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      Application                             │
├─────────────────────────────────────────────────────────────┤
│  SyncManager                                                 │
│  ├── HLCManager (Hybrid Logical Clock)                      │
│  ├── ColumnVersionStore (LWW metadata)                      │
│  ├── TombstoneStore (deletion tracking)                     │
│  ├── ChangeLogStore (changes in filing order)               │
│  ├── PendingCaptureStore (commits not yet recorded)         │
│  ├── PeerStateStore (delta sync state)                      │
│  ├── SchemaMigrationStore (DDL tracking)                    │
│  └── SchemaVersionStore (schema conflict resolution)        │
├─────────────────────────────────────────────────────────────┤
│  @quereus/store (KVStore)                                   │
└─────────────────────────────────────────────────────────────┘
```

## Sync Protocol

### Delta Sync

When replicas have synced before:

```typescript
// Can the peer's watermark still be served in full? False once a tombstone
// above it has been pruned (the delta floor) — the peer needs a snapshot then.
if (await syncManager.canDeltaSync(sinceHLC)) {
  // Get changes since last sync
  const changes = await syncManager.getChangesSince(peerSiteId, sinceHLC);
  // Apply received changes (applyToStore callback set at construction)
  const result = await syncManager.applyChanges(changeSets);
  // result: { applied, skipped, conflicts, transactions }
}

// On the receiving side, the next `sinceHLC` is the reply's resume position
// (`replyWatermark`, exported from this package): where the sender filed its
// last change, not that change's write time.
const next = replyWatermark(changeSets);
if (next) await syncManager.updatePeerSyncState(senderSiteId, next);
```

The watermark is a position in the sender's change log, so a change the sender received
late (an offline device reconnecting) is still delivered to a peer that had already read
newer ones. See `docs/sync-protocol.md` § Delta Sync Optimization.

### Snapshot Sync

For new replicas or when delta sync isn't available:

```typescript
// Stream snapshot chunks
for await (const chunk of syncManager.getSnapshotStream(1000)) {
  sendToPeer(chunk);
}

// Apply received snapshot stream
await syncManager.applySnapshotStream(chunks, (progress) => {
  console.log(`${progress.tablesProcessed}/${progress.totalTables} tables`);
});

// Or use non-streaming full snapshot
const snapshot = await syncManager.getSnapshot();
await syncManager.applySnapshot(snapshot);
```

### Checkpoint / Resume

Streaming snapshots support checkpoint-based resumption:

```typescript
// After a restart the snapshotId is gone (it only ever arrived in the header
// chunk), so discover any interrupted transfer instead. A non-empty list means
// this replica's data is PARTIAL — an apply cleared local metadata and never
// reached its footer.
const [checkpoint] = await syncManager.listSnapshotCheckpoints();

// Or look one up directly, when the id is still in hand
// const checkpoint = await syncManager.getSnapshotCheckpoint(snapshotId);

if (checkpoint) {
  // Resume from where we left off...
  for await (const chunk of syncManager.resumeSnapshotStream(checkpoint)) {
    sendToPeer(chunk);
  }
  // ...or abandon a transfer that will not be resumed:
  // await syncManager.clearSnapshotCheckpoint(checkpoint.snapshotId);
}
```

A `SnapshotCheckpoint` holds a `Uint8Array` site id and a `bigint` HLC wall time,
so it is **not** JSON-safe as-is. To send one to a peer (e.g. in a
`resume_snapshot` message), run it through `serializeSnapshotCheckpoint` and
recover it on the far side with `deserializeSnapshotCheckpoint`.

## Events

Subscribe to sync events for UI updates:

```typescript
syncEvents.onLocalChange((event) => {
  console.log('Local changes:', event.changes.length, 'pending:', event.pendingSync);
});

syncEvents.onRemoteChange((event) => {
  console.log('Remote changes from:', event.siteId, event.changes.length);
  refreshUI();
});

syncEvents.onConflictResolved((event) => {
  console.log('Conflict:', event.table, event.column, 'winner:', event.winner);
});

syncEvents.onSyncStateChange((state) => {
  console.log('Sync state:', state.status);
});
```

## Conflict Resolution

Conflicts are resolved automatically using Last-Write-Wins at the column level:

- Each column has an associated HLC timestamp
- When merging, the column with the higher HLC wins
- Ties are broken by site ID (deterministic ordering)

This means concurrent updates to *different* columns of the same row both apply, while updates to the *same* column use the latest value.

## API

### Core Exports

- `createSyncModule(kv, options?)` - Factory to create sync manager and event emitter. Pass `transactionSource` (the engine `Database`) to capture local changes at the transaction boundary; omit it for a relay-only deployment (e.g. a coordinator)
- `createStoreAdapter({ db, storeModule, events, applyForeignKeyActions? })` - Creates an `ApplyToStoreCallback` for applying remote changes. Applies rows through `StoreTable.applyExternalRowChanges` (table-owned keying, secondary-index maintenance) and reports each invocation as one `Database.ingestExternalRowWrite` batch (materialized-view maintenance, `Database.watch` capture, commit-time assertions), with the row writes inside its exec-mutex hold so a local edit made while the apply is in flight keeps the cells it changed. `applyForeignKeyActions` (default `false`) opts inbound update/delete into parent-side FK actions — only enable when the replication stream does not already carry the origin's cascade effects; cascaded child writes are recorded as *local* changes and propagate outward. The callback is host-driven: never invoke it from within statement execution. It writes only while no transaction is open on `db`: it waits for one that is, and logs a warning after 10 seconds, so code that has a transaction open must not await `applyChanges` before ending it ([details](../../docs/sync-transactions.md#a-batch-waits-for-an-open-transaction)). Inbound **assertion** violations are *detect-and-notify*: a local commit-time global assertion the merged batch trips is reported via `onAssertionViolation` while the data and its derived effects (MV, `Database.watch`) converge on the first apply — no divergence, no throw, no retry (trust-the-origin: the data must land regardless). A genuine per-change **storage** failure still aborts: it is collected in `ApplyToStoreResult.errors`, the consumer leaves CRDT metadata uncommitted, and the next sync attempt re-resolves and converges (value-identical re-application is suppressed)
- `registerBasisLifecycleTvf(db, syncManager)` - Opt-in: register the `quereus_basis_lifecycle()` introspection TVF against an engine `Database`, so a developer can list legacy / retirement-candidate basis tables from SQL (`select "table", state, "unmappedSince" from quereus_basis_lifecycle() where state = 'derivation-source-only'`). A pure read-only convenience over `SyncManager.getBasisTableLifecycle()`; call once after `createSyncModule(...)`
- `SyncManager` - Main sync coordination interface. `whenCommitsSettled()` resolves once every local commit so far is recorded; see [Closing](#closing)
- `SyncEventEmitter` / `SyncEventEmitterImpl` - Event subscription interface and implementation

### Maintenance Exports

The five housekeeping sweeps (`drainHeldChanges` / `pruneQuarantine` / `pruneTombstones` / `repairChangeLog` / `evictExpiredBasisTables`) are methods on `SyncManager`; this package deliberately schedules none of them — the host arms the timer. What it does ship is the *shape* of one pass, so every host runs the same semantics:

- `runSyncMaintenancePass(target, log)` - Runs all five sweeps in drain-before-prune order. Each sweep is error-isolated (a throw is reported to `log` and the remaining sweeps still run); the pass never rejects
- `createSyncMaintenanceTicker(getTarget, log)` - Wraps the pass with the single-flight and null-target guards a timer needs. The collapsed tick resolves immediately rather than joining the running pass — a host that must *await* the in-flight pass (to close stores at shutdown) should hold the pass promise itself
- `SYNC_MAINTENANCE_INTERVAL_MS` - Suggested cadence (5 minutes), sized for the one latency-sensitive sweep (`drainHeldChanges`). A host where that sweep is inert — a relay with no `getTableSchema` oracle — is free to run slower
- `SyncMaintenanceTarget` / `MaintenanceLogger` - The structural slice of `SyncManager` the pass calls, and the failure-reporting callback

### Clock Exports

- `HLCManager` - Hybrid Logical Clock manager
- `generateSiteId()` - Generate unique 16-byte site identifier
- `siteIdToBase64(id)` / `siteIdFromBase64(str)` - Site ID serialization
- `compareHLC(a, b)` / `hlcEquals(a, b)` - HLC comparison utilities

### Protocol Types

- `ChangeSet` - Collection of changes from one transaction
- `Change` (`ColumnChange | RowDeletion`) - Single column or row change
- `SchemaMigration` - Schema change (CREATE/ALTER/DROP TABLE)
- `SnapshotChunk` - Streaming snapshot data, in emission order: header, schema-migration, table-start, column-versions, table-end, tombstone, footer. All DDL precedes all table data — see docs/sync-protocol.md § Streaming Snapshot API
- `ApplyResult` - Result of applying changes (applied, skipped, conflicts, transactions)
- `SyncConfig` / `DEFAULT_SYNC_CONFIG` - Configuration (retentionHorizonMs, allowResurrection, etc.)

## Related Packages

- [`@quereus/store`](../quereus-store/) - Storage base layer (required)
- [`@quereus/sync-client`](../quereus-sync-client/) - WebSocket sync client (handles connection, reconnection, batching)
- [`@quereus/sync-coordinator`](../sync-coordinator/) - Server-side coordinator

## License

MIT

