description: A storage module that keeps large content, such as photos, outside its table rows has a written list of promises to keep about storing, reading and discarding that content, and today nothing checks them. Give module authors a test suite they can run against their own implementation, in any test framework, that reports which promises it breaks.
prereq: content-store-contract-and-table-routing, status-code-for-content-not-held-on-this-machine
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/test-support/content-store-conformance.ts   # NEW: the suite
  - packages/quereus/src/vtab/test-support/committed-read-conformance.ts  # read only: the existing kit whose conventions this one follows
  - packages/quereus/src/index.ts                                         # export it in the "Module-author test support" block (l.72-82)
  - packages/quereus/src/vtab/content-store.ts                            # read only: ContentStore and the two range helpers the suite relies on
  - packages/quereus/test/vtab/_reference-content-store.ts                # NEW: an in-memory store that meets the contract, with switchable faults
  - packages/quereus/test/core/content-store-conformance.spec.ts          # NEW: the three tests below
  - packages/quereus/test/core/committed-read-conformance.spec.ts         # read only: the existing spec this one is modelled on
  - docs/module-content-store.md                                          # new section "Checking a store: the conformance suite"
difficulty: hard
----

# A conformance suite for content stores

## Context

`content-store-contract-and-table-routing` defines `ContentStore`: the object a storage module provides so a host program can keep large content (a photo, a video) outside a table's rows and read it back by a short text *reference*. That ticket's § What a store guarantees lists what every implementation owes, each item with a code (`P1`…`P6` for `put`, `S1`…`S3` for `stat`, `D1`…`D8` for `read`, `L1`…`L3` for how long content is kept, `T1` for transactions, `U1` for references the store does not hold). The same list is § What a store guarantees of `docs/module-content-store.md`.

This ticket turns the checkable part of that list into code a module author runs, and states which items stay written obligations because code outside the store cannot observe them. Optimystic (a storage module outside this repository) will be the first outside user; the memory-table store planned in `content-store-for-memory-tables` will be the first inside one.

`status-code-for-content-not-held-on-this-machine` adds `ContentUnavailableError`, the error for content that is not on this machine. The suite asserts that class, so it is a prerequisite.

## Conventions followed

The engine already ships one test kit for module authors: `runCommittedReadConformance` in `packages/quereus/src/vtab/test-support/committed-read-conformance.ts`. This suite follows it:

- It lives in `packages/quereus/src/vtab/test-support/` and is exported from the package's main entry, in the block of `packages/quereus/src/index.ts` headed "Module-author test support" (l.72-82). The package has no subpath for test kits and this ticket adds none. Nothing in the engine imports the file.
- It is independent of any test framework: no assertion library, no `describe` or `it`. It throws an `Error` on failure and returns a result object on success, so it runs under Mocha, Vitest or a plain script.
- A part that cannot run is reported as skipped with the reason, never passed silently.
- The repository's own spec runs it against an implementation that should pass and against deliberately faulty ones that must fail (the existing example is `packages/quereus/test/core/committed-read-conformance.spec.ts` with `packages/quereus/test/vtab/_conformance-stub-modules.ts`). A suite that has never rejected anything proves nothing.

One difference from the existing kit: it stops at its first failure, and this one runs every case and reports all failures together. The cases here are independent (each gets its own store), and a store author with five faults should see five.

## Design

### Platform limits

The file ships in the published package and runs wherever the engine does (browsers, Node, React Native on Hermes, NativeScript). It imports nothing from Node, and uses no `Buffer`, `Blob`, `ReadableStream`, `AggregateError` or `Array.fromAsync`. It uses `Uint8Array`, `AsyncIterable`, `AbortController` (which the engine itself already constructs, for example `packages/quereus/src/core/database.ts:211`) and the engine's own `isAbortError` and `StatusCode`.

It never reads a clock and never waits for real time. Everything that depends on time passing (the holding period, reclamation) is driven through hooks the caller supplies. A store that hangs makes the run hang; the caller's test framework supplies the timeout.

It never opens a `Database`. It drives a `ContentStore` and nothing else. Whatever needs a database, such as committing a row that holds a reference, is done by a hook.

### The interface

```ts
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
	/** A well-formed reference to content this store does not hold. */
	unheldReference?: string;
	/** Text this store's reference type rejects. */
	malformedReference?: string;
	/**
	 * Changes the stored byte at `atByte` of the content `ref` names, behind the store's back,
	 * so that the store's integrity check fails when a read reaches it.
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

/**
 * Runs every case against stores from `options.createStore`. Resolves when none failed.
 * Otherwise throws one Error whose message lists every failed case on its own line, as
 * `[codes] case name: what was expected and what happened`.
 */
export function runContentStoreConformance(
	options: ContentStoreConformanceOptions,
): Promise<ContentStoreConformanceResult>;
```

A case is a named function that receives a `ContentStoreUnderTest` and either returns (passed), returns a skip reason, or throws. The runner calls `createStore`, runs the case, calls `dispose` in a `finally`, and records the outcome. A `dispose` that throws is recorded as that case's failure if the case had passed. Invalid options (a `largeContentBytes` that is not an integer of at least 4096) throw before any case runs, as the existing kit does for its `rowCount`.

### How the suite recognises errors

By `name` and `code`, never by `instanceof`: a module author's test process can hold two copies of the engine package, and `docs/errors.md` already tells callers to match on the class or its `name`.

- Not on this machine: `error.name === 'ContentUnavailableError'` and its `locality` is `'partial'`, `'elsewhere'` or `'unknown'`. The suite never looks at the numeric code of this error, so it holds under either answer to the status-code question.
- Corrupt: `error.name === 'ContentCorruptError'`.
- Bad read option: `error.name === 'MisuseError'`.
- Not a reference: `error.code === StatusCode.MISMATCH`.
- Aborted: `isAbortError(error)`.

### Test content and sources

Content is generated, not stored in the suite: byte `i` of the content with seed `s` is a fixed arithmetic function of `i` and `s` that does not repeat with a short period (so that a store that returns the right length from the wrong offset is caught). Each case takes its own seed.

Sources are hand-written objects with `[Symbol.asyncIterator]`, `next` and `return`, not generator functions, so the suite can count calls exactly and see `return` run at the moment the store calls it. Three kinds:

- **Buffer-reusing source.** One `Uint8Array`; each `next` overwrites it with the next bytes and yields a view of it. The chunk lengths vary (1, 7, 4096 and others) and include empty chunks at the start, in the middle and at the end. After the `put` resolves the suite fills the buffer with `0xFF`.
- **Failing source.** `next` rejects with one particular error object on its third call.
- **Aborting source.** Offers 64 chunks, calls `abort()` on the case's `AbortController` while producing the third, and records how many `next` calls it received and whether `return` was called.

### The cases

Each line is one case: its name, the guarantees it checks, the hook it needs if any, and what it asserts. The names are the strings returned in `passed` and `skipped`. There are 29 cases, and 13 of them need a hook.

A case that reads content copies each chunk as it arrives and compares the copies, so that a store's reuse of a buffer is reported by the one case that tests for it (`read: yielded chunks are final`) and not as a confusing failure of every case.

`put` and `stat`:

- **`put: buffer-reusing source round-trips`** [P1, P3]. `put` from the buffer-reusing source resolves with `size` equal to the byte count; the source's `[Symbol.asyncIterator]` was called once; a whole `read` returns exactly the generated bytes.
- **`put: empty content`** [P3]. A source with no chunks, and a source with only empty chunks, each resolve with `size` 0 and the same reference; `stat` says `here` with `size` 0; `read` yields nothing and completes.
- **`put: equal bytes give equal references`** [P4]. The same bytes as one chunk, as 13-byte chunks and as 1-byte chunks give one reference.
- **`put: different bytes give different references`** [P4]. Some content, the same with its first byte changed, with its last byte changed, without its last byte, with one zero byte appended, and empty content: six references, all different.
- **`put: two at once of the same bytes`** [P4]. Two `put` calls of equal bytes started together both resolve with the same reference, and the content reads back whole.
- **`put: source failure is passed on`** [P5]. With the failing source, `put` rejects with that same error object (`===`), `next` is not called again afterwards, and a later `put` of the full bytes resolves and reads back.
- **`put: abort stops and releases the source`** [P5]. With the aborting source, `put` rejects with an abort error; `return` was called; fewer than 64 `next` calls were made; a later `put` of the full bytes resolves and reads back.
- **`put: signal already aborted`** [P5]. `put` rejects with an abort error, and if `next` was called at all then `return` was called.
- **`stat: content held here`** [S2]. After a `put`, `stat` resolves with the same `ref`, `locality: 'here'` and the right `size`, with and without `probe: true`.
- **`stat: malformed reference`** [S3], needs `malformedReference`. `stat` rejects with `StatusCode.MISMATCH`.
- **`stat: reference not held`** [S2, U1], needs `unheldReference`. `stat` resolves with that `ref` and a `locality` other than `'here'`.

`read`:

- **`read: ranges`** [D3, D4]. Over the large content, of size `n` and with `h` = `n / 2` rounded down, each of these yields exactly the bytes `clipContentRange` selects, in order, with no empty chunk: no options; `offset` 1; `offset` 4095, `length` 3; `offset` `h - 1`, `length` 2; `offset` `h - 1`, `length` `h / 2 + 3` rounded down; `offset` `n - 1`; `offset` `n - 10`, `length` 100 (cut at the end); `offset` `n` (nothing); `offset` `n + 5`, `length` 3 (nothing); `length` 0 (nothing). The ranges around `h` cross a chunk boundary in any store whose chunk size is a power of two no larger than `h`.
- **`read: yielded chunks are final`** [D5]. Read the large content whole, keeping every yielded chunk object without copying. Then read it whole again and `put` other content. Every kept chunk still holds the bytes for its position.
- **`read: bad options arrive through the iterator`** [D1, D2]. For each of `{ offset: -1 }`, `{ offset: 1.5 }`, `{ length: -1 }`, `{ waitMs: -1 }` and a `from` that is neither value: the call to `read` returns without throwing, and the first `next()` rejects with a `MisuseError`.
- **`read: options are checked before the reference`** [D2], needs `malformedReference`. `read(malformedReference, { offset: -1 })` rejects with a `MisuseError`, and `read(malformedReference)` returns without throwing and rejects on the first `next()` with `StatusCode.MISMATCH`.
- **`read: two at once`** [D7]. Two reads of the large content with different ranges, pulled alternately one chunk at a time, each return their own range exactly.
- **`read: a consumer that stops early`** [D7]. Take one chunk and call `return()`; it resolves. Repeat 50 times. A whole read afterwards returns the content.
- **`read: signal already aborted`** [D6]. The first `next()` rejects with an abort error.
- **`read: single-machine options on held content`** [D8]. `read(ref, { from: 'here', waitMs: 0 })` returns the content.
- **`read: reference not held`** [D6, U1], needs `unheldReference`. `read(unheldReference)`, and the same with `{ from: 'here' }` and with `{ waitMs: 0 }`, each end with `ContentUnavailableError` and yield nothing first. `read(unheldReference, { length: 0 })` yields nothing and completes without an error [D3].
- **`read: damaged content`** [D6], needs `damage`. After `damage(ref, k)` with `k` in the second half of the large content, a whole read ends with `ContentCorruptError`; every byte yielded before the error equals the generated byte at its position; a second read ends the same way.
- **`read: after a restart`** [P3], needs `reopen`. Content `put` to the store reads back whole, and `stat` says `here`, on the store `reopen` returns.

How long content is kept (all need `lifetime`):

- **`lifetime: kept through reclamation inside the holding period`** [L1]. `put`, `reclaim`: still `here` and readable.
- **`lifetime: kept while a committed row references it`** [L1]. `put`, `addReference`, `expireHolding`, `reclaim`: still `here` and readable.
- **`lifetime: unreferenced content is reclaimed`** [L2, U1]. `put`, `expireHolding`, `reclaim`: `stat` says a `locality` other than `'here'`, and `read` ends with `ContentUnavailableError`.
- **`lifetime: reclaimed after the last reference is removed`** [L2]. `put`, `addReference`, `expireHolding`, `removeReference`, `expireHolding`, `reclaim`: not `here`. The second `expireHolding` allows for a store that grants a fresh holding period when the last reference goes, which the contract permits.
- **`lifetime: a repeated put starts the holding period again`** [P6]. `put`, `expireHolding`, `put` of the same bytes, `reclaim`: still `here` and readable.
- **`lifetime: content can be stored again after it was reclaimed`** [P4, P6]. `put`, `expireHolding`, `reclaim` (not `here`), `put` of the same bytes: the same reference, `here`, readable. This is the remedy the contract gives a host whose transaction stayed open longer than the holding period between `put` and commit.

Transactions:

- **`transaction: a rollback does not undo a put`** [T1], needs `transaction`. `begin`, `put`, `rollback`: `stat` says `here` and the content reads back. Then `begin`, `read` whole and `stat` inside the open transaction, `rollback`: both work.

### What the suite does not check

These stay obligations stated in the document. The new doc section lists them with these reasons, so a module author knows that passing the suite does not cover them.

- **Bounded working memory in `put`** [P2] and **`stat` reads no content bytes** [S1]. Memory use and I/O are not observable from outside the store on every platform. The buffer-reusing source catches the commonest violation of P2, keeping every chunk, only when the store keeps views and not copies.
- **An aborted or failed `put` leaves nothing readable** [P5, last clause]. Nobody was given a reference to probe, and the reference a prefix would have cannot be learned without storing that prefix.
- **A read that stops early releases what it held** [D7, last clause]. The suite can only observe that later reads still work.
- **`from: 'here'` never fetches; `waitMs` bounds a wait; `probe` may ask other machines** [D8, S1]. These need a second machine and, for `waitMs`, a measurement of real time, which this suite does not make. A store that spans machines needs its own tests for them.
- **Only committed rows count** [L3]. The suite reaches rows only through `addReference`, which is defined as a commit. That a row in an open transaction does not keep content alive is the module's to test, including behind the isolation wrapper, where the module does not see the row until commit.
- **A module accepts, in a row, a reference whose content it does not hold** [U1, first sentence]. That is a property of the module's tables, not of the store.
- **A host may call the store while one of its own statements is executing** [T1]. Checked only as far as the `transaction` case goes.

## The reference store and the repository's own spec

`packages/quereus/test/vtab/_reference-content-store.ts` exports `createReferenceContentStore(options)`, returning a `ContentStoreUnderTest` with every hook. It is a test double and says so in its header comment: it is not a model for a real store's reference format.

- Content is kept in a `Map` from reference to a private copy of the bytes. The reference is a fixed prefix, a hash of the bytes computed in the file (two 32-bit FNV-1a passes with different offsets are enough for a handful of test contents; the engine's `fnv1aHash` takes a string, so it does not fit), and the byte length. `malformedReference` is text without the prefix; `unheldReference` is the well-formed reference of content never stored.
- `read` calls `resolveContentReadRange` and `clipContentRange`, and yields copies in chunks of `options.readChunkBytes` (default 4096).
- Each entry records the tick of a counter at which it was last `put`; `expireHolding` advances the counter past the holding period; `reclaim` deletes entries past it that are not in the reference set that `addReference` and `removeReference` maintain.
- `damage` flips a byte of the stored copy; `read` compares the hash before yielding each chunk's worth and ends with `ContentCorruptError`. Verifying the whole content before the first chunk is acceptable in a test double.
- `reopen` returns a new store object over the same `Map`.
- `options.fault` switches on one deliberate violation: `'yields-past-range'` (ignores `length`), `'reuses-read-buffer'` (yields one buffer refilled), `'keeps-source-chunks'` (stores the source's chunk objects without copying), `'ignores-references'` (reclaims referenced content), `'never-reclaims'`, `'throws-synchronously'` (bad options throw from the `read` call), `'leaks-source-on-abort'` (does not call the source's `return`).

`packages/quereus/test/core/content-store-conformance.spec.ts` has three tests:

1. **The reference store passes with every hook.** `runContentStoreConformance` with `largeContentBytes: 262144`, and with `transaction` supplied from a real `Database` (`db.exec('begin')`, `db.exec('rollback')`), resolves; `skipped` is empty; `passed` has 29 names.
2. **Without the optional hooks, the hook-dependent cases are reported as skipped.** With a store that supplies only `store` (and `readChunkBytes` larger than the content, so the whole content is one chunk), the run resolves, `passed` has 16 names, and `skipped` holds the 13 cases marked "needs" above, each with a reason that names the missing hook.
3. **Each fault is caught.** For each `fault` value, the run rejects and the message has a line for the case that tests it: `yields-past-range` → `read: ranges`; `reuses-read-buffer` → `read: yielded chunks are final`; `keeps-source-chunks` → `put: buffer-reusing source round-trips`; `ignores-references` → `lifetime: kept while a committed row references it`; `never-reclaims` → `lifetime: unreferenced content is reclaimed`; `throws-synchronously` → `read: bad options arrive through the iterator`; `leaks-source-on-abort` → `put: abort stops and releases the source`. Table-driven, at `largeContentBytes: 65536`.

No test here measures elapsed time or waits on a timer.

## Edge cases & interactions

- **A store that yields the whole content as one chunk, or one byte at a time.** No assertion depends on chunk sizes, only on the concatenated bytes and on no chunk being empty. Verified by spec test 1 (4096-byte chunks) and spec test 2 (one chunk).
- **Stores that share storage between cases.** Each case uses its own seed, so no case's content satisfies another's, and no case assumes content is absent before it stores it. Verified by inspection of the seed handling; the lifetime cases assert "not here" only for content the case itself stored and reclaimed.
- **A store whose `return()` on the source is called but not awaited before `put` rejects.** The suite's sources set their flag synchronously inside `return`, so the order does not matter. Inspection.
- **A store that rejects a read of length 0 on a reference it does not hold.** Fails `read: reference not held`. Covered by the case itself.
- **A store with no integrity check.** It supplies no `damage` hook and the case is skipped with that reason. A store that has the check and supplies the hook is tested. Spec test 2 covers the skip.
- **Two copies of the engine package in the author's test process.** Errors are matched by `name` and `code`. Inspection.
- **A `dispose` that throws after a case that failed.** The case's own failure is the one reported; the `dispose` error is appended to it. Inspection.
- **The status-code decision.** The suite never reads the numeric code of `ContentUnavailableError`. Inspection.
- **A transaction open longer than the holding period between `put` and commit.** The store-visible parts are the cases `lifetime: unreferenced content is reclaimed` and `lifetime: content can be stored again after it was reclaimed`. The rest (the commit succeeds, the row then reads as not on this machine) is module behaviour and document text in the contract ticket.
- **Mocha's 10-second default timeout in this repository** (`.mocharc.cjs`). The three spec tests run in-memory at 64 KiB to 256 KiB and involve no waiting. If spec test 3 proves slow, lower its `largeContentBytes` to 4096; do not raise the timeout.

## Documentation

`docs/module-content-store.md` gains a section after "What a store guarantees", titled "Checking a store: the conformance suite", of about 400 words:

- What it is and how to call it, with a short example:

  ```ts
  import { runContentStoreConformance } from '@quereus/quereus';

  const result = await runContentStoreConformance({
  	createStore: async () => ({ store: await openMyStore(), unheldReference, malformedReference }),
  });
  // result.skipped lists the cases that need a hook this call did not supply
  ```

- The hooks, one line each, and that a store with a real-time holding period is given a clock the `expireHolding` hook can advance, because the suite never waits.
- A table with one row per guarantee code: checked by a case (and which hook it needs), or not checked and why. The rows for "not checked" are the list in *What the suite does not check* above.
- That it runs every case and reports all failures in one error.

If § What a store guarantees in the document does not carry the bracketed codes, add them there, exactly as the contract ticket lists them.

Keep `docs/module-content-store.md` under its 4,000-word target; move nothing into `docs/module-authoring.md`, which is within 500 words of its cap.

## TODO

- Write `packages/quereus/src/vtab/test-support/content-store-conformance.ts`: the option and result types, the content generator, the three sources, the runner, and the cases. One small function per case.
- Export `runContentStoreConformance` and its three types from `packages/quereus/src/index.ts` in the "Module-author test support" block.
- Write the reference store with its `fault` switch.
- Write the spec's three tests.
- Add the doc section and its table.
- Run `yarn docs:check`, `yarn build`, `yarn lint` and `yarn test`.
