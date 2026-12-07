description: Removed the switch that let a storage module tell the optimizer never to trust any CHECK rule of its tables. Each CHECK now records its own doubt, a new narrowly named flag lets a module judge existing rows when a CHECK is added, and registering a module that still sets the old switch fails.
prereq: constraint-trust-lamina-reports-state
architecture: docs/module-capabilities.md#surface-inventory
files:
  - packages/quereus/src/vtab/capabilities.ts (`delegatesAddCheckValidation`, `RETIRED_CAPABILITIES`, `findRetiredCapability`)
  - packages/quereus/src/schema/manager.ts (`rejectRetiredCapability`, called first in `registerModule`)
  - packages/quereus/src/planner/analysis/check-extraction.ts (`checkTrusted(check)`, `getTrustedCheckExtraction(tableSchema)`)
  - packages/quereus/src/runtime/emit/add-constraint.ts (`rejectCheckViolatedByExistingRows` returns `judged`; `engineJudgesAddedCheck`)
  - packages/quereus/src/runtime/emit/alter-table.ts (`unscannedAddedConstraint`, param `unjudged`)
  - packages/quereus/src/runtime/emit/schema-declarative.ts (`revalidateChecksOverRecreatedObjects` marks a skipped CHECK)
  - packages/quereus/src/vtab/memory/layer/manager.ts (comments only, review pass)
  - packages/quereus/test/util/unverified-module.ts, test/optimizer/check-lift-unverified-module.spec.ts, test/alter-add-constraint.spec.ts, test/capabilities.spec.ts, test/apply-schema-restore.spec.ts
  - docs/module-capabilities.md, docs/lens-prover.md, docs/module-authoring-schema-changes.md, docs/module-authoring-transactions.md, docs/optimizer-fd.md, docs/schema-declarative.md, docs/sql-alter.md
----
First of three removal tickets (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Next: `constraint-trust-retire-foreign-key-flag`, then `constraint-trust-retire-module-wide-flags`.

## What shipped

Implemented in `ticket(implement): constraint-trust-retire-check-flag`.

- **Read side.** `checkTrusted(check)` is `check.unverified !== true`, with no module parameter; `getTrustedCheckExtraction(tableSchema)` is the cached extraction over trusted CHECKs. The module-wide gate (`permitsGrandfatheredCheckViolators`, `EMPTY_CHECK_EXTRACTION`, the module parameters) is gone, and `TableReferenceNode` no longer passes its module for CHECKs.
- **`delegatesAddCheckValidation`** (sibling of `delegatesNotNullBackfill`) skips the engine's existing-row scan for `add constraint … check`. `engineJudgesAddedCheck` is the single decision (no scan during an unwind or for a delegating module); `rejectCheckViolatedByExistingRows` returns whether it judged. The module-routed arm takes the CHECK's state from the module's answer; the engine-side arm (no `alterTable`) registers an unjudged CHECK unverified; `apply schema`'s re-check over recreated objects marks a skipped CHECK unverified. An inline CHECK on ADD COLUMN is still engine-validated.
- **Registration guard.** `SchemaManager.registerModule` refuses (`MisuseError`, naming the key and its replacement) a module whose `getCapabilities()` sets a retired key to `true`, before anything is registered. Retired keys live in one table, `RETIRED_CAPABILITIES`, which the next two tickets extend.
- **Test helper.** `test/util/unverified-module.ts` (`UnverifiedMemoryModule`) marks NOT NULL / CHECK / foreign keys of each `create` / `alterTable` answer unverified, per kind; reused by the next two tickets.

## Review findings

Read the implement diff first, then the handoff; ran `yarn workspace @quereus/quereus lint` (clean) and `yarn workspace @quereus/quereus test` (11269 passing, 23 pending, 0 failing) after the review edits.

**Correctness — checked, no defect found.**
- All three callers of `rejectCheckViolatedByExistingRows` act on its result consistently: engine-side arm passes `!judged` (same as the old `_isSchemaUnwinding()` when not delegating); module-routed arm keeps `restoring` for the unwind mark and leaves delegated state to the module's answer; `apply schema` re-check marks on `!judged`. During an unwind, the re-check does not run with a fresh scan either way, so the extra mark there is moot.
- `_markConstraintsUnverified` resolves a stale `reaching.table` against the live record, so marking one CHECK and then visiting another CHECK of the same table in the same loop is safe.
- A non-row-invariant CHECK on a delegating module gets marked unverified even though the engine would not have scanned it for a non-delegating module either. Harmless: such CHECKs are never lifted, so only `check_constraint_info.verified` differs. Left as is.
- `registerModule` guard runs before the replace-warning and the `modules.set`, and `Database.registerModule` routes through it, so no other registration path bypasses it. The isolation wrapper spreads the underlying capabilities, so a wrapped module setting the retired key is refused at the wrapper's registration — the intended outcome; not separately tested (wiring).
- No workspace package outside `packages/quereus` set the retired key (grep across `packages/` and `docs/`); only the doc paragraph explaining the refusal, the `RETIRED_CAPABILITIES` row, the `rejectRetiredCapability` JSDoc and the registration test name it.

**Docs — checked every file the diff touched plus `sql-alter.md`, `optimizer-fd.md`, `module-authoring-*.md`.** All reflect the new flag and per-CHECK state. Two stale comments in `vtab/memory/layer/manager.ts` (the `addConstraint` overview and the CHECK arm's JSDoc) still said the engine scans "for every module"; fixed inline to say "every module that does not declare `delegatesAddCheckValidation`, which memory never does". The reworded `unscannedAddedConstraint` JSDoc reads correctly for its foreign-key callers.

**Tripwire parked.** An `apply schema` that marks a CHECK unverified in its re-check and then fails and unwinds keeps the mark (the undo journal restores declarations, not state). Conservative — the CHECK only stops lifting. Recorded as a `NOTE:` at the mark site in `revalidateChecksOverRecreatedObjects` (`runtime/emit/schema-declarative.ts`); the handoff had left it unrecorded.

**Tests — kept all added/converted tests.** Each pins a distinct contract: the registration refusal (MisuseError, both keys named, nothing registered, `false` passes); each of the three arms of the delegation (module-routed, engine-side without `alterTable`, `apply schema` re-check), the last being the only coverage for that arm; the module-wide-equivalence pins for the equality-CHECK lift and the lens prover's basis domain, which `constraint-verification.spec.ts` does not cover. The memory control cases are the comparison baseline for their paired negatives, not restatements. No test added: the review edits are comments only.

**Type safety / hygiene.** `findRetiredCapability` reads retired keys through a `Record<string, unknown>` view, the narrowest cast that still lets the type drop the key; no `any`. File sizes unchanged in substance. Two tiny delegating-module test doubles (`alter-add-constraint.spec.ts`, `apply-schema-restore.spec.ts`) differ on purpose — one must also mark CHECKs unverified, the other must not — so not merged.

**Accepted by design, not re-filed.** A delegating module that returns the CHECK verified while violators exist is the module's bug; the engine does not check it, the same as `delegatesNotNullBackfill`, and both the JSDoc and the surface-inventory row say so.

**No tickets filed.** Nothing found met the filing bar.
