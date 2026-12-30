/**
 * SyncManager - main API for sync operations.
 *
 * This interface defines the transport-agnostic sync API.
 * Applications implement their own transport layer and call these methods.
 */

import type { Database, LensDeploymentSnapshot } from '@quereus/quereus';
import type { HLC } from '../clock/hlc.js';
import type { SiteId } from '../clock/site.js';
import type { ApplyResult, ChangeSet, Snapshot, SnapshotChunk, SnapshotProgress } from './protocol.js';
import type { BasisTableLifecycleRecord } from '../metadata/basis-lifecycle.js';

/** What {@link SyncManager.adoptUnrecordedRows} recorded. */
export interface AdoptedRows {
  /** The tables that had rows recorded. */
  tables: Array<{ schema: string; table: string }>;
  /** How many rows were recorded, across those tables. */
  rows: number;
}

/**
 * Main sync manager interface.
 *
 * This is the primary API for sync operations. Applications use this to:
 * - Get changes to send to peers
 * - Apply changes received from peers
 * - Manage sync state
 */
export interface SyncManager {
  /**
   * Get this replica's site ID.
   */
  getSiteId(): SiteId;

  /**
   * Resolves once every local transaction committed so far has been recorded.
   *
   * Recording runs behind the engine's commit, so a host that is closing waits for this
   * first, then closes the metadata store, then the database: recording reads the table
   * definitions, which closing the database clears. A commit a host does not wait for is
   * not lost. It is recorded at the next start, with that start's timestamp.
   */
  whenCommitsSettled(): Promise<void>;

  /**
   * Get current HLC for state comparison.
   */
  getCurrentHLC(): HLC;

  /**
   * Get everything this replica filed in its change log after `sinceHLC`, in the
   * order it filed it.
   *
   * `sinceHLC` is a position in THIS replica's change log, not a write time: the
   * peer passes back the watermark of the last reply it applied (`replyWatermark`,
   * each set's `cursor`, or its `hlc` where it has none). A change this replica
   * received late is filed after everything it already had, so a peer that had
   * read newer changes still receives it.
   *
   * @param peerSiteId - The peer requesting changes
   * @param sinceHLC - The peer's received watermark for this replica (omit for full sync)
   * @returns Array of change sets to send to the peer
   */
  getChangesSince(peerSiteId: SiteId, sinceHLC?: HLC): Promise<ChangeSet[]>;

  /**
   * What this replica should push upstream to `peerSiteId`: facts and schema migrations
   * this replica wrote, plus held store-and-forward changes not written by that peer, all
   * after `sinceHLC`. Same shape and transaction-grained bound as {@link getChangesSince}.
   * Omitting `sinceHLC` starts from the beginning of the change log; the result is still
   * one bounded batch. An empty result means nothing is left to push.
   *
   * Other devices' changes are left out on the assumption that the peer is the one route
   * they travel by: this replica received them from it, so it has them. A replica also
   * learning them over a second transport must forward them with {@link getChangesSince}.
   *
   * Unlike {@link getChangesSince}, `sinceHLC` here is a write time (the greatest
   * `ChangeSet.hlc` the peer acknowledged), and the sets returned carry no `cursor`.
   *
   * @param peerSiteId - The peer being pushed to
   * @param sinceHLC - The sent watermark for that peer (see {@link getPeerSentState})
   * @returns Array of change sets to send to the peer
   */
  getChangesToPush(peerSiteId: SiteId, sinceHLC?: HLC): Promise<ChangeSet[]>;

  /**
   * Apply changes received from a peer.
   *
   * Changes are applied atomically per transaction.
   * Conflicts are resolved using column-level LWW.
   *
   * **Order-independent**: `changes` may be in any order and produces the same
   * committed state as the HLC-ordered array — every ordering decision (which write
   * survives, which DDL runs first, what the table row becomes) is made from the
   * facts' HLCs, not from their position in the array. Callers assembling a batch
   * from several senders, or passing one through an approval hook, need not sort it.
   *
   * **Waits for an open local transaction** on the database before it writes, so code that
   * has one open must not await this before ending it (docs/sync-transactions.md § A batch
   * waits for an open transaction).
   *
   * @param changes - Change sets received from a peer, in any order
   * @returns Statistics about what was applied
   */
  applyChanges(changes: ChangeSet[]): Promise<ApplyResult>;

  /**
   * Whether an incremental request `since sinceHLC` can be served in full.
   *
   * False once this replica has pruned a tombstone it had filed above
   * `sinceHLC` — the delete it backed can no longer be delivered, so the peer
   * must take a full snapshot instead (see {@link getDeltaFloor}). Nothing
   * else is consulted: no peer state, no wall clock. A watermark is the position
   * of the last change a peer received, not the time it last synced, so a quiet
   * database never ages a peer out of delta sync on its own.
   *
   * @param sinceHLC - The peer's received watermark for this replica
   */
  canDeltaSync(sinceHLC: HLC): Promise<boolean>;

  /**
   * The delta floor: the greatest filing position of any tombstone this replica
   * has pruned, or `undefined` when nothing deliverable has ever been pruned. An
   * incremental request `since T` is complete iff `T >= floor`. Raised by
   * {@link pruneTombstones} and inherited from a snapshot's sender on apply.
   */
  getDeltaFloor(): Promise<HLC | undefined>;

  /**
   * Get a full snapshot for initial sync or TTL expiration recovery.
   *
   * This includes all current data and schema state.
   */
  getSnapshot(): Promise<Snapshot>;

  /**
   * Apply a full snapshot, replacing rows as well as metadata: each table the
   * snapshot has a section for ends up holding exactly the snapshot's rows, so a
   * local row it does not carry is deleted, and a table with no section is left
   * alone. See docs/sync.md § Snapshots replace rows.
   *
   * Used for initial sync or when delta sync is not possible.
   *
   * @param snapshot - Full snapshot from a peer
   */
  applySnapshot(snapshot: Snapshot): Promise<void>;

  /**
   * The tables holding at least one live row with no sync record, usually written
   * before sync attached. A snapshot covering such a table would delete those rows
   * (docs/sync.md § Rows sync has never recorded). Materialized views and `memory`
   * tables are not reported: a snapshot cannot delete from them.
   *
   * Read-only. Waits for local commits and remote applies already under way, so a row
   * that is merely about to be recorded is not reported. Empty on a peer with no engine.
   *
   * Meaningless while a snapshot checkpoint exists: the apply cleared the metadata, so
   * every row would look unrecorded. Check {@link listSnapshotCheckpoints} first.
   */
  findTablesWithUnrecordedRows(): Promise<Array<{ schema: string; table: string }>>;

  /**
   * Record every unrecorded row as a local change, along with any schema migration
   * its table lacks, so the rows reach the server and every other device. The rows get
   * the time of adoption, so they beat older edits of the same key elsewhere.
   * Idempotent: a row that has a record is skipped, so an interrupted run is finished
   * by calling this again. Returns what was recorded. On a peer with no engine it does
   * nothing and logs a warning. A table outside the store module is skipped with a
   * warning, because no receiver could write its rows.
   *
   * Rejects, recording nothing further, while a snapshot checkpoint exists (the apply
   * cleared the metadata, so every row would be stamped as new) or while an explicit
   * transaction is open (its uncommitted rows look unrecorded, and may yet roll back).
   * A snapshot apply started during a run waits for it to finish.
   */
  adoptUnrecordedRows(): Promise<AdoptedRows>;

  /**
   * Update the received watermark for a peer: how far through that peer's change
   * log this replica has read.
   *
   * Called after applying an ordered reply from the peer, with `replyWatermark` of
   * that reply, or after applying its snapshot, with the snapshot's header HLC.
   *
   * @param peerSiteId - The peer we synced with
   * @param hlc - The position in the peer's change log we have read up to
   */
  updatePeerSyncState(peerSiteId: SiteId, hlc: HLC): Promise<void>;

  /**
   * Get the received watermark for a peer.
   *
   * @param peerSiteId - The peer to check
   * @returns The position in the peer's change log we have read up to, or undefined if never synced
   */
  getPeerSyncState(peerSiteId: SiteId): Promise<HLC | undefined>;

  /**
   * Update the sent watermark for a peer — the highest HLC (a write time of our
   * own) we have pushed to it and had acknowledged. Persisted separately from {@link updatePeerSyncState}
   * (the received watermark) so a client can resume delta-push after a restart
   * instead of re-sending its entire local history.
   *
   * @param peerSiteId - The peer we pushed to
   * @param hlc - The HLC we have confirmed sent up to
   */
  updatePeerSentState(peerSiteId: SiteId, hlc: HLC): Promise<void>;

  /**
   * Get the sent watermark for a peer.
   *
   * @param peerSiteId - The peer to check
   * @returns The highest HLC we have confirmed pushed, or undefined if none
   */
  getPeerSentState(peerSiteId: SiteId): Promise<HLC | undefined>;

  /**
   * Prune expired tombstones, except a delete this replica wrote that a peer has yet
   * to acknowledge, which stays whatever its age (docs/sync.md § Tombstones and Deletions).
   *
   * Should be called periodically to clean up old tombstones.
   * Returns the number of tombstones pruned.
   */
  pruneTombstones(): Promise<number>;

  /**
   * Prune quarantined out-of-basis straggler changes older than the retention
   * horizon. A held change past the horizon was already outside the delivery
   * guarantee. Call from the same periodic maintenance path as
   * {@link pruneTombstones}. Returns the number of entries pruned.
   */
  pruneQuarantine(): Promise<number>;

  /**
   * Repair pass over the change log: delete every entry whose target record is
   * already gone. Forward cleanup (`deleteRowVersionsAndLogEntries` / the change-log
   * deletion in {@link pruneTombstones}) only stops *new* orphans — an entry whose
   * record died before that cleanup existed is orphaned forever unless something
   * scans the log itself. A dropped table's entries wait for this pass too: the drop
   * deletes its records, not their index entries. Nothing is incorrect while orphans
   * remain (a resolved-to-`null` entry already produces no output), so this is a
   * storage/scan-cost cleanup, safe to run at any time with no peer coordination.
   *
   * Host-driven — call from the same periodic maintenance path as
   * {@link pruneTombstones} / {@link pruneQuarantine} / {@link evictExpiredBasisTables};
   * the library adds no timer. Idempotent and cheap on a replica with nothing to
   * repair: every entry resolves and none are deleted. Returns the number of
   * entries removed.
   */
  repairChangeLog(): Promise<number>;

  /**
   * Replay held out-of-basis changes (`quarantine` + forwardable `store-and-forward`
   * entries) into tables that have since reappeared in the local basis — the revival
   * path of the unknown-table contract (`docs/migration.md` § 4 Contract). Each held
   * change is resolved against the now-present table exactly like a fresh inbound
   * change (LWW / tombstone-blocking / `allowResurrection`) and cleared from the hold
   * on resolution, whether or not it applied.
   *
   * Host-driven — call from the same periodic maintenance path as
   * {@link pruneTombstones} / {@link pruneQuarantine} / {@link evictExpiredBasisTables},
   * or right after re-creating a table / applying an inbound `create_table`. The
   * library adds no timer and never drains inline during {@link applyChanges}.
   *
   * Scope mirrors `QuarantineStore.list`: `(schema, table)` drains one table,
   * `(schema)` a schema, `()` sweeps every held entry whose table is back. A no-op
   * returning 0 without a `getTableSchema` oracle (a relay-only coordinator cannot
   * tell which held tables are present). Returns the number of held entries drained
   * (cleared from the hold). Fires `onHeldChangesDrained` once per drained table and
   * `onRemoteChange` for the applied changes.
   */
  drainHeldChanges(schema?: string, table?: string): Promise<number>;

  /**
   * Cumulative unknown-table disposition stats since process start.
   *
   * `ignored` / `quarantined` / `forwarded` count diverted changes by
   * disposition; `byTable` counts diverted changes per `schema.table` (the union
   * across all dispositions — the per-disposition counters partition it).
   * `forwarded` counts changes **held as forwardable at apply time** under the
   * `store-and-forward` disposition (held once). `relayed` counts forwardable
   * changes **re-offered through `getChangesSince` or `getChangesToPush`** — relay activity, distinct
   * from `forwarded`: one held entry is relayed possibly many times until it GCs,
   * so `relayed` grows with outbound relay traffic rather than with distinct
   * stragglers. Mirrors the engine's `getMaterializedViewCollisionStats()` pattern
   * (observe-only, in-memory).
   */
  getUnknownTableStats(): {
    ignored: number;
    quarantined: number;
    forwarded: number;
    relayed: number;
    byTable: Map<string, number>;
  };

  // ============================================================================
  // Basis-table lifecycle (legacy-table retirement bookkeeping)
  // ============================================================================

  /**
   * Record one logical schema's lens deployment over its basis, updating the
   * durable per-basis-table lifecycle classification (`docs/migration.md`
   * § 2 Converge). Driven by the `notifyLensDeployment` engine hook, forwarded
   * from the basis-backing store module.
   *
   * The snapshot is scoped to one logical schema, so each schema's directly-mapped
   * contribution is stored separately (`mappedBy`) and the aggregate state ORs
   * them — a basis table stays `directly-mapped` until the *last* mapper drops it.
   * Transitions stamp `mappedSince` / `unmappedSince` and emit `onBasisTableLifecycle`.
   *
   * Advisory bookkeeping: a throwing call must never abort the deploy. The store
   * forwarder wraps the listener in try/catch, so an exception here is logged and
   * swallowed there.
   */
  recordLensDeployment(
    db: Database,
    logicalSchemaName: string,
    snapshot: LensDeploymentSnapshot,
  ): Promise<void>;

  /**
   * Read the persisted basis-table lifecycle records (survives restart — no
   * in-memory-only state). Each record combines the static classification
   * (`state` + `mappedSince` / `unmappedSince` / `detachedAt`) with the dynamic
   * `lastDirectlyMappedWriteAt` signal and any captured `evictPolicy` override —
   * the "safe to retire" reading is `state` is `derivation-source-only` /
   * `detached` and the quiet clock is older than the effective horizon.
   */
  getBasisTableLifecycle(): Promise<BasisTableLifecycleRecord[]>;

  /**
   * Reclaim the local storage of every detached basis table quiet past its
   * effective retention horizon (`docs/migration.md` § 4 Contract). Host-driven —
   * call from the same periodic maintenance path as {@link pruneTombstones} /
   * {@link pruneQuarantine}; the library adds no timer. A no-op when no
   * `dropLocalTable` reclaim callback was wired (e.g. a relay-only coordinator).
   * Returns the number of tables evicted. Fires `onBasisTableEvicted` per drop.
   *
   * @param now - Wall-clock ms used for horizon math (defaults to `Date.now()`).
   */
  evictExpiredBasisTables(now?: number): Promise<number>;

  // ============================================================================
  // Streaming Snapshot API
  // ============================================================================

  /**
   * Stream a snapshot as chunks for memory-efficient transfer.
   *
   * Use this instead of getSnapshot() for large databases.
   * Chunks are yielded in order and can be sent over any streaming transport.
   *
   * @param chunkSize - Max column version entries per chunk (default: 1000)
   */
  getSnapshotStream(chunkSize?: number): AsyncIterable<SnapshotChunk>;

  /**
   * Apply a streamed snapshot.
   *
   * Processes chunks as they arrive, minimizing memory usage.
   * Supports resumption via checkpoint tracking. Replaces rows the same way
   * {@link applySnapshot} does, once, at the footer.
   *
   * @param chunks - Async iterable of snapshot chunks
   * @param onProgress - Optional progress callback
   */
  applySnapshotStream(
    chunks: AsyncIterable<SnapshotChunk>,
    onProgress?: (progress: SnapshotProgress) => void
  ): Promise<void>;

  /**
   * Get a resumable checkpoint for an in-progress snapshot.
   *
   * Used to resume an interrupted snapshot transfer.
   *
   * @param snapshotId - The snapshot ID to get checkpoint for
   */
  getSnapshotCheckpoint(snapshotId: string): Promise<SnapshotCheckpoint | undefined>;

  /**
   * List every saved checkpoint for an interrupted snapshot apply.
   *
   * A non-empty result means this replica's data is PARTIAL: a snapshot apply
   * cleared existing sync metadata and did not reach its footer. Callers use
   * this to discover a resumable transfer whose `snapshotId` they no longer
   * hold (it only ever arrived in the snapshot's header chunk).
   *
   * Ordering is unspecified; pick by `createdAt` when more than one exists.
   */
  listSnapshotCheckpoints(): Promise<SnapshotCheckpoint[]>;

  /**
   * Discard a saved checkpoint without applying anything.
   *
   * `applySnapshotStream` already clears its own checkpoint on success; this is
   * for callers abandoning a transfer they will not resume (e.g. discarding
   * superseded checkpoints when several are present).
   *
   * Calling this for an IN-FLIGHT apply's snapshotId is not guarded: the apply
   * simply re-saves the record at its next flush, so nothing corrupts — the
   * transfer only loses one resume position in the interim.
   */
  clearSnapshotCheckpoint(snapshotId: string): Promise<void>;

  /**
   * Resume a snapshot transfer from a checkpoint.
   *
   * @param checkpoint - Previously saved checkpoint
   */
  resumeSnapshotStream(checkpoint: SnapshotCheckpoint): AsyncIterable<SnapshotChunk>;
}

/**
 * Checkpoint for resumable snapshot transfers.
 */
export interface SnapshotCheckpoint {
  readonly snapshotId: string;
  readonly siteId: SiteId;
  readonly hlc: HLC;
  /** Last completed table index. */
  readonly lastTableIndex: number;
  /** Last completed entry within current table. */
  readonly lastEntryIndex: number;
  /** Tables completed so far. */
  readonly completedTables: string[];
  /** Total entries processed. */
  readonly entriesProcessed: number;
  /** Timestamp when checkpoint was created. */
  readonly createdAt: number;
}
