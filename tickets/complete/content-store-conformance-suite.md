description: A storage module that keeps large content, such as photos, outside its table rows now has a test suite its author can run to find out which of the written promises about storing, reading and discarding that content their implementation breaks.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/test-support/content-store-conformance.ts   # the suite (1296 lines)
  - packages/quereus/src/index.ts                                         # exports it in the "Module-author test support" block
  - packages/quereus/test/vtab/_reference-content-store.ts                # the in-memory store with eight switchable faults
  - packages/quereus/test/core/content-store-conformance.spec.ts          # the suite's own tests
  - docs/module-content-store.md                                          # section "Checking a store: the conformance suite"
  - docs/module-authoring.md                                              # satellite index row mentions the suite
----

# Complete: a conformance suite for content stores

## What landed

`runContentStoreConformance(options)` turns the checkable part of `docs/module-content-store.md` § What a store guarantees into code a storage-module author runs against their own `ContentStore`. Framework-agnostic (no assertion library, no `describe`/`it`), throws one `Error` listing every failed case, returns `{ passed, skipped }` on success.

**30 cases, 17 of which need no hook.** The other 13 are reported in `skipped` with the name of the absent hook rather than passed. The code-by-code coverage table in `docs/module-content-store.md` says which of the 22 normative codes each case checks and which clauses the suite deliberately cannot reach.

The repository's own spec drives it in both directions: `test/vtab/_reference-content-store.ts` is an in-memory store that meets the contract, with an `options.fault` switch for eight deliberate violations; `test/core/content-store-conformance.spec.ts` asserts the clean store passes all 30, that a bare store skips exactly the 13 hook-dependent cases naming the hook, and that each of the eight faults rejects with a failure line against the one case that tests it.

Implemented in `ticket(implement): content-store-conformance-suite`; this review pass added the mid-read abort case and the fixes below.

## Review findings

Read the implement-stage diff first, then the suite, the reference store, the spec, `docs/module-content-store.md` and `src/vtab/content-store.ts`.

### Fixed in this pass

- **The suite's chunk copies were not copies for a store that yields `Buffer`s.** `drainRead`, `expectReadFails` and `read: two at once` each kept `step.value.slice()`. On Node, `Buffer.prototype.slice` returns a VIEW of the same memory, not a copy — so the copy that exists to confine a reused read buffer to the one `[D5]` case silently stopped copying for the commonest Node store shape (chunks that are `Buffer`s over a frame `fs.read` refills). Measured counterfactually: a store that yields `Buffer` views of one reused frame fails **13 of 30** cases with byte mismatches under `.slice()`, and exactly one — `read: yielded chunks are final` — under the fix. Replaced with a named `copyOf(chunk)` returning `new Uint8Array(chunk)`, which copies for any `Uint8Array` subclass. Pinned by a new spec test.
- **`read: damaged content` rejected a conformant store.** It insisted the SECOND read of damaged content also end with `ContentCorruptError`. A store that quarantines content the moment a read finds it corrupt answers `ContentUnavailableError` from then on, and `[D6]` names no obligation for damaged content to stay corrupt rather than become absent. Confirmed by running the suite against such a wrapper: it failed on that line alone. The second attempt now accepts either error, so the case still refuses a store that returns bytes after detecting corruption without inventing an obligation. Recorded in the `[D6]` coverage row.
- **`[D6]`'s abort clause was only checked before the first chunk.** "an abort error when `signal` aborts" is normative mid-stream too — it is the clause that makes a long read cancellable at all — and nothing checked it, while the coverage table listed `[D6]` as checked. Added case `read: the signal aborts mid-read` (pull one chunk, abort, require the next `next()` to reject), the matching reference-store fault `ignores-read-signal`, its spec row, and the coverage-table entry. The case asserts nothing for a store that answers the whole content in one chunk, since there is then no moment between chunks to abort in; the contract leaves chunk size to the store `[D4]`.
- **A wrong code citation.** `put: empty content` cited `[P3]` on its assertion that no chunks and only-empty chunks give the same reference, which is `[P4]`. These codes are the suite's only navigation aid into the normative list, so a wrong one sends a store author to the wrong rule. Now `P3, P4`, and `put: empty content` is listed under `[P4]` in the table.
- **The coverage table was silent on one `[P5]` clause.** `[P5]` reads as requiring the source iterator's `return` to run both when `signal` aborts and when the source itself throws. The suite checks it only for the abort, and that is the right call: a store written as `for await (const chunk of source)` does not call `return` when the source's own `next` throws, because the iterator completed itself. Added that to the `[P5]` row rather than touching the normative clause — tightening or relaxing `[P5]` itself is a specification change, not a review edit, and the table now settles the reading a module author needs.

### Recorded as tripwires, not tickets

- **Abandoned read iterators on failure paths** — `NOTE:` at `expectReadFails`. A failing assertion drops the read's iterator without calling `return()`, so a failing run can hold one read's resources per failed case until `dispose`. Fine while `dispose` is the documented teardown; the note says to return the iterators in `runCase`'s teardown if a store is ever seen exhausting handles mid-run.

### Checked, nothing found

- **Seed uniqueness, the premise the shared-storage claim rests on.** Seeds are `(index + 1) * 1000` and the content's first four bytes are the seed, so no two cases generate equal bytes — including `read: yielded chunks are final`, which puts extra content under `c.seed + 1`: `SEED_SPACING` of 1000 keeps that clear of every other case's stamp, and of the single-byte perturbations `put: different bytes give different references` makes.
- **The coverage table against the actual assertions, code by code, for all 22.** The two gaps are the two fixed above; every other row matches what its cases assert, and each "not checked" row (`[P2]`, `[S1]`, `[L3]`, the cross-machine halves of `[D8]`, the last clauses of `[P5]`, `[D7]`, `[U1]`) is genuinely unobservable from outside a single-machine store.
- **Each fault maps to its own case.** Ran all eight: every one produces a failure line for the case named in the spec's `FAULTS` table, and no fault is reported *only* by some other case.
- **No false positives for legitimate store variation.** Verified against a one-chunk-per-read store (spec test 2), a quarantining store, and a `Buffer`-yielding store: chunk sizes, chunk types and quarantine behaviour no longer change the verdict.
- **Platform and timing constraints.** No Node import, no `Buffer`/`Blob`/`ReadableStream`/`AggregateError`/`Array.fromAsync` in the suite; no clock read and no timer anywhere — the holding period runs entirely through the caller's `lifetime` hooks. Errors are matched by `name` and `code`, never `instanceof`, and the numeric code of `ContentUnavailableError` is never read.
- **Option validation** happens before any case runs, and all five `badReadOptions` entries do throw `MisuseError` from `resolveContentReadRange` (read against `src/vtab/content-store.ts`, not assumed).
- **Source hygiene.** 1296 lines in the suite, against a 4944-line parser and a 4686-line schema differ in the same package and no size rule in lint or `scripts/`; decomposed into named helpers throughout, with comments that state constraints rather than narrating statements. Nothing to extract against `committed-read-conformance.ts`: that harness is a single run, not a per-case driver, so there is no shared shape to lift.
- **`failingSource` cannot wedge a store.** Past content exhaustion it would yield empty chunks forever rather than `done`, but it throws on `next()` call 3 of 8, so the path is unreachable — left as is rather than adding a guard nothing can reach.

### Considered and left alone

- **The EXACTLY-three-`next()` assertion in `put: source failure is passed on`**, which also refuses a store that prefetches one chunk ahead. Its site carries an accepted-tradeoff `NOTE:` with the reasoning and the revisit condition, and the reasoning holds: prefetching holds a chunk past the request for the next one, which `[P1]` forbids. Not re-argued.
- **A broken `createStore()` producing 30 near-identical failure lines.** A judgment call the implementer made and recorded; the alternative (aborting the run) loses the information that nothing ran. No defect.
- **The new doc section at ~785 words.** `docs/module-content-store.md` is 5196 words after this pass; `scripts/check-docs.mjs` holds unratcheted docs to 12,000 and `yarn docs:check` passes. The implement ticket's "4,000-word target" is enforced nowhere and was already exceeded at HEAD.
- **`[T1]` is checked only in the trivial direction** — the spec test wires `transaction` to a `Database` the store serves no table of, so "the store is outside the transaction" is true by construction. Disclosed at the site and in the coverage row ("as far as one open transaction goes"), and a tighter check needs a module with a store, which does not exist in-tree yet.

### No tickets filed

Everything found was either a minor defect fixed inline or a conditional concern recorded at its site. Nothing reached the filing bar: no finding named a class-level invariant or a latent defect in a dormant path, and the one specification-wording nuance (`[P5]`'s `return` clause) is now stated where a module author meets it.

## Validation

- `yarn docs:check` — OK.
- `yarn lint` — clean repo-wide (1m38s), including the quereus package's eslint plus its `tsconfig.test.json` type pass.
- `yarn build` — clean. `yarn typecheck` — clean (1m26s).
- `@quereus/quereus` tests — **11399 passing, 23 pending, 0 failing** (4m), up two from the implement run's 11397 for the two spec tests added here. `@quereus/isolation` — 484 passing (it is the package that mirrors `getContentStore`).
- `test/core/content-store-conformance.spec.ts` on its own — 12 passing.
- The default `largeContentBytes` of 1048576 runs all 30 cases against the reference store in **343 ms** (measured 2026-12-12), so an out-of-tree author who passes no size is not waiting on it.
- Not re-run: the other workspaces' test legs and `yarn test:store`. The diff is confined to `packages/quereus` and `docs/`, the only cross-package surface is three additive type exports from `src/index.ts`, and the repo-wide `yarn build` and `yarn typecheck` both pass. No pre-existing failures surfaced.
