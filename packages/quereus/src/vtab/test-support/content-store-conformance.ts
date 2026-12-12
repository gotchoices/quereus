import {
	ContentCorruptError,
	ContentUnavailableError,
	MisuseError,
	isAbortError,
} from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import {
	clipContentRange,
	resolveContentReadRange,
	type ContentReadOptions,
	type ContentStore,
} from '../content-store.js';

/**
 * Conformance suite for the content-store contract: the obligations a storage module takes on
 * by returning a {@link ContentStore} from `VirtualTableModule.getContentStore`. The
 * obligations themselves are normative in `docs/module-content-store.md` § What a store
 * guarantees, each with a bracketed code ([P1]…[U1]); every failure message here cites the
 * codes it is about, and `docs/module-content-store.md` § Checking a store: the conformance
 * suite says which codes the suite cannot reach and why.
 *
 * Framework-agnostic on purpose, like {@link runCommittedReadConformance}: it throws a
 * descriptive `Error` on failure and returns a result object on success, so it drops into
 * Mocha, Vitest or a plain script without pulling an assertion library in. It ships in the
 * published package because an out-of-tree module author needs it at runtime; nothing in the
 * engine imports it.
 *
 * It uses `Uint8Array`, `AsyncIterable` and `AbortController` and nothing else from the
 * platform — no `Buffer`, `Blob`, `ReadableStream`, `AggregateError` or `Array.fromAsync` — so
 * it runs wherever the engine does. It never reads a clock and never waits for real time:
 * everything that depends on time passing is driven through the caller's `lifetime` hooks. A
 * store that hangs makes the run hang, and the caller's test framework supplies the timeout.
 *
 * Unlike the committed-read kit, this one runs EVERY case and reports all failures together.
 * The cases are independent — each gets its own store from `createStore` — and a store author
 * with five faults should see five.
 */

export interface ContentStoreConformanceOptions {
	/**
	 * Makes the store one case runs against. Called once per case, so that a fault in one case
	 * cannot change another. The stores may share storage: every case uses bytes no other case
	 * uses.
	 */
	createStore(): ContentStoreUnderTest | Promise<ContentStoreUnderTest>;
	/**
	 * Size in bytes of the large content the range and streaming cases use. Default 1048576.
	 * An integer of at least 4096. Set it above the store's own chunk size so that ranges cross
	 * a chunk boundary.
	 */
	largeContentBytes?: number;
}

export interface ContentStoreUnderTest {
	store: ContentStore;
	/** Called when the case ends, whether it passed or failed. */
	dispose?(): void | Promise<void>;
	/**
	 * A well-formed reference to content this store does not hold, and will not be asked to
	 * hold: the suite asserts that reading it fails, so it must never name content a case
	 * stores.
	 */
	unheldReference?: string;
	/** Text this store's reference type rejects. */
	malformedReference?: string;
	/**
	 * Changes the stored byte at `atByte` of the content `ref` names, behind the store's back,
	 * so that the store's integrity check fails when a read reaches it. A store with no
	 * integrity check supplies no hook, and the case that needs it is skipped.
	 */
	damage?(ref: string, atByte: number): Promise<void>;
	/** A store over the same storage, as after the process restarted. */
	reopen?(): Promise<ContentStore>;
	lifetime?: {
		/** Runs the store's reclamation to completion. */
		reclaim(): Promise<void>;
		/** Makes the holding period of everything stored so far elapse, without waiting. */
		expireHolding(): Promise<void>;
		/** Commits a row, in a table this store serves, that holds `ref`. */
		addReference(ref: string): Promise<void>;
		/** Deletes that row and commits. */
		removeReference(ref: string): Promise<void>;
	};
	transaction?: {
		/** Opens a transaction on the database the store's module is registered with. */
		begin(): Promise<void>;
		rollback(): Promise<void>;
	};
}

export interface ContentStoreConformanceResult {
	/** Names of the cases that ran and passed, in the order they ran. */
	passed: string[];
	/** Cases that did not run, each with the hook whose absence skipped it. */
	skipped: { name: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Test content
// ---------------------------------------------------------------------------

/** Width of the little-endian seed stamp the generated content starts with. */
const SEED_STAMP_BYTES = 4;

/**
 * Byte `index` of the content with seed `seed`.
 *
 * The first {@link SEED_STAMP_BYTES} bytes are the seed itself, so two cases with different
 * seeds provably never generate equal bytes — cases may share a store's storage, and one that
 * asserts "this content is not here" must not be answered by another case's content. Past the
 * stamp it is an avalanche mix of the index, which does not repeat with a short period, so a
 * store that returns the right LENGTH from the wrong offset is caught by the first byte
 * compared.
 */
function contentByte(seed: number, index: number): number {
	if (index < SEED_STAMP_BYTES) return (seed >>> (8 * index)) & 0xFF;
	let x = (Math.imul(index + 1, 2654435761) ^ Math.imul(seed + 1, 40503)) >>> 0;
	x = (x ^ (x >>> 15)) >>> 0;
	x = Math.imul(x, 2246822519) >>> 0;
	x = (x ^ (x >>> 13)) >>> 0;
	return (x >>> 8) & 0xFF;
}

function generateContent(seed: number, size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i++) bytes[i] = contentByte(seed, i);
	return bytes;
}

/**
 * A private copy of a chunk a store yielded.
 *
 * Not `chunk.slice()`: on Node a store that yields `Buffer` chunks — the shape `fs.read` hands
 * back — gets `Buffer.prototype.slice`, which returns a VIEW of the same memory, not a copy. A
 * store that both yields `Buffer`s and reuses its read buffer would then fail every reading
 * case with a byte mismatch instead of the one case that is about [D5].
 */
function copyOf(chunk: Uint8Array): Uint8Array {
	return new Uint8Array(chunk);
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

/** What a source observed of the store that consumed it. */
interface SourceProbe {
	/** How many times the store asked for an iterator. [P1] allows exactly one. */
	iteratorCalls: number;
	nextCalls: number;
	/** Set synchronously inside `return`, so the order against the `put`'s rejection is moot. */
	returnCalled: boolean;
}

interface TrackedSource extends AsyncIterable<Uint8Array> {
	readonly probe: SourceProbe;
}

/**
 * Sources are hand-written objects rather than generator functions so the suite can count
 * `next` calls exactly and see `return` run at the moment the store calls it — a generator
 * would hide both behind the runtime's own iterator.
 */
function trackedSource(
	next: (probe: SourceProbe) => Promise<IteratorResult<Uint8Array>>,
): TrackedSource {
	const probe: SourceProbe = { iteratorCalls: 0, nextCalls: 0, returnCalled: false };
	const iterator: AsyncIterator<Uint8Array> = {
		next: () => {
			probe.nextCalls++;
			return next(probe);
		},
		return: async () => {
			probe.returnCalled = true;
			return { done: true, value: undefined };
		},
	};
	return {
		probe,
		[Symbol.asyncIterator]: () => {
			probe.iteratorCalls++;
			return iterator;
		},
	};
}

const DONE: IteratorResult<Uint8Array> = { done: true, value: undefined };

/**
 * Chunk sizes covering `size` bytes: an empty chunk first, a repeating cycle of odd sizes with
 * an empty chunk inside it, and an empty chunk last. A store that treats an empty chunk as
 * end-of-stream, or that folds a chunk's length into its reference, fails at one of the three.
 */
function planChunkLengths(size: number): number[] {
	const cycle = [1, 7, 0, 4096, 13, 2, 0, 1021];
	const lengths: number[] = [0];
	let remaining = size;
	for (let i = 0; remaining > 0; i++) {
		const take = Math.min(cycle[i % cycle.length], remaining);
		lengths.push(take);
		remaining -= take;
	}
	lengths.push(0);
	return lengths;
}

function longest(lengths: readonly number[]): number {
	let max = 1;
	for (const length of lengths) if (length > max) max = length;
	return max;
}

/**
 * Yields `content` through ONE buffer that every chunk is a view of, refilled on each `next`.
 * This is the commonest shape of a real source (a file read into a reused frame), and a store
 * that keeps a chunk object instead of copying it stores whatever the buffer held last [P1].
 */
function bufferReusingSource(content: Uint8Array): TrackedSource {
	const lengths = planChunkLengths(content.length);
	const buffer = new Uint8Array(longest(lengths));
	let at = 0;
	let index = 0;
	return trackedSource(async () => {
		if (index >= lengths.length) return DONE;
		const length = lengths[index++];
		buffer.set(content.subarray(at, at + length));
		at += length;
		return { done: false, value: buffer.subarray(0, length) };
	});
}

/** Yields `content` in fixed-size chunks, each a view of `content` itself. */
function chunkedSource(content: Uint8Array, chunkBytes: number): TrackedSource {
	let at = 0;
	return trackedSource(async () => {
		if (at >= content.length) return DONE;
		const stop = Math.min(at + chunkBytes, content.length);
		const chunk = content.subarray(at, stop);
		at = stop;
		return { done: false, value: chunk };
	});
}

/** Yields nothing at all, or `emptyChunks` empty chunks and then nothing. */
function emptySource(emptyChunks: number): TrackedSource {
	let remaining = emptyChunks;
	return trackedSource(async () => {
		if (remaining-- <= 0) return DONE;
		return { done: false, value: new Uint8Array(0) };
	});
}

/** Rejects with `error` — the same object every time — on its third `next`. */
function failingSource(content: Uint8Array, error: Error): TrackedSource {
	const chunkBytes = Math.max(1, Math.ceil(content.length / 8));
	let at = 0;
	return trackedSource(async probe => {
		if (probe.nextCalls === FAILING_SOURCE_FAILS_AT) throw error;
		const stop = Math.min(at + chunkBytes, content.length);
		const chunk = content.subarray(at, stop);
		at = stop;
		return { done: false, value: chunk };
	});
}

const FAILING_SOURCE_FAILS_AT = 3;

/** Offers `ABORTING_SOURCE_CHUNKS` chunks, aborting `controller` while producing the third. */
function abortingSource(content: Uint8Array, controller: AbortController): TrackedSource {
	const chunkBytes = Math.max(1, Math.ceil(content.length / ABORTING_SOURCE_CHUNKS));
	let at = 0;
	return trackedSource(async probe => {
		if (probe.nextCalls > ABORTING_SOURCE_CHUNKS) return DONE;
		if (probe.nextCalls === 3) controller.abort();
		const stop = Math.min(at + chunkBytes, content.length);
		const chunk = content.subarray(at, stop);
		at = stop;
		return { done: false, value: chunk };
	});
}

const ABORTING_SOURCE_CHUNKS = 64;

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

/** A failed case: the codes it is about, and what happened. Thrown by every assertion below. */
class CaseFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ContentStoreConformanceFailure';
		Object.setPrototypeOf(this, CaseFailure.prototype);
	}
}

function fail(codes: string, detail: string): never {
	throw new CaseFailure(`${detail} [${codes}]`);
}

function describeError(e: unknown): string {
	if (!(e instanceof Error)) return `a non-Error value (${String(e)})`;
	const code = (e as { code?: unknown }).code;
	const codePart = typeof code === 'number' ? ` (code ${code})` : '';
	return `${e.name}${codePart}: ${e.message}`;
}

function errorName(e: unknown): string {
	return e instanceof Error ? e.name : '';
}

/**
 * Errors are recognised by `name` and `code`, never by `instanceof`: a module author's test
 * process may hold two copies of the engine package, and `docs/errors.md` already tells callers
 * to match on the class or its `name`.
 */
function isUnavailable(e: unknown): boolean {
	if (errorName(e) !== ContentUnavailableError.name) return false;
	const locality = (e as { locality?: unknown }).locality;
	return locality === 'partial' || locality === 'elsewhere' || locality === 'unknown';
}

function isCorrupt(e: unknown): boolean {
	return errorName(e) === ContentCorruptError.name;
}

function isMisuse(e: unknown): boolean {
	return errorName(e) === MisuseError.name;
}

function isNotAReference(e: unknown): boolean {
	return e instanceof Error && (e as { code?: unknown }).code === StatusCode.MISMATCH;
}

function expectBytes(actual: Uint8Array, expected: Uint8Array, codes: string, what: string): void {
	if (actual.length !== expected.length) {
		fail(codes, `${what}: expected ${expected.length} bytes, got ${actual.length}`);
	}
	for (let i = 0; i < actual.length; i++) {
		if (actual[i] !== expected[i]) {
			fail(codes, `${what}: byte ${i} of ${actual.length} is ${actual[i]}, expected ${expected[i]}`);
		}
	}
}

function expectEqual<T>(actual: T, expected: T, codes: string, what: string): void {
	if (actual !== expected) {
		fail(codes, `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

/** Awaits `work`, which must reject with an error `accept` recognises; returns that error. */
async function expectRejects(
	work: Promise<unknown>,
	accept: (e: unknown) => boolean,
	codes: string,
	what: string,
	expectation: string,
): Promise<unknown> {
	let error: unknown;
	let resolved = false;
	try {
		await work;
		resolved = true;
	} catch (e) {
		error = e;
	}
	if (resolved) fail(codes, `${what} resolved; expected it to reject with ${expectation}`);
	if (!accept(error)) fail(codes, `${what} rejected with ${describeError(error)}; expected ${expectation}`);
	return error;
}

// ---------------------------------------------------------------------------
// Driving a read
// ---------------------------------------------------------------------------

/**
 * Starts a read and returns its iterator, failing the case if the `read` CALL throws. [D1]
 * makes the call itself infallible — declaring `read` as an `async function*` is what satisfies
 * it — so a throw here is a finding in its own right and not a symptom of whatever the case was
 * really checking.
 */
function startRead(
	store: ContentStore,
	ref: string,
	options: ContentReadOptions | undefined,
	what: string,
): AsyncIterator<Uint8Array> {
	try {
		return store.read(ref, options)[Symbol.asyncIterator]();
	} catch (e) {
		return fail('D1', `${what}: the read() call itself threw ${describeError(e)}. Every failure, a bad argument included, must arrive through the iterator — declare read as an 'async function*' so nothing in its body runs before the first next()`);
	}
}

/**
 * `iterator.next()` as a promise, even when a hand-written non-async `next` throws
 * synchronously — the cases below judge the rejection, so a synchronous throw has to reach
 * them as one rather than escaping as an unclassified error.
 */
function nextOf(iterator: AsyncIterator<Uint8Array>): Promise<IteratorResult<Uint8Array>> {
	try {
		return Promise.resolve(iterator.next());
	} catch (e) {
		return Promise.reject(e);
	}
}

/**
 * Drains a read, copying every chunk as it arrives.
 *
 * The copy matters: a store may yield a view of memory it keeps, and [D5] is checked by exactly
 * one case (`read: yielded chunks are final`). Without the copy a store that reuses its read
 * buffer would fail every reading case with a confusing byte mismatch instead of the one case
 * that is about it.
 */
async function drainRead(
	iterator: AsyncIterator<Uint8Array>,
	codes: string,
	what: string,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const step = await iterator.next();
		if (step.done) break;
		if (step.value.length === 0) {
			fail(codes, `${what}: yielded an empty chunk after ${total} bytes; a read yields no empty chunk [D4]`);
		}
		chunks.push(copyOf(step.value));
		total += step.value.length;
	}
	return concatChunks(chunks, total);
}

/** The whole of one read, copied. */
function readAll(
	store: ContentStore,
	ref: string,
	options: ContentReadOptions | undefined,
	codes: string,
	what: string,
): Promise<Uint8Array> {
	return drainRead(startRead(store, ref, options, what), codes, what);
}

/**
 * A read that must end with a particular failure, having yielded nothing past the fault.
 *
 * NOTE: like every assertion here, a failure abandons the iterator without calling its
 * `return()`, so a failing run can leave one read's resources held per failed case until
 * `dispose` runs. Acceptable while `dispose` is the documented teardown; if a store is ever
 * observed exhausting handles during a failing run, wrap each case's iterators and return them
 * in `runCase`'s teardown.
 */
async function expectReadFails(
	store: ContentStore,
	ref: string,
	options: ContentReadOptions | undefined,
	accept: (e: unknown) => boolean,
	codes: string,
	what: string,
	expectation: string,
): Promise<{ yielded: Uint8Array; error: unknown }> {
	const iterator = startRead(store, ref, options, what);
	const chunks: Uint8Array[] = [];
	let total = 0;
	let error: unknown;
	let ended = false;
	try {
		for (;;) {
			const step = await iterator.next();
			if (step.done) { ended = true; break; }
			chunks.push(copyOf(step.value));
			total += step.value.length;
		}
	} catch (e) {
		error = e;
	}
	if (ended) {
		fail(codes, `${what}: the read completed after ${total} bytes; expected it to end with ${expectation}`);
	}
	if (!accept(error)) {
		fail(codes, `${what}: the read ended with ${describeError(error)}; expected ${expectation}`);
	}
	return { yielded: concatChunks(chunks, total), error };
}

/** A read that must yield nothing and complete, with no error. */
async function expectReadEmpty(
	store: ContentStore,
	ref: string,
	options: ContentReadOptions | undefined,
	codes: string,
	what: string,
): Promise<void> {
	const bytes = await readAll(store, ref, options, codes, what);
	if (bytes.length !== 0) {
		fail(codes, `${what}: yielded ${bytes.length} bytes; expected it to yield nothing and complete`);
	}
}

/** Stores `content` whole and returns its reference. Used by cases that are not about `put`. */
async function putAll(store: ContentStore, content: Uint8Array, chunkBytes = 4096): Promise<string> {
	const result = await store.put(chunkedSource(content, chunkBytes));
	expectEqual(result.size, content.length, 'P3', 'put of the case\'s content reported the wrong size');
	return result.ref;
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

interface CaseContext {
	readonly subject: ContentStoreUnderTest;
	readonly store: ContentStore;
	/** This case's content seed. No other case generates bytes equal to this case's. */
	readonly seed: number;
	readonly largeContentBytes: number;
}

/** A case either returns (passed), returns a skip reason, or throws a {@link CaseFailure}. */
type CaseBody = (c: CaseContext) => Promise<string | undefined>;

interface ConformanceCase {
	readonly name: string;
	readonly codes: string;
	readonly run: CaseBody;
}

function missingHook(hook: string, needed: string): string {
	return `the store under test supplied no '${hook}' hook, which this case needs to ${needed}`;
}

// --- put -------------------------------------------------------------------

async function putRoundTrips(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const source = bufferReusingSource(content);
	const result = await c.store.put(source);
	expectEqual(result.size, content.length, 'P3', 'put reported the wrong byte count');
	expectEqual(source.probe.iteratorCalls, 1, 'P1', 'put asked the source for an iterator more than once');
	const read = await readAll(c.store, result.ref, undefined, 'P1, P3', 'a whole read of content stored from a buffer-reusing source');
	expectBytes(read, content, 'P1, P3', 'a whole read of content stored from a buffer-reusing source');
	return undefined;
}

async function putEmptyContent(c: CaseContext): Promise<undefined> {
	const fromNothing = await c.store.put(emptySource(0));
	const fromEmptyChunks = await c.store.put(emptySource(3));
	expectEqual(fromNothing.size, 0, 'P3', 'put of a source with no chunks reported a non-zero size');
	expectEqual(fromEmptyChunks.size, 0, 'P3', 'put of a source of only empty chunks reported a non-zero size');
	expectEqual(fromEmptyChunks.ref, fromNothing.ref, 'P3, P4', 'put of no chunks and put of only empty chunks gave different references for the same zero bytes');
	const stat = await c.store.stat(fromNothing.ref);
	expectEqual(stat.locality, 'here', 'P3', 'stat of zero-byte content just stored');
	expectEqual(stat.size, 0, 'P3', 'stat of zero-byte content reported the wrong size');
	await expectReadEmpty(c.store, fromNothing.ref, undefined, 'P3', 'a read of zero-byte content');
	return undefined;
}

async function putEqualBytesEqualReferences(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 4133);
	const whole = await c.store.put(chunkedSource(content, content.length));
	const thirteens = await c.store.put(chunkedSource(content, 13));
	const singles = await c.store.put(chunkedSource(content, 1));
	expectEqual(thirteens.ref, whole.ref, 'P4', 'the same bytes in 13-byte chunks and in one chunk gave different references');
	expectEqual(singles.ref, whole.ref, 'P4', 'the same bytes in 1-byte chunks and in one chunk gave different references');
	return undefined;
}

async function putDifferentBytesDifferentReferences(c: CaseContext): Promise<undefined> {
	const base = generateContent(c.seed, 97);
	const firstChanged = base.slice();
	firstChanged[0] = (firstChanged[0] + 1) & 0xFF;
	const lastChanged = base.slice();
	lastChanged[base.length - 1] = (lastChanged[base.length - 1] + 1) & 0xFF;
	const truncated = base.slice(0, base.length - 1);
	const extended = concatChunks([base, new Uint8Array(1)], base.length + 1);

	const variants: readonly { what: string; bytes: Uint8Array }[] = [
		{ what: 'the content', bytes: base },
		{ what: 'its first byte changed', bytes: firstChanged },
		{ what: 'its last byte changed', bytes: lastChanged },
		{ what: 'its last byte removed', bytes: truncated },
		{ what: 'one zero byte appended', bytes: extended },
		{ what: 'no bytes at all', bytes: new Uint8Array(0) },
	];
	const seen = new Map<string, string>();
	for (const variant of variants) {
		const { ref } = await c.store.put(chunkedSource(variant.bytes, 64));
		const clash = seen.get(ref);
		if (clash !== undefined) {
			fail('P4', `${variant.what} (${variant.bytes.length} bytes) and ${clash} got the same reference '${ref}'; different bytes must give different references`);
		}
		seen.set(ref, variant.what);
	}
	return undefined;
}

async function putTwoAtOnce(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 8191);
	const [first, second] = await Promise.all([
		c.store.put(chunkedSource(content, 512)),
		c.store.put(chunkedSource(content, 97)),
	]);
	expectEqual(second.ref, first.ref, 'P4', 'two concurrent puts of equal bytes gave different references');
	const read = await readAll(c.store, first.ref, undefined, 'P4', 'a whole read after two concurrent puts of the same bytes');
	expectBytes(read, content, 'P4', 'a whole read after two concurrent puts of the same bytes');
	return undefined;
}

async function putSourceFailureIsPassedOn(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 65536);
	const sentinel = new Error('content-store conformance: the source failed deliberately');
	const source = failingSource(content, sentinel);
	const thrown = await expectRejects(
		c.store.put(source),
		() => true,
		'P5',
		'put from a source whose next() rejects',
		'the source\'s own error object, unchanged',
	);
	if (thrown !== sentinel) {
		fail('P5', `put rejected with ${describeError(thrown)}, which is not the object the source threw; the source's error must arrive unchanged`);
	}
	// NOTE: this insists the store made EXACTLY the calls the source answered, which also
	// refuses a store that prefetches one chunk ahead. That is deliberate: prefetching holds a
	// chunk object past the request for the next one, which [P1] forbids, so the stricter bound
	// is the contract's and not this suite's. Revisit only if [P1] is ever relaxed to permit a
	// bounded read-ahead — in which case this becomes `nextCalls <= FAILING_SOURCE_FAILS_AT + k`.
	if (source.probe.nextCalls !== FAILING_SOURCE_FAILS_AT) {
		fail('P5', `the source rejected on next() call ${FAILING_SOURCE_FAILS_AT}, but the store made ${source.probe.nextCalls}; a put stops pulling the source at the failure (a store that pulls more than one chunk ahead also holds a chunk past the request for the next one, which [P1] forbids)`);
	}

	const after = await c.store.put(chunkedSource(content, 4096));
	const read = await readAll(c.store, after.ref, undefined, 'P5', 'a whole read of content stored after a failed put');
	expectBytes(read, content, 'P5', 'a whole read of content stored after a failed put');
	return undefined;
}

async function putAbortReleasesSource(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 65536);
	const controller = new AbortController();
	const source = abortingSource(content, controller);
	await expectRejects(
		c.store.put(source, { signal: controller.signal }),
		isAbortError,
		'P5',
		'put from a source that aborts the signal mid-stream',
		'an error for which isAbortError is true',
	);
	if (!source.probe.returnCalled) {
		fail('P5', `put rejected on abort without calling the source iterator's return(), so the source was never released (it was asked for ${source.probe.nextCalls} chunks)`);
	}
	if (source.probe.nextCalls >= ABORTING_SOURCE_CHUNKS) {
		fail('P5', `put kept pulling after the abort: the source offered ${ABORTING_SOURCE_CHUNKS} chunks and was asked for all ${source.probe.nextCalls}, so the abort did not stop the stream`);
	}

	const after = await c.store.put(chunkedSource(content, 4096));
	const read = await readAll(c.store, after.ref, undefined, 'P5', 'a whole read of content stored after an aborted put');
	expectBytes(read, content, 'P5', 'a whole read of content stored after an aborted put');
	return undefined;
}

async function putSignalAlreadyAborted(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 4096);
	const controller = new AbortController();
	controller.abort();
	const source = chunkedSource(content, 512);
	await expectRejects(
		c.store.put(source, { signal: controller.signal }),
		isAbortError,
		'P5',
		'put with a signal that had already aborted',
		'an error for which isAbortError is true',
	);
	if (source.probe.nextCalls > 0 && !source.probe.returnCalled) {
		fail('P5', `put pulled ${source.probe.nextCalls} chunk(s) from the source before noticing the already-aborted signal, then rejected without calling the source iterator's return()`);
	}
	return undefined;
}

// --- stat ------------------------------------------------------------------

async function statContentHeldHere(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 20011);
	const ref = await putAll(c.store, content);
	for (const probe of [undefined, true]) {
		const what = probe === undefined ? 'stat of content just stored' : 'stat of content just stored, with probe: true';
		const stat = await c.store.stat(ref, probe === undefined ? undefined : { probe });
		expectEqual(stat.ref, ref, 'S2', `${what} answered about a different reference`);
		expectEqual(stat.locality, 'here', 'S2', what);
		expectEqual(stat.size, content.length, 'S2', `${what} reported the wrong size`);
	}
	return undefined;
}

async function statMalformedReference(c: CaseContext): Promise<string | undefined> {
	const malformed = c.subject.malformedReference;
	if (malformed === undefined) return missingHook('malformedReference', 'name text this store\'s reference type rejects');
	await expectRejects(
		c.store.stat(malformed),
		isNotAReference,
		'S3',
		`stat of text that is not a reference ('${malformed}')`,
		`an error carrying StatusCode.MISMATCH (${StatusCode.MISMATCH})`,
	);
	return undefined;
}

async function statReferenceNotHeld(c: CaseContext): Promise<string | undefined> {
	const unheld = c.subject.unheldReference;
	if (unheld === undefined) return missingHook('unheldReference', 'name a well-formed reference this store does not hold');
	const stat = await c.store.stat(unheld);
	expectEqual(stat.ref, unheld, 'S2, U1', 'stat of a well-formed reference this store does not hold answered about a different reference');
	if (stat.locality === 'here') {
		fail('S2, U1', `stat of a reference this store does not hold answered locality 'here'; content this machine knows nothing about is 'unknown'`);
	}
	return undefined;
}

// --- read ------------------------------------------------------------------

/** The ranges `read: ranges` walks, given the content's size. */
function rangeCases(size: number): readonly { what: string; options: ContentReadOptions }[] {
	const half = Math.floor(size / 2);
	return [
		{ what: 'no options', options: {} },
		{ what: 'offset 1', options: { offset: 1 } },
		{ what: 'offset 4095, length 3', options: { offset: 4095, length: 3 } },
		// The two ranges around the midpoint cross a chunk boundary in any store whose chunk
		// size is a power of two no larger than half the content.
		{ what: 'offset half-1, length 2', options: { offset: half - 1, length: 2 } },
		{ what: 'offset half-1, length a quarter', options: { offset: half - 1, length: Math.floor(half / 2) + 3 } },
		{ what: 'the last byte', options: { offset: size - 1 } },
		{ what: 'a length running past the end', options: { offset: size - 10, length: 100 } },
		{ what: 'offset at the size', options: { offset: size } },
		{ what: 'offset past the size', options: { offset: size + 5, length: 3 } },
		{ what: 'length 0', options: { length: 0 } },
	];
}

async function readRanges(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);
	for (const range of rangeCases(content.length)) {
		const what = `a read of ${range.what}`;
		const { start, end } = clipContentRange(resolveContentReadRange(range.options), content.length);
		const bytes = await readAll(c.store, ref, range.options, 'D3, D4', what);
		expectBytes(bytes, content.subarray(start, end), 'D3, D4', `${what} (clipContentRange selects bytes [${start}, ${end}))`);
	}
	return undefined;
}

async function readChunksAreFinal(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);

	// Deliberately NOT copied: this is the one case that is about [D5].
	const kept: Uint8Array[] = [];
	const iterator = startRead(c.store, ref, undefined, 'a whole read whose chunks are kept');
	for (;;) {
		const step = await iterator.next();
		if (step.done) break;
		kept.push(step.value);
	}

	// Whatever the store might reuse, it has had every chance to reuse it by now.
	await readAll(c.store, ref, undefined, 'D5', 'a second whole read');
	await c.store.put(chunkedSource(generateContent(c.seed + 1, 32768), 4096));

	let at = 0;
	for (const [index, chunk] of kept.entries()) {
		expectBytes(chunk, content.subarray(at, at + chunk.length), 'D5', `chunk ${index} of an earlier read, kept while the store read and stored other content`);
		at += chunk.length;
	}
	expectEqual(at, content.length, 'D5', 'the kept chunks of a whole read do not add up to the content');
	return undefined;
}

/** Read options that `resolveContentReadRange` must refuse. */
function badReadOptions(): readonly { what: string; options: ContentReadOptions }[] {
	return [
		{ what: 'offset -1', options: { offset: -1 } },
		{ what: 'offset 1.5', options: { offset: 1.5 } },
		{ what: 'length -1', options: { length: -1 } },
		{ what: 'waitMs -1', options: { waitMs: -1 } },
		// `from` is checked by value, so only a cast can express the bad case a JavaScript host
		// would reach it with.
		{ what: "from 'nowhere'", options: { from: 'nowhere' as ContentReadOptions['from'] } },
	];
}

async function readBadOptions(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 4096);
	const ref = await putAll(c.store, content);
	for (const bad of badReadOptions()) {
		const what = `a read with ${bad.what}`;
		const iterator = startRead(c.store, ref, bad.options, what);
		await expectRejects(
			nextOf(iterator),
			isMisuse,
			'D1, D2',
			`the first next() of ${what}`,
			'a MisuseError from resolveContentReadRange',
		);
	}
	return undefined;
}

async function readOptionsBeforeReference(c: CaseContext): Promise<string | undefined> {
	const malformed = c.subject.malformedReference;
	if (malformed === undefined) return missingHook('malformedReference', 'name text this store\'s reference type rejects');

	const withBadOption = startRead(c.store, malformed, { offset: -1 }, 'a read of a malformed reference with a bad offset');
	await expectRejects(
		nextOf(withBadOption),
		isMisuse,
		'D2',
		'the first next() of a read of a malformed reference with offset -1',
		'a MisuseError — the options are checked before the reference\'s form',
	);

	const refOnly = startRead(c.store, malformed, undefined, 'a read of a malformed reference');
	await expectRejects(
		nextOf(refOnly),
		isNotAReference,
		'D2',
		'the first next() of a read of a malformed reference with no options',
		`an error carrying StatusCode.MISMATCH (${StatusCode.MISMATCH})`,
	);
	return undefined;
}

async function readTwoAtOnce(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);
	const half = Math.floor(content.length / 2);

	const legs = [
		{ what: 'the first half', options: { offset: 0, length: half } as ContentReadOptions, chunks: [] as Uint8Array[], total: 0, done: false },
		{ what: 'the rest', options: { offset: half } as ContentReadOptions, chunks: [] as Uint8Array[], total: 0, done: false },
	];
	const iterators = legs.map(leg => startRead(c.store, ref, leg.options, `a read of ${leg.what} running beside another read`));

	// Alternate one chunk at a time, so the two reads provably overlap.
	while (legs.some(leg => !leg.done)) {
		for (const [index, leg] of legs.entries()) {
			if (leg.done) continue;
			const step = await iterators[index].next();
			if (step.done) { leg.done = true; continue; }
			leg.chunks.push(copyOf(step.value));
			leg.total += step.value.length;
		}
	}

	for (const [index, leg] of legs.entries()) {
		const { start, end } = clipContentRange(resolveContentReadRange(leg.options), content.length);
		const what = `read ${index + 1} of two running at once (${leg.what})`;
		expectBytes(concatChunks(leg.chunks, leg.total), content.subarray(start, end), 'D7', what);
	}
	return undefined;
}

async function readConsumerStopsEarly(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);

	for (let attempt = 0; attempt < EARLY_STOPS; attempt++) {
		const iterator = startRead(c.store, ref, undefined, 'a read abandoned after one chunk');
		const first = await iterator.next();
		if (first.done) fail('D7', `a read of ${content.length} bytes yielded nothing on its first next()`);
		if (iterator.return !== undefined) {
			// `for await ... break` calls `return` for a consumer, so this is the ordinary
			// shape of stopping early. It must resolve: a store that never settles it hangs
			// every consumer that breaks out of a loop.
			await iterator.return();
		}
	}

	const read = await readAll(c.store, ref, undefined, 'D7', `a whole read after ${EARLY_STOPS} reads were abandoned after one chunk`);
	expectBytes(read, content, 'D7', `a whole read after ${EARLY_STOPS} reads were abandoned after one chunk`);
	return undefined;
}

const EARLY_STOPS = 50;

async function readSignalAlreadyAborted(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 8192);
	const ref = await putAll(c.store, content);
	const controller = new AbortController();
	controller.abort();
	const iterator = startRead(c.store, ref, { signal: controller.signal }, 'a read with a signal that had already aborted');
	await expectRejects(
		nextOf(iterator),
		isAbortError,
		'D6',
		'the first next() of a read with a signal that had already aborted',
		'an error for which isAbortError is true',
	);
	return undefined;
}

/**
 * [D6]'s abort clause mid-stream, which is the clause that makes a long read cancellable at
 * all: a store that consults `signal` only before its first chunk streams the rest regardless.
 *
 * The obligation is vacuous for a store that answers the whole content in one chunk — there is
 * then no moment between chunks to abort in — so the case asserts nothing in that case rather
 * than insisting on a chunk size the contract leaves to the store [D4].
 */
async function readSignalAbortsMidRead(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);
	const controller = new AbortController();
	const what = 'a read whose signal aborts after its first chunk';
	const iterator = startRead(c.store, ref, { signal: controller.signal }, what);

	const first = await iterator.next();
	if (first.done) fail('D6', `a read of ${content.length} bytes yielded nothing on its first next()`);
	if (first.value.length >= content.length) return undefined;

	controller.abort();
	await expectRejects(
		nextOf(iterator),
		isAbortError,
		'D6',
		`the next() after ${what}`,
		'an error for which isAbortError is true — a read consults its signal between chunks, not only before the first one',
	);
	return undefined;
}

async function readSingleMachineOptions(c: CaseContext): Promise<undefined> {
	const content = generateContent(c.seed, 12345);
	const ref = await putAll(c.store, content);
	const options: ContentReadOptions = { from: 'here', waitMs: 0 };
	const read = await readAll(c.store, ref, options, 'D8', "a read of content held here with from: 'here' and waitMs: 0");
	expectBytes(read, content, 'D8', "a read of content held here with from: 'here' and waitMs: 0");
	return undefined;
}

async function readReferenceNotHeld(c: CaseContext): Promise<string | undefined> {
	const unheld = c.subject.unheldReference;
	if (unheld === undefined) return missingHook('unheldReference', 'name a well-formed reference this store does not hold');

	const variants: readonly { what: string; options: ContentReadOptions | undefined }[] = [
		{ what: 'no options', options: undefined },
		{ what: "from: 'here'", options: { from: 'here' } },
		{ what: 'waitMs: 0', options: { waitMs: 0 } },
	];
	for (const variant of variants) {
		const what = `a read of a reference this store does not hold, with ${variant.what}`;
		const { yielded } = await expectReadFails(
			c.store, unheld, variant.options, isUnavailable, 'D6, U1', what,
			"a ContentUnavailableError whose locality is 'partial', 'elsewhere' or 'unknown'",
		);
		if (yielded.length !== 0) {
			fail('D6, U1', `${what} yielded ${yielded.length} bytes before failing; there are none to yield`);
		}
	}

	// [D3]: a length of 0 completes without consulting the content, so it does not matter that
	// the content is absent.
	await expectReadEmpty(c.store, unheld, { length: 0 }, 'D3', 'a length-0 read of a reference this store does not hold');
	return undefined;
}

async function readDamagedContent(c: CaseContext): Promise<string | undefined> {
	const damage = c.subject.damage;
	if (damage === undefined) return missingHook('damage', 'change a stored byte behind the store\'s back');

	const content = generateContent(c.seed, c.largeContentBytes);
	const ref = await putAll(c.store, content);
	// In the second half, so a store that verifies as it streams has already yielded bytes.
	const at = Math.floor(content.length / 2) + 7;
	await damage(ref, at);

	// The second read only has to keep refusing. A store that quarantines content the moment a
	// read finds it corrupt answers ContentUnavailableError from then on, and [D6] names no
	// obligation for the content to stay corrupt rather than become absent — so insisting on a
	// second ContentCorruptError would reject a conformant store.
	const attempts: readonly { what: string; accept: (e: unknown) => boolean; expectation: string }[] = [
		{ what: 'a whole read of damaged content', accept: isCorrupt, expectation: 'a ContentCorruptError' },
		{
			what: 'a second whole read of the same damaged content',
			accept: e => isCorrupt(e) || isUnavailable(e),
			expectation: 'a ContentCorruptError, or a ContentUnavailableError if the store quarantined the content',
		},
	];
	for (const { what: attempt, accept, expectation } of attempts) {
		const { yielded } = await expectReadFails(
			c.store, ref, undefined, accept, 'D6', attempt,
			expectation,
		);
		if (yielded.length > at) {
			fail('D6', `${attempt} yielded ${yielded.length} bytes, past the damaged byte at ${at}; a read yields nothing past the fault`);
		}
		expectBytes(yielded, content.subarray(0, yielded.length), 'D6', `the bytes ${attempt} yielded before failing`);
	}
	return undefined;
}

async function readAfterRestart(c: CaseContext): Promise<string | undefined> {
	const reopen = c.subject.reopen;
	if (reopen === undefined) return missingHook('reopen', 'open a second store over the same storage');

	const content = generateContent(c.seed, 24691);
	const ref = await putAll(c.store, content);
	const reopened = await reopen();
	const stat = await reopened.stat(ref);
	expectEqual(stat.locality, 'here', 'P3', 'stat of content stored before the store was reopened');
	const read = await readAll(reopened, ref, undefined, 'P3', 'a whole read from a store reopened over the same storage');
	expectBytes(read, content, 'P3', 'a whole read from a store reopened over the same storage');
	return undefined;
}

// --- how long content is kept ----------------------------------------------

/** Asserts the content is still held here and still reads back whole. */
async function expectStillHeld(
	store: ContentStore,
	ref: string,
	content: Uint8Array,
	codes: string,
	what: string,
): Promise<void> {
	const stat = await store.stat(ref);
	expectEqual(stat.locality, 'here', codes, `stat ${what}`);
	const read = await readAll(store, ref, undefined, codes, `a whole read ${what}`);
	expectBytes(read, content, codes, `a whole read ${what}`);
}

/** Asserts the content is gone: not here, and a read says so rather than returning bytes. */
async function expectReclaimed(
	store: ContentStore,
	ref: string,
	codes: string,
	what: string,
): Promise<void> {
	const stat = await store.stat(ref);
	if (stat.locality === 'here') {
		fail(codes, `stat ${what} still answers locality 'here'; the content should have been reclaimed`);
	}
	await expectReadFails(
		store, ref, undefined, isUnavailable, codes, `a whole read ${what}`,
		'a ContentUnavailableError',
	);
}

const LIFETIME_HOOK = 'lifetime';

async function lifetimeKeptInsideHoldingPeriod(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const content = generateContent(c.seed, 16384);
	const ref = await putAll(c.store, content);
	await lifetime.reclaim();
	await expectStillHeld(c.store, ref, content, 'L1', 'of content reclamation ran over inside its holding period');
	return undefined;
}

async function lifetimeKeptWhileReferenced(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const content = generateContent(c.seed, 16384);
	const ref = await putAll(c.store, content);
	await lifetime.addReference(ref);
	await lifetime.expireHolding();
	await lifetime.reclaim();
	await expectStillHeld(c.store, ref, content, 'L1', 'of content a committed row references, past its holding period');
	return undefined;
}

async function lifetimeUnreferencedIsReclaimed(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const ref = await putAll(c.store, generateContent(c.seed, 16384));
	await lifetime.expireHolding();
	await lifetime.reclaim();
	await expectReclaimed(c.store, ref, 'L2, U1', 'of content no committed row references, past its holding period');
	return undefined;
}

async function lifetimeReclaimedAfterLastReference(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const ref = await putAll(c.store, generateContent(c.seed, 16384));
	await lifetime.addReference(ref);
	await lifetime.expireHolding();
	await lifetime.removeReference(ref);
	// A second expiry, because the contract lets a store grant a fresh holding period when the
	// last reference goes — it promises no further delay, not none.
	await lifetime.expireHolding();
	await lifetime.reclaim();
	await expectReclaimed(c.store, ref, 'L2', 'of content whose last referencing row was removed');
	return undefined;
}

async function lifetimeRepeatedPutRestartsPeriod(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const content = generateContent(c.seed, 16384);
	const ref = await putAll(c.store, content);
	await lifetime.expireHolding();
	const again = await c.store.put(chunkedSource(content, 1024));
	expectEqual(again.ref, ref, 'P6', 'a second put of the same bytes gave a different reference');
	await lifetime.reclaim();
	await expectStillHeld(c.store, ref, content, 'P6', 'of content whose holding period a second put restarted');
	return undefined;
}

async function lifetimeStoredAgainAfterReclaim(c: CaseContext): Promise<string | undefined> {
	const lifetime = c.subject.lifetime;
	if (lifetime === undefined) return missingHook(LIFETIME_HOOK, 'drive reclamation and the holding period');
	const content = generateContent(c.seed, 16384);
	const first = await putAll(c.store, content);
	await lifetime.expireHolding();
	await lifetime.reclaim();
	await expectReclaimed(c.store, first, 'P4, P6', 'of reclaimed content, before it was stored again');

	// This is the remedy the contract gives a host whose transaction stayed open longer than
	// the holding period between the put and the commit.
	const second = await c.store.put(chunkedSource(content, 1024));
	expectEqual(second.ref, first, 'P4, P6', 'storing the same bytes again after they were reclaimed gave a different reference');
	await expectStillHeld(c.store, first, content, 'P4, P6', 'of content stored again after it was reclaimed');
	return undefined;
}

// --- transactions ----------------------------------------------------------

async function transactionRollbackKeepsPut(c: CaseContext): Promise<string | undefined> {
	const transaction = c.subject.transaction;
	if (transaction === undefined) return missingHook('transaction', 'open and roll back a transaction on the store\'s database');

	const content = generateContent(c.seed, 20480);
	await transaction.begin();
	let ref: string;
	try {
		ref = await putAll(c.store, content);
	} finally {
		await transaction.rollback();
	}
	await expectStillHeld(c.store, ref, content, 'T1', 'of content stored inside a transaction that was then rolled back');

	// The other direction: reading and stat'ing while a transaction is open must work, since a
	// host reads content for each row of a loop it is already inside.
	await transaction.begin();
	try {
		const stat = await c.store.stat(ref);
		expectEqual(stat.locality, 'here', 'T1', 'stat of held content, called while a transaction was open');
		const read = await readAll(c.store, ref, undefined, 'T1', 'a whole read called while a transaction was open');
		expectBytes(read, content, 'T1', 'a whole read called while a transaction was open');
	} finally {
		await transaction.rollback();
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// The case list
// ---------------------------------------------------------------------------

const CASES: readonly ConformanceCase[] = [
	{ name: 'put: buffer-reusing source round-trips', codes: 'P1, P3', run: putRoundTrips },
	{ name: 'put: empty content', codes: 'P3', run: putEmptyContent },
	{ name: 'put: equal bytes give equal references', codes: 'P4', run: putEqualBytesEqualReferences },
	{ name: 'put: different bytes give different references', codes: 'P4', run: putDifferentBytesDifferentReferences },
	{ name: 'put: two at once of the same bytes', codes: 'P4', run: putTwoAtOnce },
	{ name: 'put: source failure is passed on', codes: 'P5', run: putSourceFailureIsPassedOn },
	{ name: 'put: abort stops and releases the source', codes: 'P5', run: putAbortReleasesSource },
	{ name: 'put: signal already aborted', codes: 'P5', run: putSignalAlreadyAborted },
	{ name: 'stat: content held here', codes: 'S2', run: statContentHeldHere },
	{ name: 'stat: malformed reference', codes: 'S3', run: statMalformedReference },
	{ name: 'stat: reference not held', codes: 'S2, U1', run: statReferenceNotHeld },
	{ name: 'read: ranges', codes: 'D3, D4', run: readRanges },
	{ name: 'read: yielded chunks are final', codes: 'D5', run: readChunksAreFinal },
	{ name: 'read: bad options arrive through the iterator', codes: 'D1, D2', run: readBadOptions },
	{ name: 'read: options are checked before the reference', codes: 'D2', run: readOptionsBeforeReference },
	{ name: 'read: two at once', codes: 'D7', run: readTwoAtOnce },
	{ name: 'read: a consumer that stops early', codes: 'D7', run: readConsumerStopsEarly },
	{ name: 'read: signal already aborted', codes: 'D6', run: readSignalAlreadyAborted },
	{ name: 'read: the signal aborts mid-read', codes: 'D6', run: readSignalAbortsMidRead },
	{ name: 'read: single-machine options on held content', codes: 'D8', run: readSingleMachineOptions },
	{ name: 'read: reference not held', codes: 'D6, U1', run: readReferenceNotHeld },
	{ name: 'read: damaged content', codes: 'D6', run: readDamagedContent },
	{ name: 'read: after a restart', codes: 'P3', run: readAfterRestart },
	{ name: 'lifetime: kept through reclamation inside the holding period', codes: 'L1', run: lifetimeKeptInsideHoldingPeriod },
	{ name: 'lifetime: kept while a committed row references it', codes: 'L1', run: lifetimeKeptWhileReferenced },
	{ name: 'lifetime: unreferenced content is reclaimed', codes: 'L2, U1', run: lifetimeUnreferencedIsReclaimed },
	{ name: 'lifetime: reclaimed after the last reference is removed', codes: 'L2', run: lifetimeReclaimedAfterLastReference },
	{ name: 'lifetime: a repeated put starts the holding period again', codes: 'P6', run: lifetimeRepeatedPutRestartsPeriod },
	{ name: 'lifetime: content can be stored again after it was reclaimed', codes: 'P4, P6', run: lifetimeStoredAgainAfterReclaim },
	{ name: 'transaction: a rollback does not undo a put', codes: 'T1', run: transactionRollbackKeepsPut },
];

/**
 * Seeds are spaced so that a case which perturbs individual bytes of its content (as
 * `put: different bytes give different references` does) still cannot collide with a
 * neighbouring case's seed stamp. See {@link contentByte}.
 */
const SEED_SPACING = 1000;

const DEFAULT_LARGE_CONTENT_BYTES = 1048576;
const MINIMUM_LARGE_CONTENT_BYTES = 4096;

/**
 * Runs every case against stores from `options.createStore`. Resolves when none failed.
 * Otherwise throws one Error whose message lists every failed case on its own line, as
 * `[codes] case name: what was expected and what happened`.
 *
 * @throws Error on invalid options, before any case runs.
 */
export async function runContentStoreConformance(
	options: ContentStoreConformanceOptions,
): Promise<ContentStoreConformanceResult> {
	const largeContentBytes = options.largeContentBytes ?? DEFAULT_LARGE_CONTENT_BYTES;
	if (!Number.isInteger(largeContentBytes) || largeContentBytes < MINIMUM_LARGE_CONTENT_BYTES) {
		throw new Error(`content-store conformance: largeContentBytes must be an integer >= ${MINIMUM_LARGE_CONTENT_BYTES}, got ${largeContentBytes}`);
	}

	const passed: string[] = [];
	const skipped: { name: string; reason: string }[] = [];
	const failures: string[] = [];

	for (const [index, conformanceCase] of CASES.entries()) {
		const outcome = await runCase(conformanceCase, options, {
			seed: (index + 1) * SEED_SPACING,
			largeContentBytes,
		});
		if (outcome.failure !== undefined) failures.push(`[${conformanceCase.codes}] ${conformanceCase.name}: ${outcome.failure}`);
		else if (outcome.skipReason !== undefined) skipped.push({ name: conformanceCase.name, reason: outcome.skipReason });
		else passed.push(conformanceCase.name);
	}

	if (failures.length > 0) {
		throw new Error(
			`content-store conformance: ${failures.length} of ${CASES.length} cases failed. Each line names the guarantees it is about — see docs/module-content-store.md § What a store guarantees.\n${failures.join('\n')}`,
		);
	}
	return { passed, skipped };
}

interface CaseOutcome {
	failure?: string;
	skipReason?: string;
}

/**
 * One case against its own store. A `dispose` failure is the case's failure too — a store that
 * cannot be torn down is a finding, and swallowing it would leave the next case's store to
 * inherit the mess silently.
 */
async function runCase(
	conformanceCase: ConformanceCase,
	options: ContentStoreConformanceOptions,
	context: { seed: number; largeContentBytes: number },
): Promise<CaseOutcome> {
	let subject: ContentStoreUnderTest;
	try {
		subject = await options.createStore();
	} catch (e) {
		return { failure: `createStore() failed: ${describeError(e)}` };
	}

	const outcome: CaseOutcome = {};
	try {
		outcome.skipReason = await conformanceCase.run({
			subject,
			store: subject.store,
			seed: context.seed,
			largeContentBytes: context.largeContentBytes,
		});
	} catch (e) {
		outcome.failure = e instanceof CaseFailure ? e.message : `threw ${describeError(e)}`;
	}

	try {
		await subject.dispose?.();
	} catch (e) {
		const note = `disposing the store afterwards failed: ${describeError(e)}`;
		outcome.failure = outcome.failure === undefined ? note : `${outcome.failure}; ${note}`;
	}
	return outcome;
}
