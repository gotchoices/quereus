/**
 * Generic VirtualTableConnection implementation for KVStore-backed tables.
 *
 * Delegates transaction operations to a shared TransactionCoordinator.
 */

import type { VirtualTableConnection } from '@quereus/quereus';
import type { TransactionCoordinator } from './transaction.js';

let connectionCounter = 0;

/**
 * Connection to a KVStore-backed table.
 *
 * All connections of one storage module share its single TransactionCoordinator
 * for cross-table atomicity (see {@link TransactionCoordinator}). Because the
 * coordinator is no longer per-table, coordinator identity can no longer pin a
 * connection to one backing-table incarnation; {@link owner} carries that pin
 * instead — set to the owning StoreTable ONLY for connections the backing host
 * creates (see `StoreBackingHost.connect` / `ownsConnection`). Ordinary DML
 * connections leave it `undefined`.
 */
export class StoreConnection implements VirtualTableConnection {
  public readonly connectionId: string;
  public readonly tableName: string;
  /** The owning StoreTable instance, for backing-host incarnation pinning (host connections only). */
  public readonly owner?: object;
  private coordinator: TransactionCoordinator;
  /** The module's `beforeEarlyCommit`, bound to a database (host connections only). */
  private readonly beforeEarlyCommit?: () => Promise<void>;

  constructor(
    tableName: string,
    coordinator: TransactionCoordinator,
    owner?: object,
    beforeEarlyCommit?: () => Promise<void>,
  ) {
    this.connectionId = `store-${tableName}-${++connectionCounter}`;
    this.tableName = tableName;
    this.coordinator = coordinator;
    this.owner = owner;
    this.beforeEarlyCommit = beforeEarlyCommit;
  }

  /** Whether this connection's transaction is the one `coordinator` runs. */
  uses(coordinator: TransactionCoordinator): boolean {
    return this.coordinator === coordinator;
  }

  /** Begin a transaction. */
  begin(): void {
    this.coordinator.begin();
  }

  /** Commit the transaction. */
  async commit(): Promise<void> {
    await this.coordinator.commit();
  }

  /**
   * Commit ahead of the transaction, together with the rows a wrapping module has staged. The
   * engine begins this connection again afterwards and replays its savepoints.
   */
  async commitEarly(): Promise<void> {
    await this.beforeEarlyCommit?.();
    await this.coordinator.commit();
  }

  /** Rollback the transaction. */
  rollback(): void {
    this.coordinator.rollback();
  }

  /** Create a savepoint. */
  createSavepoint(index: number): void {
    this.coordinator.createSavepoint(index);
  }

  /** Release a savepoint. */
  releaseSavepoint(index: number): void {
    this.coordinator.releaseSavepoint(index);
  }

  /** Rollback to a savepoint. */
  rollbackToSavepoint(index: number): void {
    this.coordinator.rollbackToSavepoint(index);
  }

  /** Disconnect (rolls back if in transaction). */
  async disconnect(): Promise<void> {
    if (this.coordinator.isInTransaction()) {
      this.coordinator.rollback();
    }
  }
}

