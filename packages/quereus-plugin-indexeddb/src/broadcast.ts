/**
 * Passes DataChangeEvents between browser tabs sharing the same origin, over BroadcastChannel.
 */

import type { DataChangeEvent, StoreEventEmitter } from '@quereus/store';
import type { IndexedDBProvider } from './provider.js';

/** Channel name prefix for Quereus store broadcasts. */
const CHANNEL_PREFIX = 'quereus-store:';

/**
 * Message format for cross-tab broadcasts.
 */
interface BroadcastMessage {
  type: 'data-change';
  event: DataChangeEvent & { remote?: boolean };
}

/**
 * Lets an application react to data changes made in another tab: broadcasts local data-change
 * events, and emits those of other tabs on the local emitter, marked `remote: true`.
 *
 * Optional, and nothing creates one: an application that wants the events creates it and calls
 * {@link start}. Reading and writing correctly across tabs does not depend on it; the provider
 * sees to that itself (`StoreChangeChannel`).
 *
 * Pass `provider` if listeners query the database again. This channel and the provider's own
 * are not ordered against each other, so an event can arrive first; with `provider` the changed
 * table's read caches are dropped before the event is emitted.
 */
export class CrossTabSync {
  private channel: BroadcastChannel | null = null;
  private eventEmitter: StoreEventEmitter;
  private databaseName: string;
  private unsubscribe: (() => void) | null = null;
  private provider: IndexedDBProvider | null = null;

  constructor(databaseName: string, eventEmitter: StoreEventEmitter, provider?: IndexedDBProvider) {
    this.databaseName = databaseName;
    this.eventEmitter = eventEmitter;
    this.provider = provider ?? null;
  }

  /**
   * Start cross-tab synchronization.
   * Safe to call in non-browser environments (no-op).
   */
  start(): void {
    // Check if BroadcastChannel is available (browser environment)
    if (typeof BroadcastChannel === 'undefined') {
      return;
    }

    const channelName = `${CHANNEL_PREFIX}${this.databaseName}`;
    this.channel = new BroadcastChannel(channelName);

    // Listen for messages from other tabs
    this.channel.onmessage = (event: MessageEvent<BroadcastMessage>) => {
      this.handleMessage(event.data);
    };

    // Subscribe to local data changes to broadcast them
    this.unsubscribe = this.eventEmitter.onDataChange((event) => {
      // Don't re-broadcast events that came from other tabs
      if ((event as DataChangeEvent & { remote?: boolean }).remote) {
        return;
      }
      this.broadcast(event);
    });
  }

  /**
   * Stop cross-tab synchronization and clean up resources.
   */
  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  /**
   * Broadcast a data change event to other tabs.
   */
  private broadcast(event: DataChangeEvent): void {
    if (!this.channel) {
      return;
    }

    const message: BroadcastMessage = {
      type: 'data-change',
      event: { ...event },
    };

    try {
      this.channel.postMessage(message);
    } catch (e) {
      // Serialization errors (e.g., if Row contains non-cloneable data)
      console.warn('Failed to broadcast data change:', e);
    }
  }

  /**
   * Handle a message received from another tab.
   */
  private handleMessage(message: BroadcastMessage): void {
    if (message.type !== 'data-change') {
      return;
    }

    // Invalidate read cache for the affected table
    if (this.provider) {
      const { schemaName, tableName } = message.event;
      if (schemaName && tableName) {
        this.provider.invalidateCache(schemaName, tableName);
      } else {
        this.provider.invalidateAllCaches();
      }
    }

    // Mark as remote to prevent re-broadcast
    const remoteEvent: DataChangeEvent & { remote: boolean } = {
      ...message.event,
      remote: true,
    };

    // Emit locally so listeners are notified
    this.eventEmitter.emitDataChange(remoteEvent);
  }
}

