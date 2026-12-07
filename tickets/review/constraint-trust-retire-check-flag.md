description: Review the removal of the switch that let a storage module tell the optimizer never to trust any CHECK rule of its tables. Each CHECK now records its own doubt. The one other job the switch did (letting the module decide what happens to existing rows when a CHECK is added) moved to a new, narrowly named flag. Registering a module that still sets the old switch now fails.
prereq: constraint-trust-lamina-reports-state
architecture: docs/module-capabilities.md#surface-inventory
files:
  - packages/quereus/src/vtab/capabilities.ts (`delegatesAddCheckValidation`, `RETIRED_CAPABILITIES`, `findRetiredCapability`)
  - packages/quereus/src/schema/manager.ts (`rejectRetiredCapability`, called first in `registerModule`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`checkTrusted(check)`, `getTrustedCheckExtraction(tableSchema)`)
  - packages/quereus/src/runtime/emit/add-constraint.ts (`rejectCheckViolatedByExistingRows` now returns `judged`; `engineJudgesAddedCheck`; both arms)
  - packages/quereus/src/runtime/emit/alter-table.ts (`unscannedAddedConstraint`: param `restoring` renamed `unjudged`)
  - packages/quereus/src/runtime/emit/schema-declarative.ts (`revalidateChecksOverRecreatedObjects` marks a skipped CHECK)
  - packages/quereus/src/func/builtins/schema.ts, src/planner/nodes/reference.ts, src/schema/lens-prover.ts (call sites / comments)
  - packages/quereus/test/util/unverified-module.ts (new shared helper)
  - packages/quereus/test/optimizer/check-lift-unverified-module.spec.ts (renamed from check-fold-gated-by-capability.spec.ts)
  - packages/quereus/test/alter-add-constraint.spec.ts, test/capabilities.spec.ts, test/apply-schema-restore.spec.ts, test/optimizer/fk-trust-gated-by-capability.spec.ts (comment only)
  - docs/module-capabilities.md, docs/lens-prover.md, docs/module-authoring-schema-changes.md, docs/module-authoring-transactions.md, docs/optimizer-fd.md, docs/schema-declarative.md, docs/sql-alter.md
----
First of three removal tickets (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Next: `constraint-trust-retire-foreign-key-flag`, then `constraint-trust-retire-module-wide-flags`.

## What changed

**Read side.** `checkTrusted(check)` is now `check.unverified !== true`, with no module parameter. `getTrustedCheckExtraction(tableSchema)` is the cached extraction over trusted CHECKs. The old private `getCheckExtraction`, `EMPTY_CHECK_EXTRACTION` and the module parameters are gone. `TableReferenceNode` no longer passes its module for CHECKs.

**New flag `delegatesAddCheckValidation`** (sibling of `delegatesNotNullBackfill`). When it is set, the engine skips its existing-row scan for `add constraint … check`. `engineJudgesAddedCheck(db, tableSchema)` is the one decision: no scan during an unwind, no scan for a delegating module. `rejectCheckViolatedByExistingRows` returns `judged: boolean`, and each caller acts on it:
- Module-routed arm (module has `alterTable`): the result is ignored. The module's answer carries the CHECK's state through `carryConstraintVerification` (absent = verified).
- Engine-side arm (no `alterTable`): `unscannedAddedConstraint(..., !judged)` registers the CHECK unverified. The parameter was renamed from `restoring` to `unjudged`; the ADD COLUMN inline path still passes `false`, so an inline CHECK on ADD COLUMN is still engine-validated and verified.
- `apply schema`'s re-check over recreated objects: a skipped CHECK is marked through `schemaManager._markConstraintsUnverified`.

**Registration guard.** `SchemaManager.registerModule` calls `rejectRetiredCapability` first, before any hook-up. It throws `MisuseError` naming the module, the key and its replacement when `getCapabilities()` sets a retired key to `true`. `false` or absent registers. The retired keys sit in one table in `vtab/capabilities.ts` (`RETIRED_CAPABILITIES`; the next two tickets add a row each), read through a `Record<string, unknown>` view. A `NOTE:` at the guard records that it checks only once, at registration.

## Tests (added / converted)

- `test/util/unverified-module.ts`: `UnverifiedMemoryModule(kinds?)` marks every NOT NULL column, CHECK and foreign key of each `create` / `alterTable` answer unverified. Each kind can be turned off. The `create` arm marks the schema passed to `super.create`, so the memory module stores and returns the marked schema; nothing reaches into memory internals. The next two tickets will reuse it.
- `optimizer/check-lift-unverified-module.spec.ts`: memory control vs a CHECK-only `UnverifiedMemoryModule`. Pins "everything unverified = the old flag" for the equality CHECK (no EC / FD / binding / domain) and for the lens prover's basis CHECK domain (`lens.getput-lossy` stands). Dropped as restatements: the `v > 0` domain pair (covered by `constraint-verification.spec.ts`'s "unverified CHECK no longer folds") and the `getTrustedCheckExtraction` schema-resolved-module describe, which tested a module parameter that no longer exists.
- `alter-add-constraint.spec.ts`: "a module declaring delegatesAddCheckValidation decides, and its unverified answer is registered" checks that the add succeeds over a violator, `verified` is 0, the violator is still found by a contradicting filter, and forward writes are enforced. "…on a module without alterTable: nobody judges, so the CHECK is registered unverified" covers the engine-side arm.
- `capabilities.spec.ts`: "registration refuses a module that sets a retired capability, naming its replacement" checks that `true` throws `MisuseError` naming both keys and registers nothing, and that `false` registers.
- `apply-schema-restore.spec.ts`: "leaves a CHECK whose module delegates the scan unjudged, and marks it unverified". This test was not in the ticket's list. It pins the third arm, which nothing else exercises: the apply succeeds over a violating row and `check_constraint_info('P').verified` goes to 0.

Validation run: `yarn workspace @quereus/quereus lint` is clean. `yarn workspace @quereus/quereus test` and `yarn test` (all workspaces) pass: quereus 11269 passing, 23 pending, 0 failing. `yarn docs:check` is OK.

## Known gaps / things to look at

- `docs/module-capabilities.md` still names `permitsGrandfatheredCheckViolators` once, in a new paragraph under the signaling table that documents the retired-key refusal. I kept it on purpose so that someone hitting the error finds the doc. Apart from that and the `RETIRED_CAPABILITIES` row, the ticket's grep comes back empty.
- A module that declares the flag and returns the CHECK verified while violators exist is the module's bug. That is documented in the JSDoc and the surface row, and the engine does not check it (the same as `delegatesNotNullBackfill`).
- If an `apply schema` marks a CHECK unverified in its re-check and then fails later (`ruleStillReachingReleasedObject`) and unwinds, the mark stays. That is conservative. I did not add a NOTE for it.
- The isolation wrapper spreads the underlying module's capabilities, so wrapping a module that sets the retired key is refused at the wrapper's registration. This is untested. The isolation README lists no flags, so it was not changed.
- The memory layer manager comments (`vtab/memory/layer/manager.ts` ~:3057, :3103) still say the engine scans "for every module". They do not name the flag, and memory never delegates, so I left them.
- The engine-side mark goes through `unscannedAddedConstraint`, now with a parameter renamed to `unjudged`. Check that the reworded JSDoc reads right for the foreign-key callers too.
