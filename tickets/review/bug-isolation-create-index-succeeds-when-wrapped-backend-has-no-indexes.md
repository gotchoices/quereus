description: A storage backend placed behind the transaction-isolation layer could appear to support schema changes it does not support, so creating a unique index on it reported success while no index existed and duplicate values were accepted. The layer now answers for the backend instead of over it.
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/hook-policy.ts               # new: WRAPPER_HOOK_POLICY, one classification per optional module member
  - packages/quereus-isolation/src/isolation-module.ts          # wireIndexHooks / wireAlterHook / wireSchemaLifecycleForwards (l.309-386); hooks now optional properties at l.844, 873, 880, 897, 914, 932, 1458, 1583, 1767; getBestAccessPlan NOTE at l.947
  - packages/quereus-isolation/src/isolated-table.ts            # createIndex / dropIndex now optional fields wired at l.194-205, declared l.2423-2424
  - packages/quereus-isolation/src/index.ts                     # exports WRAPPER_HOOK_POLICY and its types
  - packages/quereus-isolation/test/hook-parity.spec.ts         # new: 5 parity tests + 2 structural tests
  - packages/quereus-isolation/test/partial-hook-module.ts      # new: backend fixture that omits chosen hooks
  - packages/quereus-isolation/test/isolation-layer.spec.ts     # non-null assertions at direct hook calls; PositionedIsolationModule reworked (l.3604-3619); 3 obsolete tests deleted
  - packages/quereus/src/vtab/module.ts                         # "Wrapper modules" paragraph in the VirtualTableModule doc comment
  - docs/module-capabilities.md                                 # inventory rows, the wrapper note, rule 5 of § Recommended capability-negotiation pattern
  - docs/schema-undo-plan.md                                    # l.114, l.121
  - packages/quereus-isolation/README.md                        # "Transparent hook forwarding"
  - tickets/blocked/invariant-register-outgrows-word-cap.md      # the parity invariant, parked for word-cap room
difficulty: medium
repro: verified
----

# Reviewing: the isolation wrapper no longer claims schema-change support its backend lacks

## Terms

*Backend*: a virtual-table module that stores rows. *Wrapper*: `IsolationModule` in `@quereus/isolation`, registered in place of a backend to add read-your-own-writes transactions on top of it. *Bare*: the backend registered directly, with no wrapper. *Optional hook*: a method of `VirtualTableModule` a module may leave out; the engine reads its presence as "this module supports that operation". *Phantom index*: an index listed in the catalog that the backend never built.

## What changed and why

The wrapper defined ten optional hooks as ordinary class methods, so they were always present, and each forwarded to the backend only when the backend had the hook. The engine saw the hook on the wrapper, concluded the operation was supported, and dispatched. When the backend lacked it the wrapper returned silently (`createIndex`, `dropIndex`), raised a refusal of its own with different wording and wider reach than the engine's (`alterTable`), or merely existed and so changed an engine decision taken from presence alone (`beginSchemaBatch` / `endSchemaBatch`).

Nine of those hooks are now optional instance properties assigned in the constructor only when the wrapped module has the hook, using the capture-test-assign idiom eight other hooks in that constructor already used. `renameTable` deliberately stays always-present — see *Known gaps*.

The invariant the change states, and that the new tests enforce: **for every schema-change statement, a backend behind the wrapper gives the same accept-or-refuse outcome, the same error code and text, and the same resulting catalog as that backend registered bare.** Scope: statements run with nothing staged in the wrapper. With rows staged in an open transaction the wrapper may add refusals or report extra row states; that is its own job and is unchanged.

## Use cases to exercise

The reported case, and the first thing to try by hand: register a backend with no `createIndex` behind the wrapper, then `create unique index ix on t(c)`. Before: ok, the catalog listed a unique index, both duplicate inserts succeeded, and nothing enforced the index. After: the engine's own `does not support CREATE INDEX` refusal, no catalog entry. The phantom index also misled the planner — `select count(*) from (select distinct c from t)` returned 2 for one distinct value, because the planner trusted the catalog's derived unique constraint and dropped the `distinct`.

Behaviour that a host could notice, each a deliberate consequence of parity rather than a side effect:

- A wrapped backend with no `alterTable` now **accepts** `alter table … rename column` (catalog-only, as bare) and `alter table … add constraint … check` (validated and enforced by the engine, as bare). Both were refused before. The other arms — add column, drop column, alter column, rename constraint, drop constraint, non-check add constraint — are still refused, but now with the engine's sited text (`Module for table 't' does not support ALTER TABLE ADD COLUMN`) instead of the wrapper's blanket `Underlying module does not support ALTER TABLE for 'main.t'`.
- `apply schema` no longer refuses a one-step primary-key rebuild merely because the wrapper is registered somewhere in the database. Presence of `endSchemaBatch` on *any* registered module disabled that rebuild database-wide, and the wrapper was the only definer in the tree; neither bundled backend defines the batch hooks, so this reaches store-backed `apply schema` too.
- A database that already holds a phantom index keeps it. The catalog still lists it, nothing enforces it, and the planner is still misled until it is dropped. `drop index` still works. `create unique index if not exists` naming the phantom now fails like bare, because the engine checks support before existence. No migration is attempted — the engine cannot tell a phantom from a real index. Only a backend that persists its catalog can carry one across a restart.
- Code that calls these wrapper hooks directly must now handle their absence, and a subclass that overrode one as a method must wrap the property in its constructor instead (an instance property shadows a prototype method). `PositionedIsolationModule` in `isolation-layer.spec.ts` is the one such site in the tree and was reworked; no source file in any package subclasses `IsolationModule`.

## Tests

All in `packages/quereus-isolation/test/`. Fixture `partial-hook-module.ts` builds a backend that delegates the required members to an inner `MemoryTableModule` and copies only the optional hooks a case wants; because `MemoryTable` instances carry their own `createIndex` / `dropIndex` and the wrapper prefers the instance hook, it returns each table through a `Proxy` that hides those two when the module-level hook is omitted.

`hook-parity.spec.ts` — each parity test runs one statement script twice, once bare and once wrapped, and deep-compares every statement outcome plus a catalog fingerprint (columns, primary key, index names with uniqueness, unique-constraint names, check names), then additionally pins what the shared outcome must *be*, since parity alone would also be satisfied by both legs being wrong:

| Test | What it verifies |
| --- | --- |
| create unique index on a backend without index support is refused, wrapped as bare | the reported bug: engine refusal, no phantom index, no derived unique constraint |
| a backend with only an instance-level index hook is refused, wrapped as bare | presence follows the module-level hook, which is what the engine reads; before the fix the wrapper really built the index here |
| alter table arms on a backend without alterTable, wrapped as bare | the full engine-side contract for absent `alterTable`: `rename column` and `add constraint … check` accepted, the other five arms refused |
| drop index on a backend without dropIndex, wrapped as bare | guards the `dropIndex` conversion; this one already matched bare before the change |
| apply schema may rebuild a primary key while a wrapped module without batch hooks is registered | a registered wrapper owning no table in the plan no longer changes another module's `apply schema`; rebuild succeeds, re-keys to `c`, keeps both rows |
| every mirrored hook is present exactly when the wrapped module has it | the structural guard: walks `WRAPPER_HOOK_POLICY`, so a `'mirrors'` entry that is not mirrored, a `'hidden'` one that leaks, or an `'own'` one gone missing fails here rather than at a user's `create index` |
| an IsolatedTable mirrors the module's index-hook presence | the instance hooks the engine never calls but an outer wrapper does, when one wrapper wraps another |

`WRAPPER_HOOK_POLICY` is what covers the class rather than the reported instance: its key type is computed from `VirtualTableModule`, so an optional hook added to the engine interface stops the isolation package compiling until someone classifies it, and the structural test then holds the code to the classification.

Deleted from `isolation-layer.spec.ts`: three tests that pinned the old always-defined behaviour ("returns [] when the underlying module does not implement the hook", "no-ops when the underlying module does not implement the batch hooks", "notifyLensDeployment no-ops when the underlying omits the hook"). They asserted exactly what this ticket removes.

The four tests marked as reproducing the bug were confirmed to fail before the source change: with the three constructor wiring calls patched out, 6 of the 7 new tests failed and only the `dropIndex` guard passed.

## Validation run

Everything below was run on the current tree, from `C:\Projects\quereus`, all green:

- `yarn build`, `yarn typecheck`, `yarn lint`, `yarn docs:check`
- `yarn workspace @quereus/isolation test` — 479 passing
- `yarn workspace @quereus/store test` — 2028 passing
- `yarn test` — 11,318 passing in `packages/quereus` plus every other workspace, 0 failing, 23 pending
- `yarn test:store` — 11,311 passing, 0 failing, 30 pending

The 23 / 30 pending counts match an unrelated earlier ticket's logs, so they are pre-existing and untouched. No test was skipped, disabled or loosened. Logs are in `tickets/.logs/bug-isolation-hook-parity.{store,test,test-store}.log`.

## Known gaps — read these first

- **`renameTable` is still always present, and that is a real parity gap, not a tidy one.** The engine reads its presence (a primary-key rebuild is refused without it), so `alter table … alter primary key` on a wrapped backend lacking both `alterTable` and `renameTable` still passes the engine's guard and leaves the table unreadable — exactly as before this ticket, which neither fixes nor worsens it. Hiding the hook without replacement loses staged rows from view until commit, which was measured during the fix work, so the replacement is a change to rename handling with its own tests: `debt-alter-pk-guard-blind-to-wrapper-modules` in `tickets/implement/`, with this ticket as its `prereq:`. It flips the record entry to `'mirrors'` and moves the wrapper's name-keyed bookkeeping to `finalizeRename`. The gap is recorded in the record's own doc comment, so it is visible at the site rather than only in a ticket.
- **The parity invariant is not in `docs/invariants.md`.** That register is at 11,986 words against a 12,000-word cap `yarn docs:check` enforces, so the entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md` under a new "Module invariant drafted but held back for room" section, drafted and ready to paste once the register is split. The rule itself is stated in prose in `docs/module-capabilities.md` rule 5 and in the `VirtualTableModule` doc comment, so it is discoverable meanwhile — but a reviewer looking for it in the register will not find it, and that is deliberate.
- **Verified by inspection only, not run.** The sites that refuse when `alterTable` is absent and that a wrapped backend used to reach before hitting the wrapper's own refusal: materialized-view maintenance (`materialized-view-helpers.ts` l.1456, l.2937, l.3127, l.3769), `lens-compiler.ts` l.1757, `database.ts` l.1426. Also `anyModuleCanVeto` (`schema/catalog-persistability.ts` l.210), where mirroring only lets it skip work more often, and wrapper-over-wrapper nesting beyond the one `IsolatedTable` test — the structural test covers a single wrapper's surface, not a nested pair's.
- **No test exercises a store-backed `apply schema` primary-key rebuild through the wrapper**, which is a path the batch-hook change newly opens. `yarn test:store` passing shows nothing regressed and that no existing test asserted the old refusal, but the newly-reachable path itself is covered only by the memory-backed parity test.
- **`isolation-module.ts` is now 2,348 lines** (`wc -l`), about 90 longer. It is already listed in `debt-oversized-source-files`; the policy record went into its own file partly for that reason, and the constructor wiring is in three small named methods rather than inline.

## Where a reviewer should push

The structural test's discriminating power is the thing most worth attacking: it asserts presence over a minimal backend and over one carrying a no-op function under every mirrored key, which catches a hook that was forgotten in the constructor but says nothing about whether a *present* hook forwards correctly. The per-hook classifications in `WRAPPER_HOOK_POLICY` are the other judgment call — in particular whether `getMappingAdvertisements`, `notifyLensDeployment`, `onRegister` and `assertCatalogObjectPersistable` should have been mirrored at all, since no engine outcome differs for them today. They were mirrored so the always-present set is exactly the hooks with work of their own, which is a uniformity argument rather than a bug-driven one; `getBestAccessPlan` is the one forward that breaks that uniformity, and carries a `NOTE:` at its site saying why and what would change the call.
