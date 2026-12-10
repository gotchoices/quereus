description: A storage backend placed behind the transaction-isolation layer could appear to support schema changes it does not support, so creating a unique index on it reported success while no index existed and duplicate values were accepted. The layer now answers for the backend instead of over it, and a declared record of how each hook is exposed keeps it that way.
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/hook-policy.ts                # new: WRAPPER_HOOK_POLICY, one classification per optional module member, plus two review NOTEs
  - packages/quereus-isolation/src/isolation-module.ts           # wireIndexHooks / wireAlterHook / wireSchemaLifecycleForwards; nine hooks now optional instance properties; getBestAccessPlan NOTE rewritten in review
  - packages/quereus-isolation/src/isolated-table.ts             # createIndex / dropIndex now optional fields wired in the constructor
  - packages/quereus-isolation/src/index.ts                      # exports WRAPPER_HOOK_POLICY and its types
  - packages/quereus-isolation/test/hook-parity.spec.ts           # new: 5 parity tests + 2 structural tests
  - packages/quereus-isolation/test/partial-hook-module.ts        # new: backend fixture that omits chosen hooks
  - packages/quereus-isolation/test/isolation-layer.spec.ts       # non-null assertions at direct hook calls; PositionedIsolationModule reworked; 3 obsolete tests deleted
  - packages/quereus/src/vtab/module.ts                          # "Wrapper modules" paragraph in the VirtualTableModule doc comment
  - docs/module-capabilities.md                                  # inventory rows, the wrapper note, rule 5 of the capability-negotiation section
  - docs/schema-undo-plan.md                                     # the endSchemaBatch and alterTable rebuild-refusal rows
  - packages/quereus-isolation/README.md                         # "Transparent hook forwarding"
difficulty: medium
repro: verified
----

# Landed: the isolation wrapper no longer claims schema-change support its backend lacks

Implemented in `ticket(implement): bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes`; reviewed and amended in this pass.

## Terms

*Backend*: a virtual-table module that stores rows. *Wrapper*: `IsolationModule` in `@quereus/isolation`, registered in place of a backend to add read-your-own-writes transactions on top of it. *Bare*: the backend registered directly, with no wrapper. *Optional hook*: a method of `VirtualTableModule` a module may leave out; the engine reads its presence as "this module supports that operation". *Phantom index*: an index listed in the catalog that the backend never built.

## What shipped

The wrapper defined ten optional hooks as ordinary class methods, so they were always present, and each forwarded to the backend only when the backend had the hook. The engine saw the hook on the wrapper, concluded the operation was supported, and dispatched. When the backend lacked it the wrapper returned silently (`createIndex`, `dropIndex`), raised a refusal of its own with different wording and wider reach than the engine's (`alterTable`), or merely existed and so changed an engine decision taken from presence alone (`beginSchemaBatch` / `endSchemaBatch`).

Nine of those hooks are now optional instance properties assigned in the constructor only when the wrapped module has the hook, using the capture-test-assign idiom eight other hooks in that constructor already used. `renameTable` deliberately stays always-present; see *Remaining gaps*.

The invariant the change states, and that the new tests enforce: **for every schema-change statement, a backend behind the wrapper gives the same accept-or-refuse outcome, the same error code and text, and the same resulting catalog as that backend registered bare.** Scope: statements run with nothing staged in the wrapper. With rows staged in an open transaction the wrapper may add refusals or report extra row states; that is its own job and is unchanged.

`WRAPPER_HOOK_POLICY` in the new `hook-policy.ts` is what covers the class rather than the reported instance: it classifies every optional member of `VirtualTableModule` as `'mirrors'`, `'own'` or `'hidden'`, its key type is computed from the interface (so a new optional hook upstream stops the isolation package compiling until someone classifies it), and the structural test walks the record.

## Behaviour a host can notice

- The reported case: a backend with no `createIndex` behind the wrapper now gets the engine's own `does not support CREATE INDEX` refusal for `create unique index ix on t(c)`, with no catalog entry. Before, the statement reported success, the catalog listed a unique index, both duplicate inserts succeeded, and nothing enforced it — and the phantom index misled the planner, which dropped a `distinct` on the strength of the derived unique constraint.
- A wrapped backend with no `alterTable` now **accepts** `alter table … rename column` (catalog-only, as bare) and `alter table … add constraint … check` (validated and enforced by the engine, as bare); both were refused before. The other arms are still refused, now with the engine's sited text rather than the wrapper's blanket `Underlying module does not support ALTER TABLE for 'main.t'`.
- `apply schema` no longer refuses a one-step primary-key rebuild merely because the wrapper is registered somewhere in the database. Neither bundled backend defines the batch hooks, so this reaches store-backed `apply schema` too.
- A database that already holds a phantom index keeps it: the catalog still lists it, nothing enforces it, and the planner is still misled until it is dropped. `drop index` still works; `create unique index if not exists` naming the phantom now fails like bare. No migration is attempted — the engine cannot tell a phantom from a real index — and only a backend that persists its catalog can carry one across a restart.
- Code that calls these wrapper hooks directly must handle their absence, and a subclass that overrode one as a method must wrap the property in its constructor instead (an instance property shadows a prototype method). `PositionedIsolationModule` in `isolation-layer.spec.ts` is the only such site in the tree; no source file in any package subclasses `IsolationModule`.

## Review findings

Read the implement diff first, with the handoff summary set aside. Checked by reading and running the code: the reported bug, the engine-side contract for an absent `alterTable`, every engine site that reads a mirrored hook's presence (enumerated below), the catalog-only `rename column` path that mirroring newly opens, wrapper-over-wrapper nesting, each `'own'` classification against the record's own rule, the completeness of the computed key type, the policy as it behaves in the **built** output rather than only under the test runner, and every doc the change touches or should have touched.

### Fixed inline (minor)

- `isolation-module.ts` — the `NOTE:` above `getBestAccessPlan` said "if a site ever reads presence of `getBestAccessPlan` as a capability", implying none does. Six planner sites gate on its presence (`rule-select-access-path.ts:238`, `rule-grow-retrieve.ts:142` and `:895`, `rule-lateral-top1-asof.ts:247`, `rule-key-set-seek.ts:405`, `index-nested-loop.ts:433`). Rewritten with the real justification — presence there buys a planning route every rule must still validate, and a fabricated full scan is what the planner's own fallback reads anyway — and a revisit condition that can actually trip.
- `hook-policy.ts` — the record's compile-time guard sees only members **declared** on `VirtualTableModule`, so it cannot see a presence-negotiated capability the engine duck-types instead. There is exactly one today, `getEventEmitter` (`hasNativeEventSupport` / `tryGetEventEmitter`), and the wrapper's non-exposure of it is correct rather than an oversight: only the wrapper is registered, so `Database.registerModule` never hooks the wrapped module's emitter, and claiming native support would silence the engine's own emission with nothing left emitting. Recorded as a `NOTE:` at the record, with the gap in the guard stated.
- `hook-policy.ts` — "present" in the policy means *has a defined value*, which is what every engine site tests; it does **not** mean `'hook' in module`. Verified against the built `dist`: `'createIndex' in wrapper` is `true` and `Object.keys` lists it even over a backend with no index support, because `tsc` under this package's ES2022 target emits an initializer-less field as an own property valued `undefined` — while the test runner's type stripping drops the declaration entirely, so a site reading presence with `in` would behave differently under `yarn test` than in `dist` and no test here would catch it. Recorded as a `NOTE:`.
- `hook-parity.spec.ts` — `fullBackend()` put a function under every mirrored-or-hidden key, including `scanSnapshotIsolation`, which is declared `boolean`. The assertion still held, but the fixture was the wrong shape; it now gives that one member `true`.
- `packages/quereus-isolation/README.md` — "`getBestAccessPlan` … the one hook that is always present" reads as absolute; eight members are classified `'own'` and are always present. Qualified to "the one hook in this list".
- `docs/module-capabilities.md` — the `'own'` bullet listed `renameTable` without saying it is the one **known exception** to the rule the same section states. A reader looking for exceptions right after reading the rule now finds it, with the follow-up ticket named.

### Checked and found correct, no change

- The nesting gap the handoff flagged: probed a wrapper over a wrapper, both for the full policy and for the reported statement script. Mirroring is transitive by construction (the outer reads the inner's own mirrored property) and the three-leg run (bare, one wrapper, two wrappers) is identical. No test added — a second level exercises no code the first does not.
- The catalog-only `rename column` path that mirroring `alterTable` newly opens: probed with rows staged in an open transaction, where the engine never calls the module at all and so never invalidates the overlay. Bare and wrapped agree on the rename, on the read inside the transaction, on the commit and on the read after it. Not a defect.
- Every engine presence read of a mirrored hook is guarded at its call site — `typeof … !== 'function'` for the batch hooks and `notifyLensDeployment` (`schema-declarative.ts:1130`, `:1157`, `:1187`), `?.() ?? []` for `getMappingAdvertisements` (`lens-compiler.ts:1757`), an early return for `normalizeCreateSchema` (`materialized-view-helpers.ts:438`). So the three tests the implementer deleted, which pinned the wrapper's own no-op fallbacks, were genuinely obsolete, and nothing now calls an absent hook.
- `anyModuleCanVeto` (`catalog-persistability.ts:210`) is a hoisted skip-work test only; mirroring lets it skip more often and changes no outcome. `stale-catalog-guard.ts:43` returns early for a backend without `alterTable`, which is what bare does.
- Each `'own'` classification satisfies the record's own rule — behave, for a backend that lacks the hook, exactly as the engine does when it is absent. `getCapabilities` returns an object whose missing fields read the same as the four `?.()`-guarded call sites' defaults; `concurrencyMode` falls back to `'serial'`, `costProfile` to `{}`, `readCommittedSnapshot` to `false`, each the engine's own default; `finalizeRename` is called unconditionally and its presence is read nowhere; `restorableRowStates` reports staged states only the wrapper can see.
- The record is exactly complete against the interface: `VirtualTableModule` declares 27 optional members and 3 required ones, and the record's 17 `'mirrors'` plus 8 `'own'` plus 2 `'hidden'` keys are that set with nothing extra.
- No class-field-initialization hazard: verified against the built `dist` that every `'mirrors'` key is absent over a minimal backend and a function over a full one, every `'hidden'` key absent over both, and every `'own'` key present. The field declarations run before the constructor body's wiring calls, as required.
- Docs that mention the wrapper were read rather than assumed: `module-authoring.md` (lines 634, 716, 856, 861), `module-authoring-schema-changes.md:13` and `invariants.md` already describe conditional forwarding or the engine-side refusal and needed no edit; `design-isolation-layer.md` names none of the affected hooks.

### Corrections to the implement handoff's own record

Its "verified by inspection only" bullet listed three sites as `alterTable`-absence refusals that are not: `lens-compiler.ts:1757` is the `getMappingAdvertisements` forward (no `alterTable` reference exists in that file), and `database.ts:1426` is the `onRegister` call. The complete set of `module.alterTable` presence reads is eight in `alter-table.ts` (495, 774, 1154, 1373, 1453, 1532, 1667, 2045), four in `materialized-view-helpers.ts` (1456, 2937, 3127, 3769), two in `add-constraint.ts` (70, 175), plus `schema-declarative.ts:691` and `stale-catalog-guard.ts:43` — all read, and none of them reachable only through the wrapper.

### Considered and declined

- `wireSchemaLifecycleForwards` holds six near-identical capture-test-assign blocks. Not collapsed into a generic helper: `this.underlying[key]` over a union of keys is a union of function types, and calling it with the union of parameter tuples needs `unknown` casts that this repository's "no `any` — type it right" rule and the file's eight pre-existing uses of the same explicit idiom both argue against. Six named three-line blocks read better than a cast-laden abstraction.
- The "an `IsolatedTable` mirrors the module's index-hook presence" test is close to testing wiring, and it builds its `connect` call by hand with a `{} as never` argument. Kept: it is the only guard on the table surface, which the module-level structural test does not reach, and its one consumer (an outer wrapper) exists nowhere in this tree to exercise it incidentally.
- The "drop index on a backend without `dropIndex`" test matched bare before the change. Kept: with only `dropIndex` omitted, `createIndex` is present, so it is the one test that exercises a mirrored index hook *forwarding* rather than only being present — the blind spot the handoff named in the structural test.
- `isolation-module.ts` is 2,353 lines. Already listed in `debt-oversized-source-files`; the policy record went into its own file partly for that reason and the constructor wiring is in three small named methods.

### Nothing filed

No finding met the filing bar. The one real remaining gap already has a ticket (below), the two conditional concerns are `NOTE:` tripwires at their sites, and everything else was fixed in this pass.

## Remaining gaps

- **`renameTable` is still always present, and that is a real parity gap.** The engine reads its presence (a primary-key rebuild is refused without it), so `alter table … alter primary key` on a wrapped backend lacking both `alterTable` and `renameTable` passes the engine's guard and leaves the table unreadable — as it did before this ticket, which neither fixes nor worsens it. Hiding the hook without replacement loses staged rows from view until commit (measured during the fix work), so the replacement is a change to rename handling with its own tests: `debt-alter-pk-guard-blind-to-wrapper-modules` in `tickets/implement/`, with this ticket as its `prereq:`. It flips the record entry to `'mirrors'` and moves the wrapper's name-keyed bookkeeping to `finalizeRename`. The gap is recorded at the record's own entry and, after this review, in `docs/module-capabilities.md`.
- **The parity invariant is not in `docs/invariants.md`.** That register is at 11,986 words against a 12,000-word cap `yarn docs:check` enforces, so the entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md`, drafted and ready to paste once the register is split. The rule itself is stated in prose in `docs/module-capabilities.md` rule 5 and in the `VirtualTableModule` doc comment.
- **No test exercises a store-backed `apply schema` primary-key rebuild through the wrapper**, a path the batch-hook change newly opens. `yarn test:store` passing shows nothing regressed and that no existing test asserted the old refusal, but the newly-reachable path itself is covered only by the memory-backed parity test.

## Validation

Run on the current tree from `C:\Projects\quereus`, all green: `yarn build`, `yarn typecheck`, `yarn lint`, `yarn docs:check`, `yarn workspace @quereus/isolation test` (479 passing), `yarn workspace @quereus/store test` (2028 passing), `yarn test` (every workspace, exit 0, 18m28s). The implementer's run additionally covered `yarn test:store` (11,311 passing, 30 pending).

The review's own edits are comments in two isolation source files, one line of a test fixture, and two markdown files, so only `@quereus/isolation` could be affected by them: its full suite, its typecheck, the repository-wide typecheck, `yarn lint` and `yarn docs:check` were all re-run after those edits and pass. The 23 / 30 pending counts match an unrelated earlier ticket's logs and are pre-existing. No test was skipped, disabled or loosened. Logs from the implement stage are in `tickets/.logs/bug-isolation-hook-parity.{store,test,test-store}.log`.
