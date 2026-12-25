/**
 * In-memory KVStore implementation.
 *
 * Useful for:
 * - Testing without filesystem/IndexedDB dependencies
 * - Schema seed generation at build time
 * - Temporary storage that doesn't need persistence
 *
 * Keys are stored using hex encoding for correct lexicographic ordering.
 */

import { bytesToHex } from './bytes.js';
import { defaultGetMany } from './kv-store.js';
import type { KVStore, KVEntry, WriteBatch, IterateOptions, WriteOptions } from './kv-store.js';

/**
 * Convert Uint8Array to hex string for Map key storage.
 * Hex encoding preserves lexicographic ordering. Shared with the coordinator's
 * key index via {@link bytesToHex} — same lowercase two-char-per-byte alphabet.
 */
const keyToHex = bytesToHex;

/** Index of the first of `keys` (ascending) that is >= `bound`, or > `bound` when `after`. */
function boundIndex(keys: readonly string[], bound: string, after: boolean): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid] < bound || (after && keys[mid] === bound)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * In-memory implementation of KVStore.
 * Uses a Map with hex-encoded keys for correct byte ordering.
 */
export class InMemoryKVStore implements KVStore {
  private data = new Map<string, { key: Uint8Array; value: Uint8Array }>();
  /**
   * Every key of `data` in ascending order, or undefined when the key set has changed
   * since it was last built. Built by the first `iterate` that needs it, so a run of
   * scans between writes sorts once, and a run of writes between scans sorts not at all.
   */
  private sortedKeys: readonly string[] | undefined;
  private closed = false;

  async get(key: Uint8Array): Promise<Uint8Array | undefined> {
    this.checkOpen();
    // Return a COPY, not the internal buffer: a caller that mutates the read value
    // must not corrupt stored data. LevelDB/IndexedDB hand back a fresh buffer per
    // read (deserialize / structured-clone); the in-memory store copies to match.
    const stored = this.data.get(keyToHex(key))?.value;
    return stored === undefined ? undefined : new Uint8Array(stored);
  }

  // Delegates to `this.get` rather than reading `data` directly: there is no round trip
  // to save here, and going through the method keeps a subclass's overridden `get` (the
  // counting doubles several specs subclass this with) in the path.
  getMany(keys: readonly Uint8Array[]): Promise<(Uint8Array | undefined)[]> {
    return defaultGetMany(this, keys);
  }

  // `_options` is accepted to satisfy the KVStore signature; an in-memory store
  // has no crash window, so the durability hint is a no-op here.
  async put(key: Uint8Array, value: Uint8Array, _options?: WriteOptions): Promise<void> {
    this.checkOpen();
    const keyHex = keyToHex(key);
    if (!this.data.has(keyHex)) this.sortedKeys = undefined;
    // Store copies to prevent external mutation
    this.data.set(keyHex, {
      key: new Uint8Array(key),
      value: new Uint8Array(value),
    });
  }

  async delete(key: Uint8Array, _options?: WriteOptions): Promise<void> {
    this.checkOpen();
    if (this.data.delete(keyToHex(key))) this.sortedKeys = undefined;
  }

  async has(key: Uint8Array): Promise<boolean> {
    this.checkOpen();
    return this.data.has(keyToHex(key));
  }

  async *iterate(options?: IterateOptions): AsyncIterable<KVEntry> {
    this.checkOpen();

    // Resolve the matching entries up front: the scan yields the state as of its first
    // read, whatever the consumer writes while iterating.
    // NOTE: a scan that follows a write adding or removing a key re-sorts the whole key
    // set. If the memory store ever backs large tables that alternate single writes with
    // small scans, keep the order in a sorted-insert structure instead.
    const entries = this.keysInRange(options).map(keyHex => this.data.get(keyHex)!);

    for (const { key, value } of entries) {
      // Yield COPIES so a consumer mutating a yielded key/value cannot corrupt the
      // store's internal buffers — same independent-buffer read contract as get().
      // NOTE: allocates two buffers per yielded entry; if a hot full-scan path over a
      // large in-memory store shows up as slow, hand out views and instead copy only
      // at the mutation boundary.
      yield { key: new Uint8Array(key), value: new Uint8Array(value) };
    }
  }

  /** The keys `options` selects, in the order and up to the limit it asks for. */
  private keysInRange(options: IterateOptions | undefined): string[] {
    // Default sort is by UTF-16 code unit, which on hex text is byte order.
    const keys = this.sortedKeys ??= Array.from(this.data.keys()).sort();

    let start = 0;
    let end = keys.length;
    if (options?.gte) start = Math.max(start, boundIndex(keys, keyToHex(options.gte), false));
    if (options?.gt) start = Math.max(start, boundIndex(keys, keyToHex(options.gt), true));
    if (options?.lte) end = Math.min(end, boundIndex(keys, keyToHex(options.lte), true));
    if (options?.lt) end = Math.min(end, boundIndex(keys, keyToHex(options.lt), false));

    const count = Math.max(0, Math.min(end - start, options?.limit ?? Infinity));
    return options?.reverse
      ? keys.slice(end - count, end).reverse()
      : keys.slice(start, start + count);
  }

  batch(): WriteBatch {
    const ops: Array<{ type: 'put' | 'delete'; key: Uint8Array; value?: Uint8Array }> = [];
    const store = this;

    return {
      put(key: Uint8Array, value: Uint8Array): void {
        ops.push({ type: 'put', key: new Uint8Array(key), value: new Uint8Array(value) });
      },
      delete(key: Uint8Array): void {
        ops.push({ type: 'delete', key: new Uint8Array(key) });
      },
      async write(): Promise<void> {
        for (const op of ops) {
          if (op.type === 'put') {
            await store.put(op.key, op.value!);
          } else {
            await store.delete(op.key);
          }
        }
        ops.length = 0;
      },
      clear(): void {
        ops.length = 0;
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.data.clear();
    this.sortedKeys = undefined;
  }

  /**
   * Whether `close()` has already run. Test-support consumers (e.g. the shared
   * `createInMemoryProvider` in `@quereus/store/testing`) need this to tell a live store
   * (whose entries a "delete this store" call must `clear()`, so a caller still holding the
   * handle sees the erase) apart from an already-closed one (whose entries `close()` already
   * dropped, and whose `clear()`/`checkOpen()` would throw) — without provoking that throw
   * just to find out.
   */
  get isClosed(): boolean {
    return this.closed;
  }

  async approximateCount(options?: IterateOptions): Promise<number> {
    this.checkOpen();
    if (!options) {
      return this.data.size;
    }
    // Count entries in range
    let count = 0;
    for await (const _ of this.iterate(options)) {
      count++;
    }
    return count;
  }

  /**
   * Clear all data without closing the store.
   */
  clear(): void {
    this.checkOpen();
    this.data.clear();
    this.sortedKeys = undefined;
  }

  /**
   * Get the number of entries in the store.
   */
  get size(): number {
    return this.data.size;
  }

  private checkOpen(): void {
    if (this.closed) {
      throw new Error('InMemoryKVStore is closed');
    }
  }
}

