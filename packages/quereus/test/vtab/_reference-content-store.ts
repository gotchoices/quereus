import {
	ContentCorruptError,
	ContentUnavailableError,
	QuereusError,
	throwIfAborted,
} from '../../src/common/errors.js';
import { StatusCode } from '../../src/common/types.js';
import {
	clipContentRange,
	resolveContentReadRange,
	type ContentPutOptions,
	type ContentPutResult,
	type ContentReadOptions,
	type ContentStat,
	type ContentStatOptions,
	type ContentStore,
} from '../../src/vtab/content-store.js';
import type { ContentStoreUnderTest } from '../../src/vtab/test-support/content-store-conformance.js';

/**
 * An in-memory {@link ContentStore} that meets the contract in
 * `docs/module-content-store.md` § What a store guarantees, with one deliberate violation
 * switchable through `options.fault`. It exists so that
 * `test/core/content-store-conformance.spec.ts` can exercise the conformance suite in both
 * directions: a suite that has never rejected anything proves nothing.
 *
 * It is a TEST DOUBLE, not a model for a real store. Content is held whole in memory, the
 * reference is two 32-bit hash passes over the bytes, the integrity check verifies the whole
 * content before the first chunk, and the holding period is a counter the test advances. A
 * real store streams to durable storage, verifies incrementally, and counts real time.
 */

const REF_PREFIX = 'rcs1-';
const REF_PATTERN = /^rcs1-[0-9a-f]{16}-(0|[1-9][0-9]*)$/;

/** FNV-1a over `bytes` from `basis`, in 32 bits. */
function hashBytes(bytes: Uint8Array, basis: number): number {
	let hash = basis;
	for (let i = 0; i < bytes.length; i++) {
		hash = Math.imul(hash ^ bytes[i], 16777619) >>> 0;
	}
	return hash >>> 0;
}

function hex8(value: number): string {
	return value.toString(16).padStart(8, '0');
}

/**
 * Two FNV-1a passes from different bases, plus the byte count. 64 hash bits and an exact length
 * are ample for the handful of contents a conformance run stores; the engine's own `fnv1aHash`
 * takes a string, so it does not fit here.
 */
export function referenceFor(bytes: Uint8Array): string {
	const low = hashBytes(bytes, 0x811c9dc5);
	const high = hashBytes(bytes, 0x01000193);
	return `${REF_PREFIX}${hex8(high)}${hex8(low)}-${bytes.length}`;
}

function requireReference(ref: string): void {
	if (!REF_PATTERN.test(ref)) {
		throw new QuereusError(`'${ref}' is not a reference of the reference content store`, StatusCode.MISMATCH);
	}
}

/** One deliberate contract violation, each caught by exactly one conformance case. */
export type ReferenceStoreFault =
	/** [D4] Ignores `length`, so every range runs to the end of the content. */
	| 'yields-past-range'
	/** [D5] Yields views of one buffer it refills, instead of fresh chunks. */
	| 'reuses-read-buffer'
	/** [P1] Stores the source's chunk objects without copying them. */
	| 'keeps-source-chunks'
	/** [L1] Reclaims content a committed row references. */
	| 'ignores-references'
	/** [L2] Never reclaims anything. */
	| 'never-reclaims'
	/** [D1] Checks a read's options before returning an iterator, so the call throws. */
	| 'throws-synchronously'
	/** [P5] Does not call the source iterator's `return` when a put fails or aborts. */
	| 'leaks-source-on-abort'
	/** [D6] Consults a read's `signal` only before the first chunk, never between chunks. */
	| 'ignores-read-signal';

export interface ReferenceContentStoreOptions {
	/** Bytes per chunk a read yields. Default 4096. */
	readChunkBytes?: number;
	/** The one deliberate violation this store commits. Omit for a conformant store. */
	fault?: ReferenceStoreFault;
}

interface StoredContent {
	bytes: Uint8Array;
	/** The tick at which the last completed `put` of these bytes finished. */
	storedAt: number;
}

/**
 * What survives a `reopen`: the stored content, the set of references committed rows hold, and
 * the holding-period counter. A reopened store is a new object over this same state.
 */
interface Backing {
	readonly entries: Map<string, StoredContent>;
	readonly references: Set<string>;
	/**
	 * Stands in for the clock. Everything stored at a tick below it is past its holding period;
	 * `expireHolding` advances it.
	 */
	tick: number;
	readonly readChunkBytes: number;
	readonly fault?: ReferenceStoreFault;
}

class ReferenceContentStore implements ContentStore {
	constructor(private readonly backing: Backing) {}

	async put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult> {
		const parts: Uint8Array[] = [];
		let total = 0;
		const iterator = source[Symbol.asyncIterator]();
		try {
			throwIfAborted(options?.signal);
			for (;;) {
				const step = await iterator.next();
				if (step.done) break;
				// [P1]: the chunk object is the source's, and a source may reuse its buffer, so
				// the bytes are copied before the next request. 'keeps-source-chunks' is the
				// version that does not.
				parts.push(this.backing.fault === 'keeps-source-chunks' ? step.value : step.value.slice());
				total += step.value.length;
				throwIfAborted(options?.signal);
			}
		} catch (e) {
			// [P5]: release the source. Nothing is recorded, so nothing is readable either.
			if (this.backing.fault !== 'leaks-source-on-abort') await iterator.return?.();
			throw e;
		}

		const bytes = new Uint8Array(total);
		let at = 0;
		for (const part of parts) {
			bytes.set(part, at);
			at += part.length;
		}
		const ref = referenceFor(bytes);
		// [P6]: a repeated put restarts the holding period, and [P4] means it stores no new bytes.
		this.backing.entries.set(ref, { bytes, storedAt: this.backing.tick });
		return { ref, size: total };
	}

	// `probe` is accepted and ignored: this store spans one machine, so there is nobody to ask
	// ([S1], [D8]).
	async stat(ref: string, _options?: ContentStatOptions): Promise<ContentStat> {
		requireReference(ref);
		const entry = this.backing.entries.get(ref);
		if (entry === undefined) return { ref, locality: 'unknown' };
		return { ref, locality: 'here', size: entry.bytes.length };
	}

	read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array> {
		if (this.backing.fault === 'throws-synchronously') {
			// A deliberate [D1] violation: the option check belongs inside the iterator.
			resolveContentReadRange(options);
		}
		return this.readRange(ref, options);
	}

	/**
	 * An `async function*`, which is what satisfies [D1]: nothing below runs until the
	 * consumer's first `next()`, so every failure — the option check included — arrives through
	 * the iterator.
	 */
	private async *readRange(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array> {
		const range = resolveContentReadRange(options);  // [D2]: options first (MisuseError)
		requireReference(ref);                           // then the reference's form (MISMATCH)
		throwIfAborted(options?.signal);
		// [D3]: a length of 0 completes without consulting the content, so it says nothing
		// about whether the content is here.
		if (range.length === 0) return;

		const entry = this.backing.entries.get(ref);
		if (entry === undefined) throw new ContentUnavailableError(ref, 'unknown');
		// Verifying the whole content before the first chunk is acceptable in a test double; a
		// real store verifies as it streams and still yields nothing past the fault [D6].
		if (referenceFor(entry.bytes) !== ref) throw new ContentCorruptError(ref);

		const { start, end } = this.backing.fault === 'yields-past-range'
			? { start: Math.min(range.offset, entry.bytes.length), end: entry.bytes.length }
			: clipContentRange(range, entry.bytes.length);

		const chunkBytes = this.backing.readChunkBytes;
		const shared = this.backing.fault === 'reuses-read-buffer' ? new Uint8Array(chunkBytes) : undefined;
		for (let at = start; at < end; at += chunkBytes) {
			// [D6]: between chunks, not only before the first one — otherwise a long read cannot
			// be cancelled. 'ignores-read-signal' is the version that checks only once above.
			if (this.backing.fault !== 'ignores-read-signal') throwIfAborted(options?.signal);
			const stop = Math.min(at + chunkBytes, end);
			if (shared === undefined) {
				yield entry.bytes.slice(at, stop);
			} else {
				shared.set(entry.bytes.subarray(at, stop));
				yield shared.subarray(0, stop - at);
			}
		}
	}
}

/** Content never stored by anything, whose reference the suite probes as absent. */
const UNHELD_CONTENT = new Uint8Array([0x75, 0x6E, 0x68, 0x65, 0x6C, 0x64]);

/**
 * A {@link ContentStoreUnderTest} over a fresh in-memory store, with every optional hook except
 * `transaction` — that one needs a `Database`, which the caller supplies.
 */
export function createReferenceContentStore(
	options: ReferenceContentStoreOptions = {},
): ContentStoreUnderTest {
	const backing: Backing = {
		entries: new Map(),
		references: new Set(),
		tick: 0,
		readChunkBytes: options.readChunkBytes ?? 4096,
		...(options.fault !== undefined ? { fault: options.fault } : {}),
	};

	return {
		store: new ReferenceContentStore(backing),
		unheldReference: referenceFor(UNHELD_CONTENT),
		malformedReference: 'definitely-not-a-content-reference',
		async damage(ref: string, atByte: number): Promise<void> {
			const entry = backing.entries.get(ref);
			if (entry === undefined) throw new Error(`reference content store: cannot damage '${ref}', which it does not hold`);
			if (atByte < 0 || atByte >= entry.bytes.length) {
				throw new Error(`reference content store: byte ${atByte} is outside the ${entry.bytes.length} bytes of '${ref}'`);
			}
			entry.bytes[atByte] ^= 0xFF;
		},
		async reopen(): Promise<ContentStore> {
			return new ReferenceContentStore(backing);
		},
		lifetime: {
			async reclaim(): Promise<void> {
				if (backing.fault === 'never-reclaims') return;
				for (const [ref, entry] of backing.entries) {
					if (entry.storedAt >= backing.tick) continue;
					if (backing.fault !== 'ignores-references' && backing.references.has(ref)) continue;
					backing.entries.delete(ref);
				}
			},
			async expireHolding(): Promise<void> {
				backing.tick++;
			},
			// This store serves no table, so a "committed row holding the reference" is just a
			// member of the set reclamation consults.
			async addReference(ref: string): Promise<void> {
				backing.references.add(ref);
			},
			async removeReference(ref: string): Promise<void> {
				backing.references.delete(ref);
			},
		},
	};
}
