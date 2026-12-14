description: The engine's built-in in-memory tables can now keep photos or documents outside their rows themselves, so an application that does that in production can test it, or run entirely in memory, without loading a storage plugin.
architecture: docs/module-content-store.md
files:
  - packages/quereus/src/vtab/memory/content-store.ts                    # new: MemoryContentStore, the reference format, the liveness scan
  - packages/quereus/src/vtab/memory/module.ts                           # the second constructor parameter and getContentStore
  - packages/quereus/src/index.ts                                        # memoryContentReference, MemoryContentStore, MemoryContentStoreOptions
  - packages/quereus/test/vtab/memory-content-store.spec.ts              # new: the conformance run and three rules the suite cannot reach
  - packages/quereus-isolation/test/content-store-forward.spec.ts        # new: the same rules behind the isolation wrapper
  - docs/module-content-store.md                                         # new § The memory module's store; § Current limitations rewritten; the refusal example renamed
  - docs/memory-table.md                                                 # new § Content Store
  - docs/module-capabilities.md                                          # the getContentStore inventory row's memory column
  - docs/usage-types.md                                                  # § Working with Large Content
difficulty: hard
----

# A content store for memory tables

## What landed

`MemoryTableModule` now has `getContentStore`, so a column declared `contentref` can be declared, written and read on a plain `Database` with no plugin loaded. That was the point of the ticket: an application whose production module keeps content outside the row could not previously open a plain `Database` in a unit test, because the `create table` was refused.

Three pieces:

- **`packages/quereus/src/vtab/memory/content-store.ts`** — `MemoryContentStore` (`put` / `stat` / `read`, plus its own `reclaim()` beyond the `ContentStore` interface), `MemoryContentStoreOptions`, `memoryContentReference`, the `mem1-` reference grammar, a `BlockWriter` that copies arriving chunks into 64 KiB blocks, and the liveness scan over a narrow structural interface (`ContentReferenceSource = { readonly currentCommittedLayer: Layer }`) that `MemoryTableManager` satisfies — so the file imports `layer/` but never `module.ts`.
- **`MemoryTableModule`** — a second optional constructor parameter after the event emitter, a lazily created store, and `getContentStore(db, schemaName, tableName)` returning that one store for any table the instance holds and `undefined` otherwise. Its return type is the concrete `MemoryContentStore`, so a caller that reaches the module directly gets `reclaim()`; through `Table.getContentStore()` it is still a `ContentStore`.
- **Exports** — `memoryContentReference` as a value, `MemoryContentStore` and `MemoryContentStoreOptions` as types.

The design is the ticket's unchanged: one store per module instance (all its tables share one heap of content), a reference that is `mem1-` plus the content's SHA-256 digest in unpadded base64url, a ten-minute holding period against an injectable clock, a sweep at the start of a `put` when one is due and on `reclaim()` and never on a timer, and liveness answered by **scanning** the committed rows of every table the instance holds rather than by a maintained count.

## Where to look hardest

- **The synchronous liveness scan** (`liveReferences`). Its correctness argument is that a commit publishes a table's new committed layer by one assignment over immutable BTrees, so a scan that never awaits sees a consistent committed state across every table at once. `reclaim()` returns a promise to match the conformance hook but its body must not yield. Both the claim and the "must not yield" are enforced only by the code reading as it does — nothing fails if a later edit adds an `await` in there. Worth deciding whether that deserves a guard.
- **`read` yields views into the stored blocks, not copies.** [D5] permits it and a `NOTE:` at the site says a host that writes into a yielded chunk corrupts the stored content with no integrity check to notice. Confirm you are comfortable with that trade for a store whose stated audience is tests.
- **Block index arithmetic in `read`** (`Math.floor(at / this.blockBytes)`, `at % this.blockBytes`) depends on every block but the last being exactly `blockBytes`, which `BlockWriter` is what guarantees. The two are a pair; a change to one breaks the other silently for ranges that cross a boundary. The conformance `read: ranges` case does cross one at the configured 262,144-byte size.

## Known gaps and deliberate departures

- **The digest is fed the source chunk, not each completed block.** The ticket's design says "feeding each completed block to the `Sha256` hasher"; the code calls `hasher.update(step.value)` on the arriving chunk instead. The digest is identical either way (`Sha256` carries a partial block across `update` calls), and hashing the chunk keeps the reference independent of the block bookkeeping, so a fault in `BlockWriter` shows up as wrong bytes rather than as a consistently wrong reference. Flagging it because it is a visible difference from the ticket, not because I think it is wrong.
- **`maxTotalBytes` is charged against bytes read so far.** A repeated `put` of content the store already holds can be refused with `StatusCode.FULL` near the limit even though it would add nothing, because knowing better needs the whole digest, which is only final once every byte is buffered — the thing checking as bytes arrive exists to avoid. There is a `NOTE:` at `requireRoomFor`. No test covers `maxTotalBytes` at all; it is an option nothing in the tree sets.
- **Options are guarded, not tested.** `holdingPeriodMs`, `blockBytes` and `maxTotalBytes` are refused with `MisuseError` unless they are positive safe integers, because `blockBytes: 0` would spin forever in `BlockWriter.append`. No test; the guard is three lines and a test of it would be testing the guard, not a behaviour.
- **The conformance run holds 30 databases.** `createStore` is called once per case and each builds its own `Database`; the spec pushes each into an array and closes any the per-case `dispose` did not, which is belt-and-braces for a case that failed before its subject was built. It is not elegant.
- **Nothing exercises two databases sharing one module instance.** The doc comment on `getContentStore` says such a host gets one store across both; that follows from `tables` being keyed by `<schema>.<table>` alone, which is pre-existing behaviour, and no test pins it.

## Tests added, and what each verifies

`packages/quereus/test/vtab/memory-content-store.spec.ts` (4 tests):

| Test | What it pins |
| --- | --- |
| `passes the content-store conformance suite` | The whole normative contract ([P1]–[U1]) against a `contentref` **primary-key** column, at 262,144 bytes so ranges cross the 65,536-byte block boundary. Asserts `skipped` is exactly `read: damaged content` and `read: after a restart`, naming their hooks, and that the other 28 passed — so a later change that quietly drops a hook, or that quietly gains an integrity check or durability, fails here. |
| `is there on the memory module a plain Database constructs` | The use case the ticket exists for: `new Database()`, no `using` clause, no registered module — `create table … Content contentref`, `put`, insert the reference, read it back off the row and stream the bytes. The only test that goes through the module nobody configured. |
| `keeps content a committed row references, and nothing for an uncommitted one` | [L3], which the suite explicitly cannot reach (its `addReference` hook is defined as a commit). Put, `begin`, insert, expire, `reclaim()` → reclaimed and the read raises `ContentUnavailableError`; then put again, insert with autocommit, expire, `reclaim()` → still held. |
| `keeps content while any table of the module instance references it` | The live set is a union over every table the instance holds: one `put`, the reference inserted into two tables, delete one → still held, delete the other → reclaimed. |

`packages/quereus-isolation/test/content-store-forward.spec.ts` (1 test): the wrapper forwards the wrapped memory module's store object (identity-compared against `memory.getContentStore(...)`), and the uncommitted/committed liveness check holds through the wrapper, where the uncommitted row is staged in the wrapper's own overlay module — a second `MemoryTableModule` with a second, separate store, which the wrapped module cannot see until commit.

Nothing else was added. There is deliberately no test that `getContentStore` returns an object, of the block size, or of the base64url encoding: every test above goes through all three.

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean (eslint + the test-file `tsc` pass).
- `yarn workspace @quereus/isolation run typecheck` — clean.
- `yarn build` — clean.
- `yarn docs:check` — `Docs OK`. The five near-cap notices it prints are pre-existing and name other documents; `docs/memory-table.md` is at roughly 10.6k words of its 12,000 cap after the addition.
- `yarn test` — the whole workspace. **11,446 passing / 23 pending** in `@quereus/quereus`, and every other package green. `test/content-reference-column-gate.spec.ts` (8 cases) and `test/core/content-store-conformance.spec.ts` (12 cases) pass unchanged, which is what confirms the gate's fixture modules stayed store-less and the suite still rejects every planted fault.
- `yarn test:store` was NOT run: nothing here touches `@quereus/store`.

## Things a reviewer might reasonably re-raise

- **The scan versus a maintained count.** The ticket argued the count is the wrong trade here because every path that changes committed rows would have to adjust it and a missed path reclaims live content. That argument is restated at `liveReferences` with the paths listed, plus a `NOTE:` saying the fix if a sweep ever shows up as a pause. Not re-litigating it inline is deliberate.
- **The materialized-view question.** A materialized view hosted by the same module is scanned like any other table, and whether its derived column carries the reference flag decides whether its rows join the live set. Either answer is safe — a derived row exists only while its source row does, and the source table is scanned too — and there is a `NOTE:` at the scan site saying so, precisely so nobody later "fixes" it.
- **`docs/stability.md` was left at Experimental** for `docs/module-content-store.md`, with the reason now written into § Current limitations so it does not have to be re-derived: one in-tree store, no persistent one, nothing on the wire, no real use yet.
