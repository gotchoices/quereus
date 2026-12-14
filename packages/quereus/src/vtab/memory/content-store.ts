/**
 * The memory module's content store: where a memory table's reference columns keep the content
 * they name (docs/module-content-store.md § The memory module's store).
 *
 * It is the smallest honest implementation of the contract — content in JavaScript memory,
 * references derived from the bytes, a holding period measured against an injectable clock — so
 * an application whose production module keeps content outside the row can open a plain
 * `Database` in a unit test and get a store there too. Not durable, not integrity-checked, and
 * gone with the process.
 *
 * Every bracketed code below ([P4], [L2] …) is one of the normative guarantees in
 * docs/module-content-store.md § What a store guarantees.
 */

import { ContentUnavailableError, MisuseError, QuereusError, throwIfAborted } from '../../common/errors.js';
import { createLogger } from '../../common/logger.js';
import { StatusCode } from '../../common/types.js';
import { toBase64Url } from '../../util/hash.js';
import { Sha256, sha256 } from '../../util/sha256.js';
import {
	clipContentRange,
	resolveContentReadRange,
	type ContentPutOptions,
	type ContentPutResult,
	type ContentReadOptions,
	type ContentStat,
	type ContentStatOptions,
	type ContentStore,
} from '../content-store.js';
import type { Layer } from './layer/interface.js';
import type { ScanPlan } from './layer/scan-plan.js';
import { scanLayer } from './layer/scan-layer.js';

const log = createLogger('vtab:memory:content-store');

/**
 * The prefix every reference of this store carries. It is this store's own: a reference from
 * another module's store does not match the grammar and is refused as malformed rather than
 * reported as content this machine happens not to hold. The engine deliberately fixes no
 * reference format (docs/module-content-store.md § Rejected alternatives), so a later store may
 * share the SHA-256 derivation — the helper is engine-wide — without sharing the prefix.
 */
const REFERENCE_PREFIX = 'mem1-';

/** 43 characters is `toBase64Url` of a 32-byte digest, unpadded. */
const REFERENCE_PATTERN = /^mem1-[A-Za-z0-9_-]{43}$/;

/** Ten minutes: comfortably longer than any plausible transaction, as the contract asks. */
const DEFAULT_HOLDING_PERIOD_MS = 600_000;

const DEFAULT_BLOCK_BYTES = 65_536;

export interface MemoryContentStoreOptions {
	/** How long content no committed row references is kept, from the end of the put that stored it. Default 600000. */
	holdingPeriodMs?: number;
	/** The clock the holding period is measured against. Default `Date.now`. A test passes one it can advance. */
	now?: () => number;
	/** Bytes per stored block, which is also the largest chunk a read yields. Default 65536. */
	blockBytes?: number;
	/** The most content, in bytes, this store will hold. Default: no limit. */
	maxTotalBytes?: number;
}

/** The reference this store derives from `bytes`, for a caller that already holds all of them. */
export function memoryContentReference(bytes: Uint8Array): string {
	return referenceForDigest(sha256(bytes));
}

function referenceForDigest(digest: Uint8Array): string {
	return REFERENCE_PREFIX + toBase64Url(digest);
}

/** @throws QuereusError with `StatusCode.MISMATCH` when `ref` is not a reference of this store. */
function requireReference(ref: string): void {
	if (!REFERENCE_PATTERN.test(ref)) {
		throw new QuereusError(
			`'${ref}' is not a reference of the memory module's content store`,
			StatusCode.MISMATCH,
		);
	}
}

/**
 * What the liveness scan needs of one of the module's tables. `MemoryTableManager` satisfies it
 * structurally, which is what keeps this file from importing the module it serves.
 */
export interface ContentReferenceSource {
	readonly currentCommittedLayer: Layer;
}

/** An unbounded forward walk of a layer's primary index — what the liveness scan reads. */
const COMMITTED_ROW_SCAN: ScanPlan = { indexName: 'primary', descending: false };

interface StoredContent {
	/** Every block but the last holds exactly `blockBytes`, so a byte offset indexes arithmetically. */
	readonly blocks: readonly Uint8Array[];
	readonly size: number;
	/** The clock reading at the end of the last completed `put` of these bytes [P6]. */
	storedAt: number;
}

/**
 * Copies arriving chunks into fixed-size blocks.
 *
 * Copying is required: [P1] forbids keeping a source's chunk object, because a source may reuse
 * its buffer. Fixed blocks then give a read a chunk size of the store's own choosing, so a range
 * crosses a block boundary however the source divided the content.
 */
class BlockWriter {
	private readonly blocks: Uint8Array[] = [];
	/** Bytes used in the last block. Meaningless while `blocks` is empty. */
	private filled = 0;

	constructor(private readonly blockBytes: number) {}

	append(chunk: Uint8Array): void {
		let at = 0;
		while (at < chunk.length) {
			if (this.blocks.length === 0 || this.filled === this.blockBytes) {
				this.blocks.push(new Uint8Array(this.blockBytes));
				this.filled = 0;
			}
			const take = Math.min(this.blockBytes - this.filled, chunk.length - at);
			this.blocks[this.blocks.length - 1].set(chunk.subarray(at, at + take), this.filled);
			this.filled += take;
			at += take;
		}
	}

	/**
	 * The blocks, the last one cut down to the bytes it holds. A copy rather than a view, so the
	 * whole-block buffer behind a few trailing bytes is released instead of held for the life of
	 * the entry.
	 */
	finish(): readonly Uint8Array[] {
		const last = this.blocks.length - 1;
		if (last >= 0 && this.filled < this.blockBytes) {
			this.blocks[last] = this.blocks[last].slice(0, this.filled);
		}
		return this.blocks;
	}
}

/**
 * Closes a failed `put`'s source. A `return()` that rejects is logged rather than rethrown: [P5]
 * makes the source's own failure — or the abort that stopped it — what the caller must see, and
 * rethrowing from here would replace it with the secondary one.
 */
async function releaseSource(iterator: AsyncIterator<Uint8Array>): Promise<void> {
	try {
		await iterator.return?.();
	} catch (closeError) {
		log('releasing the source of a failed put threw: %O', closeError);
	}
}

function requirePositiveInteger(value: number | undefined, field: string): void {
	if (value === undefined) return;
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new MisuseError(`MemoryContentStoreOptions.${field} must be a positive safe integer, got ${value}`);
	}
}

/**
 * The store the memory module provides. One per module instance — see
 * `MemoryTableModule.getContentStore` for why, and for what that means for a host.
 *
 * Beyond {@link ContentStore} it offers {@link reclaim}, so a host (and the conformance suite)
 * can run reclamation on demand. There is no timer: a sweep runs at the start of a `put` when
 * one is due, and whenever `reclaim` is called.
 */
export class MemoryContentStore implements ContentStore {
	private readonly entries = new Map<string, StoredContent>();
	private readonly holdingPeriodMs: number;
	private readonly blockBytes: number;
	private readonly maxTotalBytes: number | undefined;
	private readonly now: () => number;
	private totalBytes = 0;
	/** The clock reading at or past which a `put` runs a sweep. See {@link sweepIfDue}. */
	private nextSweepAt: number;

	constructor(
		options: MemoryContentStoreOptions | undefined,
		/** The tables of the module instance this store serves, read afresh on every sweep. */
		private readonly listTables: () => Iterable<ContentReferenceSource>,
	) {
		requirePositiveInteger(options?.holdingPeriodMs, 'holdingPeriodMs');
		requirePositiveInteger(options?.blockBytes, 'blockBytes');
		requirePositiveInteger(options?.maxTotalBytes, 'maxTotalBytes');
		this.holdingPeriodMs = options?.holdingPeriodMs ?? DEFAULT_HOLDING_PERIOD_MS;
		this.blockBytes = options?.blockBytes ?? DEFAULT_BLOCK_BYTES;
		this.maxTotalBytes = options?.maxTotalBytes;
		this.now = options?.now ?? Date.now;
		this.nextSweepAt = this.now() + this.holdingPeriodMs;
	}

	async put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult> {
		this.sweepIfDue();

		const signal = options?.signal;
		const writer = new BlockWriter(this.blockBytes);
		const hasher = new Sha256();
		const iterator = source[Symbol.asyncIterator]();
		let size = 0;
		try {
			throwIfAborted(signal);
			for (;;) {
				const step = await iterator.next();
				if (step.done) break;
				size += step.value.length;
				this.requireRoomFor(size);
				// The hasher consumes the chunk before returning, and the writer copies it, so
				// neither holds the source's object past the request for the next one [P1].
				// Hashing the chunk as it arrives rather than the blocks it lands in keeps the
				// digest independent of the block bookkeeping: a fault there shows up as wrong
				// bytes, not as a consistently wrong reference.
				hasher.update(step.value);
				writer.append(step.value);
				throwIfAborted(signal);
			}
		} catch (e) {
			// [P5]: release the source and record nothing, so nothing is readable under any
			// reference — the entry below is the only thing that makes content readable.
			await releaseSource(iterator);
			throw e;
		}

		const ref = referenceForDigest(hasher.digest());
		const existing = this.entries.get(ref);
		if (existing !== undefined) {
			// Equal bytes by [P4], so the blocks just built are discarded and the stored ones
			// kept; the holding period starts again either way [P6].
			existing.storedAt = this.now();
			return { ref, size };
		}
		this.entries.set(ref, { blocks: writer.finish(), size, storedAt: this.now() });
		this.totalBytes += size;
		return { ref, size };
	}

	// `probe` is accepted and ignored: this store spans one machine, so there is nobody to ask
	// ([S1], [D8]).
	async stat(ref: string, _options?: ContentStatOptions): Promise<ContentStat> {
		requireReference(ref);
		const entry = this.entries.get(ref);
		if (entry === undefined) return { ref, locality: 'unknown' };
		return { ref, locality: 'here', size: entry.size };
	}

	/**
	 * An `async function*`, which is what satisfies [D1]: nothing in the body runs until the
	 * consumer's first `next()`, so every failure — the option check included, which throws —
	 * arrives through the iterator.
	 *
	 * It touches nothing but this store's own entries, so it takes no engine lock, runs beside an
	 * open transaction, and completes normally after the table the reference came from is dropped
	 * or its `Database` closed ([T1], [D7]).
	 */
	async *read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array> {
		const range = resolveContentReadRange(options);  // [D2]: options first (MisuseError)
		requireReference(ref);                           // then the reference's form (MISMATCH)
		throwIfAborted(options?.signal);
		// [D3]: a length of 0 completes without consulting the content, so it says nothing about
		// whether the content is here.
		if (range.length === 0) return;

		const entry = this.entries.get(ref);
		if (entry === undefined) throw new ContentUnavailableError(ref, 'unknown');

		const { start, end } = clipContentRange(range, entry.size);
		// NOTE: the chunks yielded are VIEWS of the stored blocks, not copies — [D5] permits it
		// ("it may be a view of memory the store keeps") and it is what keeps a read
		// allocation-free, which is what a memory store is good for. A host that writes into a
		// yielded chunk corrupts the stored content, and this store has no integrity check, so
		// nothing would notice. If that ever bites, yield `block.slice(...)` here.
		for (let at = start; at < end; ) {
			// [D6]: between chunks, not only before the first one, or a long read cannot be
			// cancelled.
			throwIfAborted(options?.signal);
			const block = entry.blocks[Math.floor(at / this.blockBytes)];
			const from = at % this.blockBytes;
			const take = Math.min(block.length - from, end - at);
			yield block.subarray(from, from + take);
			at += take;
		}
	}

	/**
	 * Reclaims every entry past its holding period that no committed row references [L2].
	 *
	 * Returns a promise to match the conformance suite's `lifetime.reclaim` hook, but its body
	 * must not yield — see {@link liveReferences}.
	 */
	async reclaim(): Promise<void> {
		this.sweep();
	}

	/**
	 * Runs a sweep if one is due, and nothing otherwise.
	 *
	 * Without the "due" test a single referenced entry — which legitimately stays past its own
	 * expiry forever — would make every subsequent `put` sweep. The cost is that content no
	 * committed row references is reclaimed within TWO holding periods of its `put` rather than
	 * exactly one, which is what [L2] allows: it promises reclamation after the holding period
	 * and no bound on the delay.
	 *
	 * There is no timer anywhere in this store. A repeating timer would keep a Node process
	 * alive and behave differently on each platform, so a process that stores content once and
	 * then neither stores again nor calls {@link reclaim} keeps unreferenced content until it
	 * exits.
	 */
	private sweepIfDue(): void {
		if (this.now() >= this.nextSweepAt) this.sweep();
	}

	private sweep(): void {
		const now = this.now();
		this.nextSweepAt = now + this.holdingPeriodMs;

		// `>=`, so a clock advanced by exactly the holding period has elapsed it.
		const expired: string[] = [];
		for (const [ref, entry] of this.entries) {
			if (now - entry.storedAt >= this.holdingPeriodMs) expired.push(ref);
		}
		if (expired.length === 0) return;

		const live = this.liveReferences();
		for (const ref of expired) {
			if (live.has(ref)) continue;
			const entry = this.entries.get(ref);
			if (entry === undefined) continue;
			this.entries.delete(ref);
			this.totalBytes -= entry.size;
		}
	}

	/**
	 * Every reference a committed row of a table this store serves holds [L1].
	 *
	 * Answered by SCANNING, not by a count adjusted as rows are written. A count has to be
	 * adjusted on every path that changes committed rows, and the memory module has many — the
	 * ordinary commit, a rebased commit under a sibling connection, a savepoint snapshot
	 * promoted at commit, a wholesale `replaceAllRows` for a materialized-view fill, the DDL
	 * rebuilds, the backing-host maintenance writes — and a path that forgets to adjust reclaims
	 * live content, which is the one failure this store must not have. The scan reads only what
	 * is actually committed, so a rollback, a rolled-back savepoint, a `drop table`, an `alter`
	 * that adds or retypes a reference column, and a maintained-table refresh are all correct
	 * with no code of their own.
	 *
	 * **It runs synchronously, in one JavaScript turn, and that is a correctness requirement.**
	 * A commit publishes a table's new committed layer by a single assignment over immutable
	 * BTrees (`layer/manager.ts` — `commitTransaction`; the audit is on
	 * `MemoryTableModule.readCommittedSnapshot`), so a synchronous scan sees a consistent
	 * committed state for every table at once and takes no lock. If it awaited between two
	 * tables, a coordinated commit of `insert into B … ; delete from A` could publish A's delete
	 * and not yet B's insert in the gap, and content a committed row still held would be
	 * reclaimed. The synchronous return types are what hold that: making this method `async`
	 * breaks `live.has` at its caller, and making {@link sweep} `async` leaves a floating promise
	 * in `void`-returning {@link sweepIfDue}, which `@typescript-eslint/no-floating-promises`
	 * refuses.
	 *
	 * NOTE: O(committed rows × reference columns), and it runs to completion without yielding.
	 * If a memory table with a reference column ever grows large enough for a sweep to show up
	 * as a pause, the fix is a count maintained at the commit seam — covering every path listed
	 * above — not an awaiting scan here.
	 *
	 * NOTE: a materialized view hosted by the same module is scanned like any other table, and
	 * whether its derived column carries the reference flag decides whether its rows join the
	 * live set. Either answer is safe and neither needs special-casing: a derived row exists only
	 * while the source row it came from does, and the source table is scanned too, so a
	 * materialized view is never the only holder of a reference.
	 */
	private liveReferences(): Set<string> {
		const live = new Set<string>();
		for (const table of this.listTables()) {
			const layer = table.currentCommittedLayer;
			// The LAYER's schema, not the manager's: the layer's rows are shaped by the schema it
			// carries, so a column index read against any other schema can name a different column.
			const columns = referenceColumnIndexes(layer);
			if (columns.length === 0) continue;
			for (const row of scanLayer(layer, COMMITTED_ROW_SCAN)) {
				for (const index of columns) {
					const value = row[index];
					// Also skips a row shorter than the index — a row stored before a reshaping
					// ALTER reads as `undefined` there.
					if (typeof value === 'string') live.add(value);
				}
			}
		}
		return live;
	}

	/**
	 * Refuses the `put` in progress once it has brought the store past `maxTotalBytes`, checked
	 * as the bytes arrive rather than after buffering them all.
	 *
	 * NOTE: `size` is what the put has read so far, charged on top of everything already stored,
	 * so a repeated put of content the store already holds can be refused near the limit even
	 * though it would add nothing. Knowing better would mean having the whole digest, which is
	 * only final once every byte is buffered — the thing the check exists to avoid.
	 */
	private requireRoomFor(size: number): void {
		if (this.maxTotalBytes === undefined) return;
		if (this.totalBytes + size <= this.maxTotalBytes) return;
		throw new QuereusError(
			`Memory content store is full: storing ${size} more bytes would pass its ${this.maxTotalBytes}-byte limit`,
			StatusCode.FULL,
		);
	}
}

/** The indexes of `layer`'s columns whose type names content kept outside the row. */
function referenceColumnIndexes(layer: Layer): number[] {
	const indexes: number[] = [];
	layer.getSchema().columns.forEach((column, index) => {
		if (column.logicalType.contentReference === true) indexes.push(index);
	});
	return indexes;
}
