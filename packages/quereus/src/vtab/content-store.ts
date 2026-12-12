/**
 * The content-store contract: how a storage module keeps content — an immutable sequence of
 * bytes of any size — OUTSIDE the rows of one of its tables, while the row holds only a short
 * text reference to it.
 *
 * The engine's part is declarative. A reference is an ordinary text value (its column's type
 * sets {@link LogicalType.contentReference}), so nothing in the parser, planner, runtime,
 * change capture or sync is involved: content never passes through a row, a parameter, an
 * expression or a statement record. A host reaches a table's store with
 * `Table.getContentStore()` and stores or reads bytes through it, outside any transaction.
 *
 * Deliberately platform-neutral: `AsyncIterable<Uint8Array>` and `AbortSignal` only — no
 * `Blob`, `ReadableStream` or `Buffer` — so the contract holds on Node, browsers, React
 * Native (Hermes) and NativeScript alike.
 *
 * The obligations every implementation owes are normative and listed in
 * docs/module-content-store.md § What a store guarantees.
 */

import { MisuseError } from '../common/errors.js';

/** Where the bytes of some content are, as far as this machine knows. */
export type ContentLocality =
	| 'here'       // every byte is on this machine
	| 'partial'    // some bytes are on this machine
	| 'elsewhere'  // none are here, and another machine is known to hold it
	| 'unknown';   // this machine knows nothing about it

export interface ContentPutOptions {
	/** Aborting rejects the `put` and leaves nothing readable. */
	signal?: AbortSignal;
}

export interface ContentPutResult {
	/** The reference to store in a row. */
	ref: string;
	/** The number of bytes stored. */
	size: number;
}

export interface ContentStatOptions {
	/** Allow asking other machines. Default false: answer from what this machine already knows. */
	probe?: boolean;
}

export interface ContentStat {
	ref: string;
	/** Present whenever `locality` is 'here', and otherwise when this machine knows it. */
	size?: number;
	locality: ContentLocality;
}

export interface ContentReadOptions {
	/** First byte to yield. A non-negative integer. Default 0. */
	offset?: number;
	/** How many bytes to yield at most. A non-negative integer. Default: to the end. */
	length?: number;
	/** 'here' reads only bytes this machine holds and never fetches. Default 'anywhere'. */
	from?: 'anywhere' | 'here';
	/** The longest to wait for bytes this machine lacks. Non-negative. Default: the module's. */
	waitMs?: number;
	signal?: AbortSignal;
}

/**
 * Keeps content outside the rows of one table. Provided by the table's storage module
 * ({@link VirtualTableModule.getContentStore}) and reached by a host through
 * `Table.getContentStore()`. The guarantees every implementation owes are listed in
 * docs/module-content-store.md § What a store guarantees.
 */
export interface ContentStore {
	/** Store a stream. Resolves once the content is durable on this machine. */
	put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult>;
	/** What this machine knows about the content, without reading it. */
	stat(ref: string, options?: ContentStatOptions): Promise<ContentStat>;
	/**
	 * The bytes from `offset` for `length`, in order. Every failure arrives through the iterator.
	 * Bytes this machine does not hold, and did not fetch, end the read with `ContentUnavailableError`.
	 */
	read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array>;
}

/** The byte range a read asks for, after defaults. `length` undefined means "to the end". */
export interface ContentReadRange {
	offset: number;
	length: number | undefined;
}

/** Refuses a byte count that is not a whole, non-negative, exactly-representable number. */
function requireByteCount(value: number | undefined, field: string): void {
	if (value === undefined) return;
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new MisuseError(`ContentReadOptions.${field} must be a non-negative safe integer, got ${value}`);
	}
}

/**
 * Checks a read's options and applies the defaults. Every store calls this first, so two
 * stores cannot differ on a bad argument.
 *
 * It throws, while `ContentStore.read` must not — so a store calls it from INSIDE the iterator
 * it returns (an `async function*` body does this by construction), never before returning one
 * (docs/module-content-store.md § `read`, [D1]).
 *
 * @throws MisuseError when `offset` or `length` is not a non-negative safe integer, when
 *   `waitMs` is negative or not finite, or when `from` is neither 'anywhere' nor 'here'.
 */
export function resolveContentReadRange(options?: ContentReadOptions): ContentReadRange {
	requireByteCount(options?.offset, 'offset');
	requireByteCount(options?.length, 'length');

	const waitMs = options?.waitMs;
	if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs < 0)) {
		throw new MisuseError(`ContentReadOptions.waitMs must be a non-negative finite number, got ${waitMs}`);
	}

	const from = options?.from;
	if (from !== undefined && from !== 'anywhere' && from !== 'here') {
		throw new MisuseError(`ContentReadOptions.from must be 'anywhere' or 'here', got '${from}'`);
	}

	return { offset: options?.offset ?? 0, length: options?.length };
}

/**
 * The half-open byte range `[start, end)` of content of `size` bytes that `range` selects.
 * An `offset` at or past the size selects nothing, and a range running past the end is cut
 * at the end, so `start <= end` always holds.
 *
 * Pure arithmetic over an already-checked range: pass the result of
 * {@link resolveContentReadRange} and the store's own byte count.
 */
// NOTE: accepted tradeoff — `size` is unchecked. It is the store's OWN byte count, not caller
// input, and a check would run on every read; a bogus size yields a nonsensical-but-empty range
// instead of an error. Revisit if a store is ever observed passing one.
export function clipContentRange(range: ContentReadRange, size: number): { start: number; end: number } {
	const start = Math.min(range.offset, size);
	const end = range.length === undefined ? size : Math.min(range.offset + range.length, size);
	return { start, end };
}
