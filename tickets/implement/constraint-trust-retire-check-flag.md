description: Remove the switch that lets a storage module tell the optimizer never to rely on any CHECK rule of its tables, now that each CHECK records its own doubt. Keep the one thing the switch also did that is not about stored rows (letting the module decide what happens to existing rows when a CHECK is added), under a name that says only that, and refuse modules that still set the old switch.
prereq: constraint-trust-lamina-reports-state
architecture: docs/module-capabilities.md#surface-inventory
difficulty: medium
files:
  - packages/quereus/src/vtab/capabilities.ts (`permitsGrandfatheredCheckViolators` :117, the live-gates comment :43, `delegatesNotNullBackfill` JSDoc :62)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`checkTrusted` ~:95-110, JSDoc :52, :86, :176; `getTrustedCheckExtraction`)
  - packages/quereus/src/runtime/emit/add-constraint.ts (`rejectCheckViolatedByExistingRows` :345 and JSDoc :327; `runAddCheckEngineSide` ~:100-130; `runAddConstraintViaModule` ~:255-290)
  - packages/quereus/src/runtime/emit/alter-table.ts (`unscannedAddedConstraint` :110)
  - packages/quereus/src/runtime/emit/schema-declarative.ts (`revalidateChecksOverRecreatedObjects` ~:955)
  - packages/quereus/src/schema/manager.ts (`registerModule` :438 — the guard; `_markConstraintsUnverified`)
  - packages/quereus/src/planner/nodes/reference.ts (:138 comment), packages/quereus/src/schema/lens-prover.ts (:1349, :1428 comments)
  - packages/quereus/src/vtab/memory/layer/manager.ts (:3057, :3103 comments)
  - packages/quereus-isolation/src/isolation-module.ts (`getCapabilities` :740 — spreads the underlying's flags; no change expected)
  - packages/quereus/test/alter-add-constraint.spec.ts (:371-381, :613-640), packages/quereus/test/optimizer/check-fold-gated-by-capability.spec.ts, packages/quereus/test/constraint-verification.spec.ts
  - docs/module-capabilities.md (signaling table :20, surface rows :56-57, § Constraint verification state "What it changes" :79 and "Absent means verified" paragraph), docs/lens-prover.md (:43), docs/module-authoring-schema-changes.md, docs/module-authoring-transactions.md, docs/optimizer-fd.md, docs/schema-declarative.md, docs/sql-alter.md
----
First of three removal tickets planned by `constraint-trust-retire-module-wide-flags` (decided direction: Nathan Allan, 2026-12-01 — keep "declared" apart from "verified"). Then `constraint-trust-retire-foreign-key-flag`, then `constraint-trust-retire-module-wide-flags` (NOT NULL, and the final sweep). Gated on `constraint-trust-lamina-reports-state`: Lamina is the one outside module that sets the flag, and this ticket makes `registerModule` refuse it.

## Design constraints (all three removal tickets)

- Remove a flag in the same change that removes its last reader. Never leave a flag and a state describing the same constraint.
- Do not replace a flag with another module-wide switch that withholds trust. A capability that describes how the module's ALTER behaves is allowed; one that describes its stored rows is not.
- No declaration is weakened: no test or doc may tell a host to declare `null`, drop a CHECK or drop a foreign key because rows might violate it.
- For a module that marks every constraint of every table it hands the engine unverified, planner behaviour on its tables equals today's behaviour under the flag. Pin that with the existing capability-gate spec, converted.

## What the flag does today, and where each job goes

`permitsGrandfatheredCheckViolators` does two jobs:

1. **Read side:** `checkTrusted` (`check-extraction.ts`) is false for every CHECK of a declaring module's table, so `getTrustedCheckExtraction` lifts nothing (no FD, equivalence, constant binding or domain on the table reference; no CHECK domain for the lens prover). → Goes to per-CHECK state: `checkTrusted` becomes `check.unverified !== true`; drop the module parameter from it and from `getTrustedCheckExtraction` if nothing else needs it.
2. **ALTER side:** `rejectCheckViolatedByExistingRows` returns early, so `alter table … add constraint … check` is accepted over violating rows (the module decides). → Stays, as a fixed fact about the module's ALTER, under a new flag **`delegatesAddCheckValidation`**, the sibling of `delegatesNotNullBackfill`. Not folded into `delegatesNotNullBackfill`: each flag names the one engine check it turns off, a module can own one decision and not the other, and folding would rename a flag that is not being retired.

## The new capability: `delegatesAddCheckValidation`

Default/absent: the engine scans existing rows on `add constraint … check` and refuses with `CONSTRAINT` (or `BUSY`) as today. When true, the engine skips that scan and the CHECK's verification state is decided as follows:

- **Module-routed arm** (`runAddConstraintViaModule`, the module implements `alterTable`): the module's answer decides, through the existing carry (`carryConstraintVerification`): the module returns the new CHECK with `unverified: true` unless it established that every stored row satisfies it. Absent means verified, as for every other answer. This is the same contract `delegatesNotNullBackfill` already has for a NOT NULL column (`notNullUnverified`).
- **Engine-side arm** (`runAddCheckEngineSide`, a module without `alterTable`): nobody judged the rows, so the engine registers the new CHECK unverified — add the case to `unscannedAddedConstraint` (or pass the delegation as its own reason).
- **`apply schema`'s re-check of CHECKs over recreated objects** (`revalidateChecksOverRecreatedObjects` → `rejectCheckViolatedByExistingRows`): when the scan is skipped by delegation, mark that CHECK unverified through `schemaManager._markConstraintsUnverified` (nothing re-checked it). Such CHECKs read a subquery and are never lifted, so this changes only what `check_constraint_info(t).verified` reports — which must not say 1 for a CHECK nobody checked.
- During a failed `apply schema`'s unwind the scan already stands down and the restored CHECK is already marked; no change.

Make the "does the engine scan?" decision one small helper so the three call sites cannot disagree. Rewrite the `rejectCheckViolatedByExistingRows` JSDoc paragraph about the opt-out: the engine skipping its scan no longer buys a module-wide lift suppression; the state of the one CHECK records it.

## The registration guard (introduced here, extended by the next two tickets)

`SchemaManager.registerModule` (the single path: `Database.registerModule` and `plugin-helper.ts` go through it) calls `module.getCapabilities?.()` and refuses with `MisuseError` when the result has a retired key set to `true`, naming the module, the key and its replacement. Keep the retired keys in one table (key → replacement text) in `vtab/capabilities.ts` so the next tickets add a row each; this ticket adds `permitsGrandfatheredCheckViolators` → "mark each CHECK unverified (`RowConstraintSchema.unverified`, `setConstraintVerification`); for `add constraint … check` over existing rows declare `delegatesAddCheckValidation`". The key is no longer in the `ModuleCapabilities` type, so read it through a typed record view of the returned object, not `any`.

- `false` or absent is accepted (it claims nothing the engine would misread).
- The isolation wrapper spreads the underlying's capabilities (`IsolationModule.getCapabilities`), so wrapping a module that sets the key is refused at the wrapper's registration too. No change to the wrapper; one line in its README's forwarding paragraph if it lists the flags.
- The three in-tree `getCapabilities` implementations (memory, store, isolation) are pure, so calling it at registration is safe. A module whose answer changes after registration is not re-checked: nothing reads the retired keys any more, so a late `true` is ignored, not misread. Record that as a `NOTE:` at the guard.

## Tests

- **Shared test module.** Add one test helper (for example `test/util/unverified-module.ts`): a `MemoryTableModule` subclass that marks every NOT NULL column, CHECK and foreign key unverified on each `TableSchema` its `create` and `alterTable` return, with options to limit it to some kinds. It reproduces "a module that cannot say anything more precise", and the next two tickets reuse it. If the memory module's `create` result is awkward to post-process, wrap the answer; do not reach into memory-module internals.
- `optimizer/check-fold-gated-by-capability.spec.ts`: convert the "cap on" module to the helper (CHECKs only) with the same expectations — this is the spec that pins "everything unverified equals today's flag". Drop cases that only restate `constraint-verification.spec.ts` (per-CHECK unverified stops the fold) instead of converting them; keep the lens-prover CHECK-domain case (:159) converted. Rename the file/describe so it no longer names the flag.
- `alter-add-constraint.spec.ts` (:371-381, :613-640): the "keeps the accepting behavior" case becomes a module declaring `delegatesAddCheckValidation` whose `alterTable` returns the CHECK unverified: the add succeeds over a violating row, `check_constraint_info(t).verified` is 0, and the contradicted filter is not folded. Add the engine-side arm (a module without `alterTable` declaring the flag): the CHECK is registered unverified.
- One test for the guard: registering a module whose `getCapabilities()` returns `permitsGrandfatheredCheckViolators: true` throws `MisuseError` naming `delegatesAddCheckValidation`; the same with `false` registers.

## Edge cases & interactions

- A CHECK whose module declares `delegatesAddCheckValidation` but returns it verified while a violating row exists: that is the module's bug, exactly as for `delegatesNotNullBackfill`. Documented in the capability's JSDoc and the surface row; no engine check.
- `alter table … add column … check (…)` (inline CHECK on ADD COLUMN): today validated by the engine whatever the flag (the flag only gates `rejectCheckViolatedByExistingRows`). Unchanged; the new flag does not cover it. Inspection.
- Existing tables of a module after the flag is dropped: their CHECKs are verified unless marked. The planner then lifts them — correct for memory/store (they never set the flag); for Lamina, the gate ticket requires it to mark first.
- The memory module's layer manager comments (:3057, :3103) describe the engine-side scan; reword only if they name the flag.
- Catalog import (`importCatalog`) registers tables verified; unchanged, already documented as the module's to mark.
- `quereus-store` and the isolation layer read only constraint names/bodies, never the flag (confirmed in the review of `constraint-trust-check-and-foreign-key-readers`). Grep the other packages for the key name to confirm nothing else sets it.

## TODO

- Remove `permitsGrandfatheredCheckViolators` from `ModuleCapabilities`; add `delegatesAddCheckValidation` with a JSDoc in the `delegatesNotNullBackfill` style; update the live-gates comment.
- `checkTrusted` reads the CHECK's state only; drop unused module parameters and their call-site arguments.
- Add the scan-decision helper; wire the three arms (module-routed, engine-side mark, apply-schema re-check mark).
- Add the retired-keys table and the guard in `SchemaManager.registerModule`, with its `NOTE:`.
- Comments that name the flag: reference.ts :138, lens-prover.ts :1349 / :1428, check-extraction.ts JSDoc, add-constraint.ts JSDoc.
- Tests as above (helper, converted gate spec, alter-add-constraint arms, guard).
- Docs: module-capabilities.md (signaling table, the CHECK surface row becomes the `delegatesAddCheckValidation` row, § Constraint verification state: drop "the predicate also ORs in the module-wide flag" for CHECK and the "unless the module declares `permitsGrandfatheredCheckViolators`" clause, state the delegation contract), lens-prover.md :43, module-authoring-schema-changes.md, module-authoring-transactions.md, optimizer-fd.md, schema-declarative.md, sql-alter.md. `grep -rn "permitsGrandfatheredCheckViolators\|grandfathered CHECK\|grandfathers CHECK" docs packages/*/README.md packages/*/src` must come back empty at the end (other than the retired-keys table).
- Run `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/quereus lint`, `yarn docs:check`; run `yarn test` once at the end (isolation and store packages read capabilities).
