description: A storage module that keeps large content, such as photos, outside its table rows now has a test suite its author can run to find out which of the written promises about storing, reading and discarding that content their implementation breaks.
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/vtab/test-support/content-store-conformance.ts   # NEW: the suite (~900 lines)
  - packages/quereus/src/index.ts                                         # exports it in the "Module-author test support" block
  - packages/quereus/test/vtab/_reference-content-store.ts                # NEW: the in-memory store with switchable faults
  - packages/quereus/test/core/content-store-conformance.spec.ts           # NEW: the suite's own tests
  - docs/module-content-store.md                                          # new section "Checking a store: the conformance suite"
  - docs/module-authoring.md                                              # satellite index row now mentions the suite
----

# Review: a conformance suite for content stores

## What landed

`runContentStoreConformance(options)` turns the checkable part of `docs/module-content-store.md` § What a store guarantees into code a storage-module author runs against their own `ContentStore`. It is framework-agnostic (no assertion library, no `describe`/`it`), throws one `Error` listing every failed case, and returns `{ passed, skipped }` on success.

**29 cases, 16 of which need no hook.** The other 13 are reported in `skipped` with the name of the absent hook rather than passed. Case names are the strings in `passed`/`skipped`; the full list and the code-by-code coverage table are in the new doc section.

**The repository's own spec drives it in both directions.** `test/vtab/_reference-content-store.ts` is an in-memory store that meets the contract, with an `options.fault` switch for seven deliberate violations; `test/core/content-store-conformance.spec.ts` asserts the clean store passes all 29, that a bare store skips exactly the 13 hook-dependent cases naming the hook, and that each of the seven faults rejects with a failure line against the one case that tests it.

**Platform and timing constraints held.** The suite imports nothing from Node and uses no `Buffer`, `Blob`, `ReadableStream`, `AggregateError` or `Array.fromAsync` — `Uint8Array`, `AsyncIterable`, `AbortController`, and the engine's own `isAbortError`, `StatusCode`, `resolveContentReadRange` and `clipContentRange` only. It never reads a clock and never waits on a timer: the holding period and reclamation are driven entirely through the caller's `lifetime` hooks. It never opens a `Database`.

**Errors are matched by `name` and `code`, never `instanceof`**, so a module author's test process holding two copies of the engine package still classifies correctly. The numeric code of `ContentUnavailableError` is never read.

## Use cases to exercise while reviewing

- **The suite accepts a store that divides reads differently.** Spec test 1 runs the reference store at 4096-byte read chunks over 256 KiB; spec test 2 runs it with a chunk larger than the whole content, so every read is one chunk. No assertion depends on chunk sizes — only on concatenated bytes and on no chunk being empty.
- **The suite's default size is usable.** At the default `largeContentBytes` of 1048576 the whole run takes ~330 ms against the reference store (measured 2026-12-12), so an out-of-tree author who passes no size is not waiting on it.
- **Each fault maps to its case.** `yields-past-range` → `read: ranges`; `reuses-read-buffer` → `read: yielded chunks are final`; `keeps-source-chunks` → `put: buffer-reusing source round-trips`; `ignores-references` → `lifetime: kept while a committed row references it`; `never-reclaims` → `lifetime: unreferenced content is reclaimed`; `throws-synchronously` → `read: bad options arrive through the iterator`; `leaks-source-on-abort` → `put: abort stops and releases the source`. A fault may also fail other cases (the spec asserts the named line is present, not that it is the only one) — worth checking whether any fault is reported ONLY by a case other than the one it is meant to exercise, which would mean the intended case is not really testing it.
- **Cases may share a store's storage.** Each case gets its own seed, and the generated content's first four bytes are the seed itself, so two cases provably never generate equal bytes. The three cases that assert "this content is not here" (`lifetime: unreferenced content is reclaimed`, `lifetime: reclaimed after the last reference is removed`, `lifetime: content can be stored again after it was reclaimed`) therefore cannot be answered by another case's content — including by `lifetime: kept while a committed row references it`, which deliberately keeps content alive.

## Tests added

| Test | What it verifies |
| --- | --- |
| `passes the reference store with every hook supplied` (spec 1) | All 29 cases pass against a conformant store, nothing skipped, with `transaction` wired to a real `Database` (`begin`/`rollback`). |
| `skips the hook-dependent cases, naming the hook, when only the store is supplied` (spec 2) | 16 pass, the 13 hook-dependent cases are skipped in order, each reason naming its hook; also pins that a one-chunk-per-read store passes. |
| `catches '<fault>' and reports it against '<case>'` (spec 3, seven table-driven tests) | Each deliberate violation makes the run reject with a failure line for the case that tests it. Without these a green run proves nothing. |
| `refuses a largeContentBytes that is not an integer of at least 4096` | Option validation happens before any case runs (`createStore` throws if called). |

No test here measures elapsed time or waits on a timer. The suite itself is test support, not engine code, so it owes no further tests beyond these.

## Known gaps and judgment calls

- **`put: source failure is passed on` asserts the store made EXACTLY three `next()` calls**, which also refuses a store that prefetches one chunk ahead. Deliberate — prefetching holds a chunk past the request for the next one, which [P1] forbids — and recorded as a `NOTE:` at the site. If the reviewer disagrees that [P1] forbids a bounded read-ahead, this is the assertion to change.
- **A `createStore()` that throws is reported as that case's failure**, so a store whose constructor is broken produces 29 near-identical failure lines rather than one up-front error. Left as is: the alternative (aborting the run) loses the information that nothing ran.
- **The doc section is ~785 words, not the ~400 the ticket estimated.** The 22-row coverage table is most of the excess. `docs/module-content-store.md` is now 5078 words; the ticket's "under its 4,000-word target" was already exceeded at HEAD (4293 words) and no check enforces 4,000 — `scripts/check-docs.mjs` holds unratcheted docs to 12,000 — so the real budget has ample room. `yarn docs:check` passes. If the 4,000-word target is a real intent somewhere, the table is the thing to trim.
- **`docs/module-authoring.md` gained four words** in its satellite index row for `module-content-store.md`, so the row names the suite the way the committed-reads row names its harness. Nothing else moved there; it remains 389 words from its cap.
- **What the suite deliberately does not check** is recorded code-by-code in the new doc table with the reason for each: [P2] bounded working memory and [S1] `stat` reads no bytes (not observable from outside), the last clause of [P5] (nobody holds a reference to the prefix an aborted `put` would have), the last clause of [D7] (only observable as "later reads still work"), the cross-machine halves of [D8], [L3] (the suite reaches rows only through `addReference`, which is defined as a commit), and the first sentence of [U1] (a property of the module's tables, not the store). These are the suite's boundary, not oversights — but worth a reviewer's judgment on whether any is in fact reachable.

## Validation run

- `yarn docs:check` — OK.
- `yarn lint` — clean (the quereus package's eslint + `tsconfig.test.json` type pass re-run on its own, also clean).
- `yarn build` — clean. `yarn typecheck` — clean.
- `yarn test` — run as its parts, because the whole takes ~13 minutes: `yarn test:scripts` (0 fail), `@quereus/quereus` **11397 passing, 23 pending, 0 failing** (4m32s), and every other workspace green (plugin-loader 119, bundle 14, isolation 484, plugin-indexeddb 179, plugin-leveldb 89, plugin-nativescript-sqlite 78, plugin-react-native-leveldb 89, store 2031, sync 879, sync-client 118, vscode 31, quoomb-cli 64, quoomb-web 68, sample-plugins 34, shared-ui no test files, sync-coordinator 141, planviz 22).
- `yarn test:store` not run: it is the slow store-mode leg and nothing here touches `@quereus/store` or any storage path. No pre-existing failures surfaced.
