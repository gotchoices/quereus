/**
 * StoreManager - Multi-tenant LevelDB store management
 *
 * Manages lazy loading and cleanup of per-database LevelDB stores.
 * Each database gets its own isolated store, opened on-demand and
 * closed after idle timeout.
 *
 * This is a generic implementation. Applications provide custom database ID
 * parsing and path resolution via hooks in StoreManagerConfig.
 */

import { join } from 'node:path';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { StoreEventEmitter } from '@quereus/store';
import { LevelDBStore } from '@quereus/plugin-leveldb';
import {
  createSyncModule,
  type SyncManager,
} from '@quereus/sync';
import { serviceLog } from '../common/logger.js';

/**
 * Empty file in the folder of a store whose restore has not finished. LevelDB
 * ignores files it does not know.
 */
const RESTORE_PENDING = 'RESTORE_PENDING';

/** LevelDB's pointer to its live manifest. A folder without it holds no usable store. */
const LEVELDB_CURRENT = 'CURRENT';

/**
 * The store could not be opened or restored, for a reason that may pass (cloud
 * storage unreachable, folder locked, server stopping). The message and `cause`
 * carry internal details: log them, and send `CLIENT_CODE` and `CLIENT_MESSAGE` to a client.
 */
export class StoreUnavailableError extends Error {
  static readonly CLIENT_CODE = 'STORE_UNAVAILABLE';
  static readonly CLIENT_MESSAGE = 'The database is temporarily unavailable. Please try again later.';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoreUnavailableError';
  }
}

export interface StoreEntry {
  databaseId: string;
  store: LevelDBStore;
  syncManager: SyncManager;
  storeEvents: StoreEventEmitter;
  refCount: number;
  lastAccess: number;
  /** True if no complete local copy existed before this store was opened. */
  isNew?: boolean;
}

/**
 * Context passed to store hooks for auth-aware decisions.
 */
export interface StoreContext {
  /** The raw auth token (e.g., JWT) */
  token?: string;
  /** User ID from authentication */
  userId?: string;
  /** Additional metadata from authentication */
  metadata?: Record<string, unknown>;
}

/**
 * Hooks for customizing store manager behavior.
 * Apps can provide these to implement custom database ID handling.
 */
export interface StoreManagerHooks {
  /**
   * Resolve a database ID to a storage path relative to dataDir.
   * Closing, disk eviction and S3 keys resolve it without a context, so the path must not depend on one.
   * @param databaseId The database identifier (any string)
   * @param context Optional auth context for auth-aware path resolution
   * @returns The storage path relative to dataDir
   * @default Returns sanitized databaseId (replaces unsafe chars)
   */
  resolveStoragePath?: (databaseId: string, context?: StoreContext) => string;

  /**
   * Validate a database ID. Disk eviction and the HTTP routes ask without a context;
   * a database refused then keeps its local folder if a snapshot is needed to delete it.
   * @param databaseId The database identifier to validate
   * @param context Optional auth context for auth-aware validation
   * @returns True if valid, false otherwise
   * @default Returns true for non-empty strings
   */
  isValidDatabaseId?: (databaseId: string, context?: StoreContext) => boolean;
}

export interface StoreManagerConfig {
  /** Base directory for all database stores */
  dataDir: string;
  /** Maximum number of stores to keep open (LRU eviction) */
  maxOpenStores: number;
  /** Idle timeout in ms before closing a store with refCount=0 */
  idleTimeoutMs: number;
  /** Interval for cleanup checks */
  cleanupIntervalMs: number;
  /** Sync config passed to createSyncModule */
  syncConfig?: {
    retentionHorizonMs?: number;
    batchSize?: number;
  };
  /** Hooks for customizing behavior */
  hooks?: StoreManagerHooks;
  /**
   * Fills a store that has no complete local copy. Used for S3 restore. The store
   * is empty when this is called. If it throws, or the process stops before it
   * returns, the next open empties the store and calls it again.
   */
  onStoreCreated?: (entry: StoreEntry) => Promise<void>;
  /** Idle time (ms) before a closed store's local directory is eligible for disk eviction. 0 = disabled. */
  diskEvictionIdleMs?: number;
  /**
   * Called to confirm a closed store can be safely evicted from disk. Return true to proceed with
   * deletion. The callback may open the store; its folder is then kept, whatever it returns.
   */
  onEvictStore?: (databaseId: string) => Promise<boolean>;
}

/** A closed store whose folder is still on disk. */
interface ClosedStore {
  storagePath: string;
  closedAt: number;
}

/**
 * Sanitize a string for use as a filesystem path component.
 * Replaces unsafe characters with underscores.
 */
function sanitizePathComponent(value: string): string {
  // Allow alphanumeric, dash, underscore; replace others with underscore
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Default storage path resolver - simple sanitized passthrough.
 *
 * Applications can provide a custom resolveStoragePath hook for
 * org-based folder structures or other custom layouts.
 */
function defaultResolveStoragePath(databaseId: string, _context?: StoreContext): string {
  return sanitizePathComponent(databaseId);
}

/**
 * Default database ID validator - accepts any non-empty string with safe characters.
 *
 * Applications can provide a custom isValidDatabaseId hook for
 * stricter validation (e.g., org:type_id format).
 */
function defaultIsValidDatabaseId(databaseId: string, _context?: StoreContext): boolean {
  if (typeof databaseId !== 'string' || databaseId.length === 0) {
    return false;
  }
  // Accept alphanumeric with common separators
  return /^[a-zA-Z0-9_:.-]+$/.test(databaseId);
}

/**
 * Unlike `existsSync`, reports a failed check as an error. "Missing" makes the
 * caller empty the store, so it must not be the answer when the disk did not reply.
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

const DEFAULT_CONFIG: StoreManagerConfig = {
  dataDir: './data',
  maxOpenStores: 100,
  idleTimeoutMs: 5 * 60 * 1000, // 5 minutes
  cleanupIntervalMs: 30 * 1000, // 30 seconds
};

/**
 * Manages multiple LevelDB stores for multi-tenant sync.
 */
export class StoreManager {
  private readonly config: StoreManagerConfig;
  private readonly resolveStoragePath: (databaseId: string, context?: StoreContext) => string;
  private readonly isValidDatabaseId: (databaseId: string, context?: StoreContext) => boolean;
  private readonly stores = new Map<string, StoreEntry>();
  private readonly pendingOpens = new Map<string, Promise<StoreEntry>>();
  /** In-flight closes and folder deletions keyed by databaseId. An acquire awaits this before opening a fresh handle. */
  private readonly pendingCloses = new Map<string, Promise<void>>();
  private readonly onStoreCreated?: (entry: StoreEntry) => Promise<void>;
  /** Closed stores eligible for disk eviction. Opening one removes its entry, so an entry never describes an open store. */
  private readonly closedStores = new Map<string, ClosedStore>();
  private readonly diskEvictionIdleMs: number;
  private readonly onEvictStore?: (databaseId: string) => Promise<boolean>;
  /** The disk eviction pass under way. It can outlast the cleanup interval, and must not run twice. */
  private evictionPass: Promise<void> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private _shuttingDown = false;

  constructor(config: Partial<StoreManagerConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.resolveStoragePath = config.hooks?.resolveStoragePath ?? defaultResolveStoragePath;
    this.isValidDatabaseId = config.hooks?.isValidDatabaseId ?? defaultIsValidDatabaseId;
    this.onStoreCreated = config.onStoreCreated;
    this.diskEvictionIdleMs = config.diskEvictionIdleMs ?? 0;
    this.onEvictStore = config.onEvictStore;
  }

  /**
   * Start the store manager (begins cleanup interval).
   */
  start(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this.cleanup(), this.config.cleanupIntervalMs);
    serviceLog('StoreManager started with dataDir: %s', this.config.dataDir);
  }

  /**
   * Get or open a store for a database. Increments refCount.
   * Uses pendingOpens to prevent concurrent open+restore for the same databaseId,
   * and awaits pendingCloses so an in-flight close or deletion of the same key fully finishes
   * before we vend or re-open a handle (see closeStore for the serialization invariant).
   * @param databaseId The database identifier
   * @param context Optional auth context for auth-aware path resolution
   */
  async acquire(databaseId: string, context?: StoreContext): Promise<StoreEntry> {
    // Reject once shutdown has begun — the store map is being torn down and a
    // handle vended here would never be closed by shutdown(). A shutdown that begins
    // during an open is handled in makeRoomAndOpen.
    if (this._shuttingDown) {
      throw new StoreUnavailableError(`Cannot acquire store ${databaseId}: StoreManager is shutting down`);
    }

    // Serialize against an in-flight close of the SAME key: closeStore synchronously
    // removes the entry from this.stores and registers its close promise here before
    // awaiting close(). Waiting for it guarantees we never observe (and refCount++) a
    // handle mid-teardown; after it resolves we fall through and open a fresh handle.
    // The deletion of its folder is registered the same way.
    let closing: Promise<void> | undefined;
    while ((closing = this.pendingCloses.get(databaseId))) {
      await closing;
    }

    // Remove from eviction candidates — store is being (re-)opened. After the wait: a close adds it.
    this.closedStores.delete(databaseId);

    // Check if already open
    let entry = this.stores.get(databaseId);
    if (entry) {
      entry.refCount++;
      entry.lastAccess = Date.now();
      serviceLog('Store acquired (cached): %s, refCount=%d', databaseId, entry.refCount);
      return entry;
    }

    // Check if open+restore is already in progress for this databaseId
    const pending = this.pendingOpens.get(databaseId);
    if (pending) {
      entry = await pending;
      entry.refCount++;
      entry.lastAccess = Date.now();
      serviceLog('Store acquired (waited for pending open): %s, refCount=%d', databaseId, entry.refCount);
      return entry;
    }

    // Open new store with dedup via pendingOpens. No await may come between the check above and this.
    const openPromise = this.makeRoomAndOpen(databaseId, context);
    this.pendingOpens.set(databaseId, openPromise);
    try {
      entry = await openPromise;
      serviceLog('Store acquired (opened): %s', databaseId);
      return entry;
    } finally {
      this.pendingOpens.delete(databaseId);
    }
  }

  /**
   * Release a store reference. Decrements refCount.
   */
  release(databaseId: string): void {
    this.decRef(databaseId, true);
  }

  /**
   * Release a pin taken by {@link acquireIfOpen}, without refreshing
   * `lastAccess` — see the NOTE there for why background sweeps must not count
   * as access.
   */
  releasePin(databaseId: string): void {
    this.decRef(databaseId, false);
  }

  private decRef(databaseId: string, touch: boolean): void {
    const entry = this.stores.get(databaseId);
    if (!entry) return;

    entry.refCount = Math.max(0, entry.refCount - 1);
    if (touch) entry.lastAccess = Date.now();
    serviceLog('Store released: %s, refCount=%d', databaseId, entry.refCount);
  }

  /**
   * Check if a store is currently open.
   */
  isOpen(databaseId: string): boolean {
    return this.stores.has(databaseId);
  }

  /**
   * Get an open store without acquiring (for read-only checks).
   */
  get(databaseId: string): StoreEntry | undefined {
    return this.stores.get(databaseId);
  }

  /**
   * Snapshot of the database IDs currently open. A plain array copy, so the
   * caller can await between entries without tripping over concurrent
   * open/close mutating the live map.
   */
  openDatabaseIds(): string[] {
    return Array.from(this.stores.keys());
  }

  /**
   * Pin an already-open store, or return undefined if it is not open. Unlike
   * {@link acquire} this never opens (or re-opens) a store — it is for
   * background work that should touch only what is already resident, e.g. the
   * periodic sync-maintenance sweep.
   *
   * Synchronous by design: the refCount bump lands in the same synchronous
   * section as the `stores.get`, which makes it atomic with respect to
   * `closeStore`'s equally-synchronous "guard then delete" section (see the
   * serialization invariant on {@link closeStore}). So the store cannot be
   * closed out from under a caller that got an entry back, and a caller that
   * lost the race gets undefined rather than a half-torn-down handle.
   *
   * NOTE: deliberately does NOT touch `lastAccess`. A maintenance sweep is not
   * user access; refreshing the timestamp on every pass would keep otherwise-idle
   * stores permanently above the idle-close threshold.
   */
  acquireIfOpen(databaseId: string): StoreEntry | undefined {
    if (this._shuttingDown) return undefined;

    const entry = this.stores.get(databaseId);
    if (!entry) return undefined;

    entry.refCount++;
    return entry;
  }

  /**
   * Get count of open stores.
   */
  get openCount(): number {
    return this.stores.size;
  }

  /**
   * Get count of closed stores pending disk eviction.
   */
  get evictionCandidateCount(): number {
    return this.closedStores.size;
  }

  /**
   * Check if a database ID is valid.
   * @param databaseId The database identifier
   * @param context Optional auth context for auth-aware validation
   */
  validateDatabaseId(databaseId: string, context?: StoreContext): boolean {
    return this.isValidDatabaseId(databaseId, context);
  }

  /**
   * Shutdown all stores.
   */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;

    this._shuttingDown = true;
    this.shutdownPromise = (async () => {
      if (this.cleanupTimer) {
        clearInterval(this.cleanupTimer);
        this.cleanupTimer = null;
      }

      const closePromises = Array.from(this.stores.entries()).map(async ([id, entry]) => {
        try {
          await entry.store.close();
          serviceLog('Store closed: %s', id);
        } catch (err) {
          serviceLog('Error closing store %s: %O', id, err);
        }
      });

      await Promise.all([...closePromises, ...this.pendingCloses.values()]);
      this.stores.clear();
      this.closedStores.clear();
      serviceLog('StoreManager shutdown complete');
    })();

    return this.shutdownPromise;
  }

  private async makeRoomAndOpen(databaseId: string, context?: StoreContext): Promise<StoreEntry> {
    if (this.stores.size >= this.config.maxOpenStores) {
      await this.evictLRU();
    }
    const entry = await this.openAndRestore(databaseId, context);

    // A shutdown closes only what is in `stores`, and an eviction pass can be opening a
    // store when it begins. No await may come between this check and the registration.
    if (this._shuttingDown) {
      await this.closeUnregistered(databaseId, entry.store);
      throw new StoreUnavailableError(`Store ${databaseId} was opened while the StoreManager was shutting down`);
    }
    this.stores.set(databaseId, entry);
    return entry;
  }

  /**
   * Open a store, restoring it first if there is no complete local copy.
   * @throws StoreUnavailableError if opening or restoring fails
   */
  private async openAndRestore(databaseId: string, context?: StoreContext): Promise<StoreEntry> {
    if (!this.isValidDatabaseId(databaseId, context)) {
      throw new Error(`Invalid database ID: ${databaseId}`);
    }
    const fullPath = join(this.config.dataDir, this.resolveStoragePath(databaseId, context));

    try {
      return await this.openStore(databaseId, fullPath);
    } catch (err) {
      serviceLog('Cannot open store %s at %s: %O', databaseId, fullPath, err);
      throw new StoreUnavailableError(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }

  private async openStore(databaseId: string, fullPath: string): Promise<StoreEntry> {
    const markerPath = join(fullPath, RESTORE_PENDING);
    const restorePending = await fileExists(markerPath);
    if (restorePending && !this.onStoreCreated) {
      throw new Error(`The restore of ${fullPath} did not finish, and no storage is configured to repeat it. `
        + 'Configure the storage again, or remove the folder to start with an empty database.');
    }

    const isNew = restorePending || !await fileExists(join(fullPath, LEVELDB_CURRENT));
    const restore = isNew ? this.onStoreCreated : undefined;

    await mkdir(fullPath, { recursive: true });
    if (restore) {
      // Before LevelDB creates its files, which would make the folder look complete.
      await writeFile(markerPath, '');
    }

    serviceLog('Opening store at: %s (isNew=%s, restorePending=%s)', fullPath, isNew, restorePending);

    const store = await LevelDBStore.open({
      path: fullPath,
      createIfMissing: true,
    });

    try {
      if (restore) {
        // Clear through the handle instead of deleting the folder: holding the handle
        // proves that no other process is using the store. This has to precede
        // createEntry, which writes the site identity.
        // NOTE: an unfinished copy too damaged for LevelDB to open stays refused until its
        // folder is removed by hand. If that happens in practice, use ClassicLevel.destroy.
        await store.clear();
      }
      const entry = await this.createEntry(databaseId, store, isNew);
      if (restore) {
        await restore(entry);
        await this.finishRestore(store, markerPath);
      }
      return entry;
    } catch (err) {
      await this.closeUnregistered(databaseId, store);
      throw err;
    }
  }

  private async createEntry(databaseId: string, store: LevelDBStore, isNew: boolean): Promise<StoreEntry> {
    const storeEvents = new StoreEventEmitter();
    // Relay-only: the coordinator has no local engine and produces no local DML,
    // so no transactionSource is wired — it only applies remote changes and serves
    // getChangesSince. (storeEvents is retained for the StoreEntry/adapter wiring.)
    const { syncManager } = await createSyncModule(store, this.config.syncConfig);

    return {
      databaseId,
      store,
      syncManager,
      storeEvents,
      refCount: 1,
      lastAccess: Date.now(),
      isNew,
    };
  }

  /**
   * Declare a restored store complete by removing its marker. If that fails, so does
   * the open: the next one would empty the store, with any change it had accepted by
   * then and not uploaded.
   */
  private async finishRestore(store: LevelDBStore, markerPath: string): Promise<void> {
    // LevelDB leaves its writes in the OS cache. A synced write flushes its current log,
    // so that a power loss does not drop restored data after the marker is gone. The key
    // does not exist.
    // NOTE: a log that LevelDB replaced just before is flushed only when its background
    // compaction ends. If a power loss in that moment ever matters, compact the store here.
    await store.delete(new TextEncoder().encode(RESTORE_PENDING), { sync: true });
    await rm(markerPath, { force: true });
  }

  /** Close a handle that is not in `stores`, so that a later open is not locked out. */
  private async closeUnregistered(databaseId: string, store: LevelDBStore): Promise<void> {
    try {
      await store.close();
    } catch (err) {
      serviceLog('Error closing store %s, which was never served: %O', databaseId, err);
    }
  }

  /**
   * Cleanup idle stores with refCount=0 past timeout.
   */
  private async cleanup(): Promise<void> {
    if (this._shuttingDown) return;
    const now = Date.now();
    const toClose: string[] = [];

    for (const [id, entry] of this.stores) {
      if (entry.refCount === 0 && now - entry.lastAccess > this.config.idleTimeoutMs) {
        toClose.push(id);
      }
    }

    for (const id of toClose) {
      await this.closeStore(id);
    }

    if (toClose.length > 0) {
      serviceLog('Cleanup: closed %d idle stores', toClose.length);
    }

    // Disk eviction: delete local directories for closed stores past the eviction threshold
    if (this.diskEvictionIdleMs > 0 && this.onEvictStore) {
      this.evictionPass ??= this.evictFromDisk(now).finally(() => { this.evictionPass = null; });
      await this.evictionPass;
    }
  }

  /**
   * Evict closed stores from local disk if they've been idle long enough
   * and the eviction callback confirms safety (e.g. data is durable in S3).
   */
  private async evictFromDisk(now: number): Promise<void> {
    const candidates = [...this.closedStores]
      .filter(([, closed]) => now - closed.closedAt >= this.diskEvictionIdleMs);
    if (candidates.length === 0) return;

    let evicted = 0;
    // One after the other: the callback may load a whole database into memory.
    for (const [databaseId, closed] of candidates) {
      if (this._shuttingDown) return;
      if (await this.evictClosedStore(databaseId, closed)) evicted++;
    }
    serviceLog('Disk eviction: deleted %d of %d candidates', evicted, candidates.length);
  }

  private async evictClosedStore(databaseId: string, closed: ClosedStore): Promise<boolean> {
    // An open removes the entry, and the close after it adds another one.
    const stillClosed = () => this.closedStores.get(databaseId) === closed;
    if (!stillClosed()) return false;
    try {
      if (!await this.onEvictStore!(databaseId) || !stillClosed()) return false;

      // No await between the check and this call, which makes an acquire wait for the deletion.
      await this.runExclusively(databaseId, this.deleteFolder(databaseId, closed));
      return true;
    } catch (err) {
      serviceLog('Disk eviction failed for %s (non-fatal): %O', databaseId, err);
      return false;
    }
  }

  private async deleteFolder(databaseId: string, closed: ClosedStore): Promise<void> {
    const fullPath = join(this.config.dataDir, closed.storagePath);
    // CURRENT goes first: if the process stops during the removal, what is left counts as new.
    await rm(join(fullPath, LEVELDB_CURRENT), { force: true });
    await rm(fullPath, { recursive: true, force: true });
    this.closedStores.delete(databaseId);
    serviceLog('Disk eviction: deleted local directory for %s', databaseId);
  }

  /** Make every acquire of this database wait until `work` has ended. Only the caller sees it fail. */
  private async runExclusively(databaseId: string, work: Promise<void>): Promise<void> {
    this.pendingCloses.set(databaseId, work.catch(() => {}));
    try {
      await work;
    } finally {
      this.pendingCloses.delete(databaseId);
    }
  }

  /**
   * Evict least recently used store (with refCount=0).
   */
  private async evictLRU(): Promise<void> {
    let oldest: { id: string; lastAccess: number } | null = null;

    for (const [id, entry] of this.stores) {
      // Only evict stores with no active references
      if (entry.refCount === 0) {
        if (!oldest || entry.lastAccess < oldest.lastAccess) {
          oldest = { id, lastAccess: entry.lastAccess };
        }
      }
    }

    if (oldest) {
      await this.closeStore(oldest.id);
      serviceLog('Evicted LRU store: %s', oldest.id);
    } else {
      serviceLog('Warning: Cannot evict, all stores have active references');
    }
  }

  /**
   * Close a specific store.
   *
   * Serialization invariant: the close decision and the removal from this.stores
   * happen in ONE synchronous section (no await between the refCount guard and the
   * stores.delete). JS is single-threaded, so that section is atomic w.r.t. any
   * racing acquire:
   *   - acquire's sync section ran first → it bumped refCount, the guard here bails,
   *     the entry stays live.
   *   - this sync section runs first → the entry is gone from this.stores and the
   *     in-flight close is registered in pendingCloses BEFORE we await close(); a
   *     later acquire finds no entry, awaits pendingCloses, then opens a fresh handle
   *     (correct for LevelDB's single-open lock — old handle fully closed first).
   */
  private async closeStore(databaseId: string, context?: StoreContext): Promise<void> {
    const entry = this.stores.get(databaseId);
    if (!entry) return;

    // Guard against race: another async op may have acquired this store
    // between the caller's refCount check and now.
    if (entry.refCount > 0) return;

    // Synchronously retire the entry from the live map so no acquire can observe it
    // mid-teardown, and resolve the storage path (sync) before any await.
    this.stores.delete(databaseId);
    const storagePath = this.resolveStoragePath(databaseId, context);

    const closePromise = (async () => {
      try {
        await entry.store.close();
        serviceLog('Store closed: %s', databaseId);

        // Track for disk eviction if configured
        if (this.diskEvictionIdleMs > 0 && this.onEvictStore) {
          this.closedStores.set(databaseId, { storagePath, closedAt: Date.now() });
        }
      } catch (err) {
        serviceLog('Error closing store %s: %O', databaseId, err);
      }
    })();

    await this.runExclusively(databaseId, closePromise);
  }
}

