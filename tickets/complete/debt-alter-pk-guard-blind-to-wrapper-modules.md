description: Changing a table's primary key on a storage backend that cannot rename tables was refused when the backend was used directly but went ahead when the same backend sat behind the transaction-isolation layer, leaving the table unreadable; the layer now reports the backend's real rename ability.
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/isolation-module.ts          # renameTable is an optional property wired by wireRenameHook; body renameTableAndAdopt; private adoptRename; finalizeRename's no-renameTable branch; reconnectUnderlyingAfterRename takes templateSchema
  - packages/quereus-isolation/src/hook-policy.ts               # renameTable moved to the mirrored block; finalizeRename's 'own' rationale rewritten
  - packages/quereus-isolation/test/partial-hook-module.ts      # OmittableHook gained 'renameTable'; makeNameIndependentModule()
  - packages/quereus-isolation/test/hook-parity.spec.ts         # assertParityOf(make, statements, tableName) + the omit-based wrapper; three new tests
  - packages/quereus/src/vtab/module.ts                         # renameTable / finalizeRename doc comments
  - docs/module-capabilities.md                                 # renameTable + finalizeRename inventory rows; the mirrored/own lists; negotiation rule 5
  - docs/design-isolation-layer.md                              # the rename bullet, now describing both routes
  - docs/design-isolation-challenges.md                         # the two overlay-lifecycle lines that attributed the re-key to renameTable
  - packages/quereus-isolation/README.md                        # renameTable added to the "Transparent hook forwarding" forwards list
----

# A wrapped backend that cannot rename tables no longer gets its primary key rebuilt

`IsolationModule.renameTable` was an ordinary method, so it was always defined. The engine reads that hook's presence as "this module can rename a table" and refuses `alter table … alter primary key` without it (`assertModuleCanRebuild`, `packages/quereus/src/runtime/emit/alter-table.ts`) — the fallback rebuild ends by renaming a shadow table over the original. A backend behind the wrapper therefore always passed that check: the alter reported success, the catalog recorded the new primary key, and the next read of the table failed to connect.

The hook now mirrors the wrapped module. Hiding it alone was not enough: when the hook is absent the engine performs a catalog-only rename, which is a real working rename for a backend that does not file storage by table name — and the wrapper's own maps are keyed by table name. So the wrapper's bookkeeping was extracted into one private method, `adoptRename`, called from whichever hook applies.

## What shipped

- `adoptRename(db, schemaName, oldName, newName, templateSchema)` — evict the cached underlying handle for the old name, re-key `connectionOverlays` to the new name, and reconnect the underlying when at least one overlay moved. The reasoning for deliberately *not* re-keying `preOverlaySavepoints` moved with it.
- `renameTable` is an optional property assigned by `wireRenameHook()` only when the wrapped module has the hook — the same capture-at-construction shape `wireIndexHooks` / `wireAlterHook` already use. Its body reads the pre-rename catalog entry, forwards to the backend, then calls `adoptRename`.
- `finalizeRename` stays always defined and gained one branch: when the engine took the catalog-only route, run `adoptRename` with the entry found under the **new** name, then forward to the backend as before. The engine calls `finalizeRename` unconditionally for every rename and no site reads its presence as a capability, so this changes no engine decision.
- `reconnectUnderlyingAfterRename`'s parameter is `templateSchema`: the pre-rename entry on one route, the post-rename entry on the other.
- `WRAPPER_HOOK_POLICY`: `renameTable: 'mirrors'`, `finalizeRename` stays `'own'`.

**The invariant the code is held to:** exactly one of the two hooks runs the bookkeeping for any given rename. Both running, or neither, is the bug class here.

## Review findings

### Checked, nothing wrong

- **Every engine read of `renameTable`'s presence.** A full-tree grep finds exactly two: the call site in `runRenameTable` and `assertModuleCanRebuild`. Hiding the hook changes exactly one engine decision, which is the one the ticket is about.
- **`assertModuleCanRebuild` is reached only *after* the native `alterTable` attempt.** A backend that re-keys a primary key in place is therefore unaffected by the hook being hidden — the guard gates only the fallback rebuild. This was the main over-refusal risk in the change and it was unverified; it now has a test (below).
- **The public rename event.** `emitAlterSchemaEvent` gates on the module's own emitter (`emitAutoSchemaEventIfNeeded`), never on `renameTable`, so hiding the hook changes which events are announced for no backend.
- **The window between the catalog swap and `finalizeRename`.** Read `runRenameTable` end to end plus `propagateTableRename`, its materialized-view pass and `restoreUnaffectedMaterializedViews`: all of it rewrites definitions and re-plans, and none of it reads rows of the renamed table. The implementation's premise holds (but see the tripwire).
- **Nested wrappers.** The outer wrapper sees the inner one's `renameTable` exactly when the innermost backend has it, and each level runs its own route from whichever hook applies. No cross-level coupling.
- **`removeUnderlyingState` evicts without calling `disconnect()`.** True, and the new route evicts a handle that is still live (nothing told the backend about a catalog-only rename). But that is the posture at every eviction seam already — `destroy` and the three attach-backing seams all do the same — so this is not a leak class the change introduces. Not filed.

### Found and fixed in this pass

- **`finalizeRename` branched on the wrong property** (`isolation-module.ts`). It tested `this.underlying.renameTable` at call time, while the route the engine took was decided by `this.renameTable`, assigned at construction. Two reads of two different objects at two different times, holding up an invariant that says "exactly one route runs"; if they ever disagree the failure is silent — both routes, or neither. Now branches on `this.renameTable`, the bit the engine itself tested. Confirmed this is the live route by forcing the branch off and watching the staged-rename test fail.
- **The handoff's claim that a mid-rename failure on the new route is safe is wrong** — corrected in the site `NOTE:` (see the tripwire below).
- **`docs/module-capabilities.md` negotiation rule 5 — the ticket's own anchor — had no rule for what this change does.** It covered only the always-present exception ("a hook where the wrapper does work of its own may always be present, but must then behave as the engine does when it is absent"). It said nothing about the case here: mirroring *hides* a hook the wrapper had its own work in, and that work does not go away with the hook. Added the rule — relocate the work to a hook the engine calls unconditionally on the same operation and never reads as a capability, and branch on the wrapper's own hook presence — so the next hook conversion does not have to rediscover it.
- **`docs/design-isolation-challenges.md` was left stale by the change.** Two lines in the overlay-lifecycle and poison sections still attributed the underlying reconnect and the state-object re-key to `renameTable`. Retargeted to `adoptRename` and both routes.

### Tripwire recorded, not filed

- **A throw between the catalog swap and `finalizeRename` strands a staged overlay on the new route.** The handoff listed this as verified-by-inspection and concluded "the wrapper has not touched its state yet, so it still matches the old name" — but the *catalog* has already swapped, so matching the old name is precisely the divergence. `finalizeRename` is skipped, the overlay keeps a key no catalog entry answers to, and `commitConnectionOverlays` raises its orphan `INTERNAL` at commit instead of flushing those rows. The `renameTable` route has no such window: it re-keys before the swap, so a later throw leaves catalog and maps both at the new name. Both triggers (this one and the propagation-reads-rows one) have the same fix, which is not available inside the wrapper — the engine would have to call a hook right after the catalog swap. Recorded in the `NOTE:` at the `finalizeRename` branch, which now names both; no ticket, because the remedy is an engine seam this ticket's anchor does not cover and the route is reachable only for a third-party backend that omits `renameTable`.

### Tests

- **Added one** — `alter primary key still succeeds natively on a backend without renameTable, wrapped as bare` (`hook-parity.spec.ts`). It pins the contract the change could most plausibly have broken and did not verify: the hidden hook must not refuse an `alter primary key` the backend can do in place. It also exercises `makeNameIndependentModule`'s `alterTable` arm and its restore-the-caller's-table-name subtlety — the handoff's first known gap — and was confirmed to fail when that restoration is dropped.
- **Cut none.** Both tests the implementer added earn their place: each was confirmed to fail for a distinct half of the source change, so neither restates the implementation, and neither verifies a mock (the parity harness runs real statements against a bare and a wrapped backend and compares outcomes and catalog).
- **Deliberately not added:** a test for `reconnectUnderlyingAfterRename`'s `INTERNAL` throw (unreachable before this change and unchanged by it — the parameter rename moved no branch); a test for the `renameTable`-present route (the ten `rename to` statements in `isolation-layer.spec.ts`, several with staged rows and savepoints, already cover it and none calls the hook directly); a test for wrapper-over-wrapper (each level runs the single presence test the structural parity test now pins for `renameTable` automatically, so there is no composition logic left to exercise).

### Not filed, for the record

- **`isolation-module.ts` is 2,421 lines** (`wc -l`, 2026-12-10), up from the 1,825 recorded against it. Size debt for this file is already claimed by `debt-oversized-source-files`, so the measurement there was updated rather than a second ticket filed.
- **No major findings.** Nothing in the change reached the filing bar: the one correctness fix and the two documentation gaps were all one-site edits made here, and the single conditional concern is a tripwire by its own terms.

## Validation

`yarn lint`, `yarn build`, `yarn typecheck`, `yarn docs:check` and `yarn test` (11,318 + per-package suites passing, 23 pending, 0 failing, exit 0, 10m 44s) all green on the reviewed tree. `yarn workspace @quereus/isolation test` re-run after the final comment-only edit: 482 passing. No pre-existing failures surfaced. `yarn test:store` was not re-run in this pass — the implement stage ran it green (11,311 passing) and the review's only source change is a one-property branch in the isolation wrapper plus comments, which the store path reaches through the same two tests already run here.
