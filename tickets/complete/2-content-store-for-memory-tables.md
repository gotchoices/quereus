description: The engine's built-in in-memory tables can now keep photos or documents outside their rows themselves, so an application that does that in production can test it, or run entirely in memory, without loading a storage plugin.
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/vtab/memory/content-store.ts                    # MemoryContentStore, the mem1- reference format, the liveness scan
  - packages/quereus/src/vtab/memory/module.ts                           # the second constructor parameter and getContentStore
  - packages/quereus/src/index.ts                                        # memoryContentReference, MemoryContentStore, MemoryContentStoreOptions
  - packages/quereus/test/vtab/memory-content-store.spec.ts              # the conformance run and the rules the suite cannot reach
  - packages/quereus-isolation/test/content-store-forward.spec.ts        # the same rules behind the isolation wrapper
  - docs/module-content-store.md                                         # § The memory module's store; § Current limitations
  - docs/memory-table.md                                                 # § Content Store
  - docs/module-capabilities.md                                          # the getContentStore inventory row's memory column
  - docs/usage-types.md                                                  # § Working with Large Content
difficulty: hard
----

# A content store for memory tables

`MemoryTableModule` now has `getContentStore`, so a column declared `contentref` can be declared, written and read on a plain `Database` with no plugin loaded. That was the point: an application whose production module keeps content outside the row could not previously open a plain `Database` in a unit test, because the `create table` was refused.

## What shipped

- **`packages/quereus/src/vtab/memory/content-store.ts`** — `MemoryContentStore` (`put` / `stat` / `read`, plus its own `reclaim()` beyond the `ContentStore` interface), `MemoryContentStoreOptions`, `memoryContentReference`, the `mem1-` reference grammar, a `BlockWriter` that copies arriving chunks into 64 KiB blocks, and the liveness scan over a narrow structural interface (`ContentReferenceSource = { readonly currentCommittedLayer: Layer }`) that `MemoryTableManager` satisfies — so the file imports `layer/` but never `module.ts`.
- **`MemoryTableModule`** — a second optional constructor parameter after the event emitter, a lazily created store, and `getContentStore(db, schemaName, tableName)` returning that one store for any table the instance holds and `undefined` otherwise. Its return type is the concrete `MemoryContentStore`, so a caller that reaches the module directly gets `reclaim()`; through `Table.getContentStore()` it is still a `ContentStore`.
- **Exports** — `memoryContentReference` as a value, `MemoryContentStore` and `MemoryContentStoreOptions` as types.

The design is the one the plan settled on: one store per module instance (all its tables share one heap of content), a reference that is `mem1-` plus the content's SHA-256 digest in unpadded base64url, a ten-minute holding period against an injectable clock, a sweep at the start of a `put` when one is due and on `reclaim()` and never on a timer, and liveness answered by **scanning** the committed rows of every table the instance holds rather than by a maintained count.

## Review findings

The implement-stage commit is `ticket(implement): content-store-for-memory-tables`. Read ahead of its handoff summary, then re-read against the contract in `docs/module-content-store.md § What a store guarantees`.

### Checked by reading and running

Beyond `lint`, `typecheck`, `build`, `docs:check` and the whole workspace test run, a throwaway spec (written, run, deleted) exercised nine cases the committed tests do not, every one of which held:

- `memoryContentReference(bytes)` agrees with a three-chunk `put` of the same 200,000 bytes, including a chunk shorter than one SHA-256 block.
- Empty content: a `put` of a source yielding nothing stores a readable zero-byte entry; a `read` of it, and a `read` of it at an offset past its end, both complete empty.
- `blockBytes: 7` with a 23-byte content: the whole read, a range crossing two block boundaries, a range running past the end, and an offset past the end are all exact — so the block-index arithmetic in `read` and `BlockWriter`'s fixed-size invariant do agree.
- `maxTotalBytes` refuses a `put` that would pass the limit.
- `drop table` releases the content its rows held, as `§ The memory module's store` claims (the manager leaves `MemoryTableModule.tables` at `module.ts:1448`, so the scan stops seeing it).
- `rollback to savepoint` inside a transaction that then commits leaves the reference unheld, so the content is reclaimed.
- A materialized view hosted by the same module does not break the scan, and the content is reclaimed once the base row goes — the `NOTE:` at the scan site saying either answer is safe is right.
- Two `Database`s sharing one module instance get the same store object, as `getContentStore`'s doc comment claims.
- `reclaim()` and `read` still work after `db.close()`, which is what [T1] / [D7] ask for.

The gate's fixture modules (`test/content-reference-column-gate.spec.ts`) are hand-written store-less objects, not `MemoryTableModule`, so nothing there silently started passing the gate; both its `contentref` cases still assert what they did.

### Fixed in this pass (minor)

- **A failing `put` could report the wrong error.** The `catch` released the source with a bare `await iterator.return?.()`, so a source whose `return()` rejects — an async generator with a throwing `finally` is enough — replaced the source's own failure, or the abort that stopped it, with the secondary one. [P5] is about what the caller sees. Extracted to `releaseSource`, which logs the close failure through `createLogger('vtab:memory:content-store')` and rethrows the original; verified with a source that rejects from both `next()` and `return()`, which reported "closing the source failed" before the fix and "the source failed" after. Kept as a test, since it is the reproduction of a defect found here.
- **`memoryContentReference` was never checked against `put`.** It is exported from the package index as a host's way to name content before storing it, and the conformance suite only uses it as an *unheld* reference — a wrong digest derivation would still have passed every case. One assertion added to the existing plain-`Database` test; no new test.
- **`maxTotalBytes` had no coverage at all.** It is a documented public option whose limit is charged against `totalBytes`, state maintained across `put` and `sweep`, so a drift there would silently refuse puts that fit. One test: a `put` past the limit raises `StatusCode.FULL`, and a `put` of the same size succeeds once a sweep has returned the budget.
- **`tickets/backlog/debt-oversized-source-files.md` re-measured.** `packages/quereus/src/vtab/memory/module.ts` is now 1,609 lines (`wc -l`, 2026-12-14; the ticket said 1,284 as of 2026-08-21). Appended as an arm to the theme ticket that already claims the file, per the site-claim rule, rather than filed fresh.
- **`.release-notes.pending.md` was stale** — it still read "No built-in module provides a store yet; the memory-table store waits on a blocked decision." Rewritten to say the memory module provides one, with its two limits, and that `@quereus/store` and sync still do not. That file is git-ignored, so the correction lives only in the working tree; a human curating the notes should keep it.

### Documentation

Checked every file the change touched and the ones it should have. `docs/module-content-store.md § The memory module's store` and the rewritten `§ Current limitations`, `docs/memory-table.md § Content Store`, the `getContentStore` row of `docs/module-capabilities.md`, and `docs/usage-types.md § Working with Large Content` all match the code as written — including the refusal example's module name, which had to stop saying `memory`. `docs/stability.md` correctly still lists the surface Experimental, and `§ Current limitations` now carries the reason so it is not re-derived. `docs/errors.md` needed nothing: this store raises no `ContentCorruptError`, which both it and the new section already say. The only stale file found was the git-ignored release notes, fixed above.

### Tripwires recorded (not tickets)

- **The synchronous liveness scan is enforced mechanically, not only by reading.** The handoff asked whether `reclaim()`'s "must not yield" deserves a guard. It already has one: `liveReferences(): Set<string>` and `sweep(): void` are synchronous return types, so making either `async` breaks `live.has` at the caller or leaves a floating promise in `void`-returning `sweepIfDue`, which `@typescript-eslint/no-floating-promises` (an error in `packages/quereus/eslint.config.mjs`) refuses. Written into the `liveReferences` doc comment so the next reader does not re-raise it. No new mechanism.
- The existing `NOTE:`s at `read` (chunks are views of the stored blocks), `requireRoomFor` (the limit is charged against bytes read so far) and `liveReferences` (scan cost, and the materialized-view question) are all accurate and stay where they are.

### Considered and left alone

- **`read` yields views, not copies.** [D5] permits it, the `NOTE:` at the site names the consequence and the one-line fix, and the conformance suite's `read: yielded chunks are final` passes. A store whose stated audience is tests is the right place to take that trade.
- **The digest is fed the arriving chunk, not each completed block** — a visible departure from the plan's wording. The digest is identical (`Sha256` carries a partial block across `update` calls, and the multi-chunk check above confirms it end to end), and hashing the chunk keeps the reference independent of the block bookkeeping. The comment at the site already says so. No change.
- **The conformance run holds 30 `Database`s** so a case that failed before its subject was built still gets closed. Correct, and every alternative (removing each from the array in `dispose`, a `Set`) is more code for 30 already-closed objects that live about 200 ms. Left as is.
- **Nothing pins two databases sharing one module instance.** Verified above; it follows from `tables` being keyed by `<schema>.<table>` alone, which is pre-existing behaviour, and a test of it would test that keying rather than this change.
- **Options validation (`holdingPeriodMs`, `blockBytes`, `maxTotalBytes` must be positive safe integers) stays untested.** Three lines of guard; a test of it tests the guard. The `maxTotalBytes` *behaviour* is now covered, which is the part with state behind it.

### Tickets filed

**None.** Nothing found reaches the filing bar: the one real defect was a five-line fix made in this pass, the size-debt observation belonged to a ticket that already claims the file, and nothing else was more than a documented trade with a `NOTE:` already at its site.

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the test-file `tsc` pass).
- `yarn typecheck` — clean across every workspace.
- `yarn build` — clean.
- `yarn docs:check` — `Docs OK`. The five near-cap notices it prints are pre-existing and name other documents.
- `yarn test` — the whole workspace, green. **11,448 passing / 23 pending** in `@quereus/quereus` (11,446 before this pass; +2 from the tests above), and every other package green, `@quereus/isolation` included.
- `yarn test:store` was NOT run: nothing here touches `@quereus/store`, and `@quereus/store` provides no content store.
