/**
 * CoordinatorService - Main service layer for multi-tenant sync coordination.
 *
 * Manages multiple database stores with lazy loading and provides
 * sync operations with validation hooks and client session management.
 *
 * This is a generic implementation. Applications provide custom database ID
 * handling, cascade delete, and other app-specific behavior via hooks.
 */

import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { InMemoryKVStore } from '@quereus/store';
import {
  type HLC,
  type SiteId,
  type ChangeSet,
  type ApplyResult,
  type SnapshotChunk,
  type SnapshotCheckpoint,
  type SerializedChangeSet,
  type SyncManager,
  createSyncModule,
  siteIdFromBase64,
  siteIdEquals,
  siteIdToBase64,
} from '@quereus/sync';
import { serviceLog, authLog, serializeChangeSet, deserializeChangeSet } from '../common/index.js';
import type { CoordinatorConfig } from '../config/types.js';
import {
  createCoordinatorMetrics,
  type CoordinatorMetrics,
} from '../metrics/index.js';
import type {
  ClientIdentity,
  ClientSession,
  AuthContext,
  SyncOperation,
  CoordinatorHooks,
} from './types.js';
import { StoreManager, type StoreEntry, type StoreManagerHooks, type StoreContext } from './store-manager.js';
import { CoordinatorMaintenanceLoop } from './maintenance.js';
import { type S3StorageConfig, createS3Client } from './s3-config.js';
import { S3BatchStore } from './s3-batch-store.js';
import {
  S3SnapshotStore,
  type DownloadedSnapshot,
  type SnapshotMetadata,
  type SnapshotScheduleConfig,
} from './s3-snapshot-store.js';
import { S3Coverage } from './s3-coverage.js';
import { addMissingChanges, isEmptyCopy } from './copy-merge.js';

/**
 * Outcome of a `getChangesSince` request. `snapshot-required` means the
 * client's watermark predates the store's delta floor — a deletion it needs
 * has been pruned — so no incremental reply can be complete; the transport
 * tells the client to take a full snapshot instead.
 */
export type GetChangesOutcome =
  | { kind: 'changes'; changeSets: ChangeSet[] }
  | { kind: 'snapshot-required'; deltaFloor: HLC };

/**
 * Options for creating a CoordinatorService.
 */
export interface CoordinatorServiceOptions {
  /** Full configuration */
  config: CoordinatorConfig;
  /** Custom hooks for validation/auth */
  hooks?: CoordinatorHooks;
  /** Custom metrics (uses global registry if not provided) */
  metrics?: CoordinatorMetrics;
  /** Hooks for customizing store behavior (database ID handling, path resolution) */
  storeHooks?: StoreManagerHooks;
  /** S3 configuration for durable batch storage (optional) */
  s3Config?: S3StorageConfig;
  /** Snapshot schedule configuration (optional) */
  snapshotConfig?: Partial<SnapshotScheduleConfig>;
}

/**
 * Multi-tenant coordinator service that manages sync operations with hooks.
 */
export class CoordinatorService {
  private readonly config: CoordinatorConfig;
  private readonly hooks: CoordinatorHooks;
  private readonly metrics: CoordinatorMetrics;
  private readonly _storeManager: StoreManager;
  private readonly s3BatchStore?: S3BatchStore;
  private readonly s3SnapshotStore?: S3SnapshotStore;
  private readonly coverage = new S3Coverage();
  /** Per database, the running merge of the bucket's changes into the local copy. Never rejects. */
  private readonly runningMerges = new Map<string, Promise<void>>();
  private readonly maintenanceLoop: CoordinatorMaintenanceLoop;

  /** Active WebSocket sessions by connection ID */
  private readonly sessions = new Map<string, ClientSession>();
  /** Connection IDs by database ID for broadcasting */
  private readonly databaseToConnections = new Map<string, Set<string>>();

  private initialized = false;

  constructor(options: CoordinatorServiceOptions) {
    this.config = options.config;
    this.hooks = options.hooks || {};
    this.metrics = options.metrics || createCoordinatorMetrics();
    // Initialize S3 stores if configured (before StoreManager, since onStoreCreated references them)
    if (options.s3Config) {
      const s3Client = createS3Client(options.s3Config);
      // Pass storage path resolver from storeHooks to S3 stores
      const resolveStoragePath = options.storeHooks?.resolveStoragePath;
      this.s3BatchStore = new S3BatchStore(s3Client, options.s3Config, resolveStoragePath);
      this.s3SnapshotStore = new S3SnapshotStore(s3Client, options.s3Config, options.snapshotConfig, resolveStoragePath);
      serviceLog('S3 batch storage enabled: bucket=%s', options.s3Config.bucket);
    }

    // Disk eviction: auto-enabled when S3 is configured, can be forced on/off via env
    const diskEvictionEnabled = options.s3Config
      ? process.env.DISK_EVICTION_ENABLED !== 'false'
      : process.env.DISK_EVICTION_ENABLED === 'true';
    const diskEvictionIdleMs = diskEvictionEnabled
      ? parseInt(process.env.DISK_EVICTION_IDLE_MS || '3600000', 10)
      : 0;

    this._storeManager = new StoreManager({
      dataDir: this.config.dataDir,
      maxOpenStores: 100,
      idleTimeoutMs: 5 * 60 * 1000,
      cleanupIntervalMs: 30 * 1000,
      syncConfig: {
        retentionHorizonMs: this.config.sync.retentionHorizonMs,
        batchSize: this.config.sync.batchSize,
      },
      hooks: options.storeHooks,
      onStoreCreated: this.s3SnapshotStore
        ? (entry) => this.restoreFromS3(entry)
        : undefined,
      diskEvictionIdleMs,
      onEvictStore: this.s3SnapshotStore && diskEvictionIdleMs > 0
        ? (databaseId) => this.canEvictFromDisk(databaseId)
        : undefined,
    });

    if (diskEvictionIdleMs > 0) {
      serviceLog('Disk eviction enabled: idle threshold %dms', diskEvictionIdleMs);
    }

    // Sync housekeeping (tombstone / quarantine expiry, basis eviction). The
    // library ships no timer; this is the coordinator's cadence for it.
    this.maintenanceLoop = new CoordinatorMaintenanceLoop(this._storeManager);
  }

  /**
   * Get the underlying StoreManager for app-layer extensions.
   * Apps can use this to register listeners, cascade delete services, etc.
   *
   * With S3 configured, change data only through {@link applyChanges}. A change applied
   * directly to a store is not uploaded, and is lost when its folder is evicted from disk.
   */
  get storeManager(): StoreManager {
    return this._storeManager;
  }

  /**
   * Initialize the service.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    serviceLog('Initializing CoordinatorService (multi-tenant) with dataDir: %s', this.config.dataDir);
    this._storeManager.start();

    // Start snapshot store if configured
    if (this.s3SnapshotStore) {
      this.s3SnapshotStore.start();
      serviceLog('S3 snapshot store started');
    }

    this.maintenanceLoop.start();

    this.initialized = true;

    serviceLog('CoordinatorService initialized, ready for multi-tenant connections');
  }

  /**
   * Shutdown the service.
   */
  async shutdown(): Promise<void> {
    if (!this.initialized) return;

    serviceLog('Shutting down CoordinatorService');

    // Stop snapshot store
    if (this.s3SnapshotStore) {
      this.s3SnapshotStore.stop();
    }

    // Disarm housekeeping and let any in-flight pass finish before the stores
    // it is reading are closed below.
    await this.maintenanceLoop.stop();

    // Close all WebSocket connections
    for (const session of this.sessions.values()) {
      session.socket.close(1001, 'Server shutting down');
    }
    this.sessions.clear();
    this.databaseToConnections.clear();

    // Shutdown store manager
    await this._storeManager.shutdown();
    this.initialized = false;
  }

  /**
   * Build a StoreContext from auth information.
   */
  private buildStoreContext(authContext?: AuthContext, identity?: ClientIdentity): StoreContext {
    return {
      token: authContext?.token,
      userId: identity?.userId,
      metadata: identity?.metadata,
    };
  }

  /**
   * Get a store entry for a database, acquiring if needed.
   */
  private async getStore(databaseId: string, context?: StoreContext): Promise<StoreEntry> {
    return this._storeManager.acquire(databaseId, context);
  }

  /**
   * Release a store reference.
   */
  private releaseStore(databaseId: string): void {
    this._storeManager.release(databaseId);
  }

  // ============================================================================
  // Authentication & Authorization
  // ============================================================================

  /**
   * Authenticate a request/connection.
   */
  async authenticate(context: AuthContext): Promise<ClientIdentity> {
    authLog('Authenticating request, siteId: %s', context.siteIdRaw?.slice(0, 16));
    this.metrics.registry.incCounter(this.metrics.authAttemptsTotal);

    try {
      // Token-whitelist mode
      if (this.config.auth.mode === 'token-whitelist') {
        if (!context.token) {
          throw new Error('Authentication required');
        }
        if (!this.config.auth.tokens?.includes(context.token)) {
          throw new Error('Invalid token');
        }
      }

      // Custom hook
      if (this.hooks.onAuthenticate) {
        return await this.hooks.onAuthenticate(context);
      }

      // Default: allow all, use provided siteId
      if (!context.siteId && context.siteIdRaw) {
        context.siteId = siteIdFromBase64(context.siteIdRaw);
      }
      if (!context.siteId) {
        throw new Error('Site ID required');
      }

      return { siteId: context.siteId };
    } catch (err) {
      this.metrics.registry.incCounter(this.metrics.authFailuresTotal);
      throw err;
    }
  }

  /**
   * Authorize an operation for a client.
   */
  async authorize(client: ClientIdentity, operation: SyncOperation): Promise<boolean> {
    if (this.hooks.onAuthorize) {
      const allowed = await this.hooks.onAuthorize(client, operation);
      if (!allowed) {
        authLog('Authorization denied for %s: %O',
          siteIdToBase64(client.siteId), operation);
      }
      return allowed;
    }
    return true; // Default: allow all
  }

  // ============================================================================
  // Sync Operations
  // ============================================================================

  /**
   * Get the coordinator's site ID for a specific database.
   */
  async getSiteId(databaseId: string, client?: ClientIdentity): Promise<SiteId> {
    const context = client ? this.buildStoreContext(undefined, client) : undefined;
    const entry = await this.getStore(databaseId, context);
    try {
      return entry.syncManager.getSiteId();
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Get current HLC for a specific database.
   */
  async getCurrentHLC(databaseId: string, client?: ClientIdentity): Promise<HLC> {
    const context = client ? this.buildStoreContext(undefined, client) : undefined;
    const entry = await this.getStore(databaseId, context);
    try {
      return entry.syncManager.getCurrentHLC();
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Get changes since a given HLC for a client, or refuse when the watermark
   * is below the store's delta floor. A request with no `sinceHLC` is a
   * from-nothing load and is never refused.
   */
  async getChangesSince(
    databaseId: string,
    client: ClientIdentity,
    sinceHLC?: HLC
  ): Promise<GetChangesOutcome> {
    serviceLog('getChangesSince db=%s client=%s, sinceHLC: %O',
      databaseId, siteIdToBase64(client.siteId), sinceHLC);

    const endTimer = this.metrics.registry.startTimer(this.metrics.getChangesDuration);

    // Authorize
    const allowed = await this.authorize(client, { type: 'get_changes', sinceHLC });
    if (!allowed) {
      throw new Error('Not authorized');
    }

    const context = this.buildStoreContext(undefined, client);
    const entry = await this.getStore(databaseId, context);
    try {
      if (sinceHLC && !(await entry.syncManager.canDeltaSync(sinceHLC))) {
        // The floor is defined whenever canDeltaSync is false.
        const deltaFloor = (await entry.syncManager.getDeltaFloor())!;
        this.metrics.registry.incCounter(this.metrics.deltaRefusedTotal);
        serviceLog('getChangesSince db=%s client=%s refused: watermark below delta floor %O',
          databaseId, siteIdToBase64(client.siteId), deltaFloor);
        endTimer();
        return { kind: 'snapshot-required', deltaFloor };
      }
      const changeSets = await entry.syncManager.getChangesSince(client.siteId, sinceHLC);
      endTimer();
      return { kind: 'changes', changeSets };
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Apply changes from a client.
   */
  async applyChanges(
    databaseId: string,
    client: ClientIdentity,
    changes: ChangeSet[]
  ): Promise<ApplyResult> {
    serviceLog('applyChanges db=%s from %s, count: %d',
      databaseId, siteIdToBase64(client.siteId), changes.length);

    const endTimer = this.metrics.registry.startTimer(this.metrics.applyChangesDuration);
    this.metrics.registry.incCounter(this.metrics.changesReceivedTotal, {}, changes.length);
    this.metrics.registry.observeHistogram(this.metrics.changeBatchSize, changes.length);

    // Authorize
    const allowed = await this.authorize(client, {
      type: 'apply_changes',
      changeCount: changes.length
    });
    if (!allowed) {
      throw new Error('Not authorized');
    }

    // Validate changes
    let approvedChanges = changes;
    let hookRejections: { reason: string; code?: string; table?: string; column?: string }[] | undefined;
    if (this.hooks.onBeforeApplyChanges) {
      const result = await this.hooks.onBeforeApplyChanges(client, changes);
      approvedChanges = result.approved;
      if (result.rejected.length > 0) {
        serviceLog('Rejected %d changes from %s',
          result.rejected.length,
          siteIdToBase64(client.siteId));
        this.metrics.registry.incCounter(this.metrics.changesRejectedTotal, {}, result.rejected.length);
        hookRejections = result.rejected.map(r => ({
          reason: r.reason,
          code: r.code,
        }));
      }
    }

    // Log changes before applying for debugging
    for (const cs of approvedChanges) {
      serviceLog('ChangeSet has %d changes, %d schemaMigrations',
        cs.changes.length, cs.schemaMigrations?.length ?? 0);
      for (const c of cs.changes) {
        if (c.type === 'column') {
          serviceLog('  Column: %s.%s.%s = %O', c.schema, c.table, c.column, c.value);
        } else if (c.type === 'delete') {
          serviceLog('  Delete: %s.%s pk=%O', c.schema, c.table, c.pk);
        }
      }
    }

    const context = this.buildStoreContext(undefined, client);
    const entry = await this.getStore(databaseId, context);
    try {
      // Apply
      const result = await this.applyToCopy(entry, approvedChanges);
      // Recorded before the hook, which can throw: the changes are in the store from here on.
      const batchUploaded = this.s3BatchStore && result.applied > 0
        ? this.coverage.batchApplied(databaseId)
        : undefined;
      serviceLog('Apply result: applied=%d, skipped=%d, conflicts=%d',
        result.applied, result.skipped, result.conflicts);
      endTimer();

      this.metrics.registry.incCounter(this.metrics.changesAppliedTotal, {}, result.applied);

      // Post-apply hook
      if (this.hooks.onAfterApplyChanges) {
        this.hooks.onAfterApplyChanges(client, approvedChanges, result);
      }

      // Store batch to S3 for durability (non-blocking, serialized for JSON-safe storage)
      if (this.s3BatchStore && batchUploaded) {
        this.s3BatchStore.storeBatch(
          databaseId,
          siteIdToBase64(client.siteId),
          approvedChanges.map(cs => serializeChangeSet(cs)),
          { applied: result.applied, skipped: result.skipped, conflicts: result.conflicts }
        ).then(batchUploaded, err => {
          serviceLog('S3 batch storage failed for %s, the next snapshot has to cover it: %s', databaseId, err.message);
        });
      }

      // Record changes for snapshot scheduling
      if (this.s3SnapshotStore && result.applied > 0) {
        this.s3SnapshotStore.recordChanges(databaseId, result.applied);

        // Check if snapshot is needed (non-blocking)
        if (this.s3SnapshotStore.needsSnapshot(databaseId)) {
          this.takeSnapshot(databaseId, context).catch(err => {
            serviceLog('Snapshot creation failed (non-fatal): %s', err.message);
          });
        }
      }

      // Broadcast to other connected clients on the same database
      if (result.applied > 0) {
        serviceLog('Broadcasting %d changes to other clients on db=%s', approvedChanges.length, databaseId);
        this.broadcastChanges(databaseId, client.siteId, approvedChanges);
      } else {
        serviceLog('No changes applied, not broadcasting');
      }

      if (hookRejections) {
        return { ...result, rejected: hookRejections };
      }
      return result;
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Apply changes to a local copy. A schema change waits for a running merge of the
   * bucket's changes, which has aligned the two schemas and relies on that.
   */
  private async applyToCopy({ databaseId, syncManager }: StoreEntry, changes: ChangeSet[]): Promise<ApplyResult> {
    if (changes.some(cs => cs.schemaMigrations?.length > 0)) {
      let merge: Promise<void> | undefined;
      while ((merge = this.runningMerges.get(databaseId))) await merge;
    }
    // No await may come between the check above and this call.
    return syncManager.applyChanges(changes);
  }

  /**
   * Stream a full snapshot.
   */
  async *getSnapshotStream(
    databaseId: string,
    client: ClientIdentity,
    chunkSize?: number
  ): AsyncIterable<SnapshotChunk> {
    serviceLog('getSnapshotStream db=%s for %s',
      databaseId, siteIdToBase64(client.siteId));

    this.metrics.registry.incCounter(this.metrics.snapshotRequestsTotal);

    // Authorize
    const allowed = await this.authorize(client, { type: 'get_snapshot' });
    if (!allowed) {
      throw new Error('Not authorized');
    }

    const context = this.buildStoreContext(undefined, client);
    const entry = await this.getStore(databaseId, context);
    try {
      for await (const chunk of entry.syncManager.getSnapshotStream(chunkSize)) {
        this.metrics.registry.incCounter(this.metrics.snapshotChunksTotal);
        yield chunk;
      }
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Resume a snapshot stream from a checkpoint.
   */
  async *resumeSnapshotStream(
    databaseId: string,
    client: ClientIdentity,
    checkpoint: SnapshotCheckpoint,
  ): AsyncIterable<SnapshotChunk> {
    serviceLog('resumeSnapshotStream db=%s for %s',
      databaseId, siteIdToBase64(client.siteId));

    this.metrics.registry.incCounter(this.metrics.snapshotRequestsTotal);

    const allowed = await this.authorize(client, { type: 'resume_snapshot' });
    if (!allowed) {
      throw new Error('Not authorized');
    }

    const context = this.buildStoreContext(undefined, client);
    const entry = await this.getStore(databaseId, context);
    try {
      for await (const chunk of entry.syncManager.resumeSnapshotStream(checkpoint)) {
        this.metrics.registry.incCounter(this.metrics.snapshotChunksTotal);
        yield chunk;
      }
    } finally {
      this.releaseStore(databaseId);
    }
  }

  // ============================================================================
  // WebSocket Session Management
  // ============================================================================

  /**
   * Register a new WebSocket client session.
   * @param databaseId The database to connect to
   * @param socket The WebSocket connection
   * @param identity The authenticated client identity
   * @param authContext Optional auth context with raw token for store hooks
   */
  async registerSession(
    databaseId: string,
    socket: WebSocket,
    identity: ClientIdentity,
    authContext?: AuthContext
  ): Promise<ClientSession> {
    const connectionId = randomUUID();
    const storeContext = this.buildStoreContext(authContext, identity);

    // Validate database ID
    if (!this._storeManager.validateDatabaseId(databaseId, storeContext)) {
      throw new Error(`Invalid database ID: ${databaseId}`);
    }

    // Call connect hook
    if (this.hooks.onClientConnect) {
      const allowed = await this.hooks.onClientConnect(identity, socket, databaseId);
      if (!allowed) {
        throw new Error('Connection rejected');
      }
    }

    // Acquire store to ensure it's open while session is active
    await this.getStore(databaseId, storeContext);

    const session: ClientSession = {
      connectionId,
      databaseId,
      siteId: identity.siteId,
      identity,
      lastSyncHLC: undefined,
      connectedAt: Date.now(),
      socket,
    };

    this.sessions.set(connectionId, session);

    // Track by databaseId for broadcasting
    let connections = this.databaseToConnections.get(databaseId);
    if (!connections) {
      connections = new Set();
      this.databaseToConnections.set(databaseId, connections);
    }
    connections.add(connectionId);

    // Update metrics
    this.metrics.registry.incCounter(this.metrics.wsConnectionsTotal);
    this.metrics.registry.incGauge(this.metrics.wsConnectionsActive);

    serviceLog('Session registered: %s (db: %s)',
      connectionId.slice(0, 8), databaseId);

    return session;
  }

  /**
   * Unregister a WebSocket client session.
   */
  unregisterSession(connectionId: string): void {
    const session = this.sessions.get(connectionId);
    if (!session) return;

    const { databaseId } = session;

    // Call disconnect hook
    if (this.hooks.onClientDisconnect) {
      this.hooks.onClientDisconnect(session.identity);
    }

    this.sessions.delete(connectionId);

    // Remove from databaseId tracking
    const connections = this.databaseToConnections.get(databaseId);
    if (connections) {
      connections.delete(connectionId);
      if (connections.size === 0) {
        this.databaseToConnections.delete(databaseId);
      }
    }

    // Release the store reference
    this.releaseStore(databaseId);

    // Update metrics
    this.metrics.registry.decGauge(this.metrics.wsConnectionsActive);

    serviceLog('Session unregistered: %s (db: %s)', connectionId.slice(0, 8), databaseId);
  }

  /**
   * Get a session by connection ID.
   */
  getSession(connectionId: string): ClientSession | undefined {
    return this.sessions.get(connectionId);
  }

  /**
   * Update the last sync HLC for a session.
   */
  updateSessionSyncState(connectionId: string, hlc: HLC): void {
    const session = this.sessions.get(connectionId);
    if (session) {
      session.lastSyncHLC = hlc;
    }
  }

  /**
   * Broadcast changes to all connected clients on the same database except the sender.
   */
  // NOTE: fire-and-forget — a failed/dropped broadcast is only logged, never
  // acked or retried. Correctness does not depend on it: the client applies
  // push_changes without advancing its received watermark, so any missed
  // broadcast is redelivered on its next get_changes catch-up. Revisit only if
  // push-recovery latency (how fast a missed change reaches a peer) becomes a
  // problem — then consider ack/retry/backpressure here.
  private broadcastChanges(databaseId: string, senderSiteId: SiteId, changes: ChangeSet[]): void {
    // Serialize changesets for JSON transport
    const serializedChangeSets = changes.map(cs => serializeChangeSet(cs));
    const message = JSON.stringify({
      type: 'push_changes',
      changeSets: serializedChangeSets,
    });

    // Only broadcast to clients on the same database
    const connections = this.databaseToConnections.get(databaseId);
    if (!connections) return;

    let broadcastCount = 0;
    for (const connectionId of connections) {
      const session = this.sessions.get(connectionId);
      if (!session) continue;

      // Don't send to the originator
      if (siteIdEquals(session.siteId, senderSiteId)) {
        continue;
      }

      if (session.socket.readyState === 1) { // WebSocket.OPEN
        try {
          session.socket.send(message);
          broadcastCount++;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Unknown send error';
          serviceLog('Broadcast send failed for %s: %s', connectionId.slice(0, 8), errMsg);
          this.metrics.registry.incCounter(this.metrics.broadcastErrorsTotal);
        }
      }
    }

    if (broadcastCount > 0) {
      this.metrics.registry.incCounter(
        this.metrics.changesBroadcastTotal,
        {},
        changes.length * broadcastCount
      );
    }
  }

  /**
   * Check if a database ID is valid.
   */
  isValidDatabaseId(databaseId: string): boolean {
    return this._storeManager.validateDatabaseId(databaseId);
  }

  /**
   * Get server status and stats.
   */
  getStatus(): {
    openStores: number;
    connectedClients: number;
    uptime: number;
  } {
    return {
      openStores: this._storeManager.openCount,
      connectedClients: this.sessions.size,
      uptime: process.uptime(),
    };
  }

  /**
   * Get the metrics registry for this service.
   */
  getMetrics(): CoordinatorMetrics {
    return this.metrics;
  }

  // ============================================================================
  // S3 Restore
  // ============================================================================

  /**
   * Restore a database from S3 snapshot + batches.
   * Called by StoreManager's onStoreCreated when there is no complete local copy.
   */
  private async restoreFromS3({ databaseId, syncManager }: StoreEntry): Promise<void> {
    await this.loadFromBucket(databaseId, syncManager);
    this.coverage.restored(databaseId);
    serviceLog('S3 restore complete for %s', databaseId);
  }

  /** Fill an empty replica with everything the bucket holds of a database. */
  private async loadFromBucket(databaseId: string, target: SyncManager): Promise<void> {
    serviceLog('Loading %s from S3', databaseId);

    const snapshot = await this.s3SnapshotStore!.downloadLatestSnapshot(databaseId);
    if (snapshot) {
      await this.loadSnapshot(databaseId, target, snapshot);
    } else {
      serviceLog('No S3 snapshot found for %s, replaying all of its batches', databaseId);
    }

    // A database younger than its first snapshot exists only as batches.
    await this.replayBatches(databaseId, target, snapshot?.metadata.timestamp ?? '');
  }

  private async loadSnapshot(databaseId: string, target: SyncManager, snapshot: DownloadedSnapshot): Promise<void> {
    const { chunks, key, metadata } = snapshot;
    async function* chunkIterable() {
      yield* chunks;
    }

    try {
      await target.applySnapshotStream(chunkIterable());
    } catch (err) {
      serviceLog('Cannot load snapshot object %s; %s cannot be restored while it is the newest: %O',
        key, databaseId, err);
      throw err;
    }
    serviceLog('Loaded snapshot for %s: %s (%d chunks)', databaseId, metadata.snapshotId, chunks.length);
  }

  /**
   * Apply the batches uploaded after `sinceTimestamp`, or all of them if it is empty.
   *
   * NOTE: both timestamps come from this server's clock. If it is set back after a snapshot, batches
   * uploaded before it has caught up are skipped here. If that happens in practice, never let the
   * timestamp of a batch or snapshot fall below the last one used for the database.
   */
  private async replayBatches(databaseId: string, target: SyncManager, sinceTimestamp: string): Promise<void> {
    if (!this.s3BatchStore) return;

    const batchKeys = await this.s3BatchStore.listBatchesSince(databaseId, sinceTimestamp);
    for (const key of batchKeys) {
      try {
        const batch = await this.s3BatchStore.downloadBatch(key);
        const changes = (batch.changes as SerializedChangeSet[]).map(c => deserializeChangeSet(c));
        await target.applyChanges(changes);
      } catch (err) {
        serviceLog('Cannot replay batch object %s for %s: %O', key, databaseId, err);
        throw err;
      }
    }

    if (batchKeys.length > 0) {
      serviceLog('Replayed %d batches for %s', batchKeys.length, databaseId);
    }
  }

  // ============================================================================
  // Snapshot Operations
  // ============================================================================

  /**
   * Upload a snapshot of a database. Every snapshot is made here, so that `coverage` stays right.
   */
  private async takeSnapshot(databaseId: string, context?: StoreContext): Promise<SnapshotMetadata> {
    const entry = await this.getStore(databaseId, context);
    let held = true;
    const release = () => {
      if (held) this.releaseStore(databaseId);
      held = false;
    };
    let snapshotUploaded: () => void = () => {};
    try {
      const metadata = await this.s3SnapshotStore!.createSnapshot(databaseId, entry.syncManager, {
        beforeRead: async () => {
          await this.completeFromBucket(entry);
          snapshotUploaded = this.coverage.snapshotStarted(databaseId);
        },
        afterRead: release,
      });
      snapshotUploaded();
      return metadata;
    } finally {
      release();
    }
  }

  /**
   * Make sure that a snapshot of this copy may become the newest one. A folder left by an earlier
   * process can be older than the bucket, or be what a failed restore of version 6.4.0 left behind.
   * Such a copy looks like a complete one, so whatever the bucket holds is added to it.
   */
  private async completeFromBucket({ databaseId, syncManager }: StoreEntry): Promise<void> {
    if (this.coverage.isComplete(databaseId)) return;
    if ((await syncManager.listSnapshotCheckpoints()).length > 0) {
      throw new Error(`The local copy of ${databaseId} holds a snapshot transfer that did not finish. `
        + 'It is neither uploaded nor deleted.');
    }

    // NOTE: holds the whole database in memory once more, like the snapshot that follows
    // (debt-sync-s3-snapshot-in-memory). Happens once per folder and process.
    const { syncManager: bucketState } = await createSyncModule(new InMemoryKVStore(), { batchSize: Infinity });
    await this.loadFromBucket(databaseId, bucketState);

    const merge = addMissingChanges(syncManager, bucketState);
    this.runningMerges.set(databaseId, merge.catch(() => {})); // the error is thrown below
    try {
      await merge;
    } finally {
      this.runningMerges.delete(databaseId);
    }
    this.coverage.completed(databaseId);
    serviceLog('Local copy of %s completed from S3', databaseId);
  }

  /**
   * Whether the closed store of a database can be deleted from disk. If the bucket does not
   * cover it, this uploads a snapshot and answers no: the store was opened for that, so it
   * is asked about again when it has been closed and idle for long enough.
   *
   * NOTE: a request that S3 accepts and never answers stops all evictions, because the S3
   * client has no request timeout. If disks fill for that reason, set one in `createS3Client`.
   */
  private async canEvictFromDisk(databaseId: string): Promise<boolean> {
    if (this.coverage.isCovered(databaseId)) return true;
    if (this.s3SnapshotStore!.getState(databaseId)?.snapshotInProgress) {
      serviceLog('Disk eviction of %s waits for a running snapshot', databaseId);
      return false;
    }

    try {
      if (!await this.isEmptyLeftover(databaseId)) {
        await this.takeSnapshot(databaseId);
      }
    } catch (err) {
      serviceLog('Disk eviction of %s postponed, S3 may lack changes of it (%d databases have batches to upload): %O',
        databaseId, this.coverage.unconfirmedCount, err);
    }
    return false;
  }

  /** Recognize an empty folder left by an earlier process, which needs no snapshot to be deleted. */
  private async isEmptyLeftover(databaseId: string): Promise<boolean> {
    if (this.coverage.isComplete(databaseId)) return false;

    const entry = await this.getStore(databaseId);
    try {
      if (!await isEmptyCopy(entry.syncManager)) return false;
      this.coverage.foundEmpty(databaseId);
      return true;
    } finally {
      this.releaseStore(databaseId);
    }
  }

  /**
   * Manually trigger a snapshot for a database.
   */
  async createSnapshot(databaseId: string, client?: ClientIdentity): Promise<{ snapshotId: string } | null> {
    if (!this.s3SnapshotStore) {
      serviceLog('Snapshot store not configured');
      return null;
    }

    const context = client ? this.buildStoreContext(undefined, client) : undefined;
    const { snapshotId } = await this.takeSnapshot(databaseId, context);
    return { snapshotId };
  }

  /**
   * Get databases that need snapshots according to schedule.
   */
  getDatabasesNeedingSnapshot(): string[] {
    if (!this.s3SnapshotStore) return [];
    return this.s3SnapshotStore.getDatabasesNeedingSnapshot();
  }
}

