description: Removed the switch that let a storage module tell the optimizer never to rely on any foreign key touching its tables. Each foreign key now records its own doubt, a module that loses parent rows behind the engine's back marks the foreign keys that point at them, and registering a module that still sets the old switch fails.
prereq: constraint-trust-retire-check-flag
architecture: docs/module-capabilities.md#surface-inventory
files:
  - packages/quereus/src/vtab/capabilities.ts (flag removed from `ModuleCapabilities`; `RETIRED_CAPABILITIES` gains `permitsOrphanedForeignKeyRows`; live-gate comments; `CapabilityProvider` JSDoc)
  - packages/quereus/src/planner/util/ind-utils.ts (`foreignKeyTrusted(fk)`; `permitsOrphans` gone; `lookupCoveringFK` lost `parentModule`; the `NOTE:` moved to `fkChildNullable`)
  - packages/quereus/src/func/builtins/schema.ts (`foreign_key_info.verified` call)
  - packages/quereus/src/planner/nodes/reference.ts, src/planner/analysis/coverage-prover.ts, src/planner/rules/join/rule-fanout-lookup-join.ts, src/schema/lens-compiler.ts (comments only)
  - packages/quereus/test/optimizer/fk-trust-unverified-module.spec.ts (replaces fk-trust-gated-by-capability.spec.ts), packages/quereus/test/capabilities.spec.ts (guard test)
  - docs/invariants.md (OPT-059), docs/module-capabilities.md, docs/mv-constraints.md, docs/mv-maintenance.md, docs/optimizer-fd.md, docs/optimizer-joins.md, docs/optimizer-rule-families.md, docs/optimizer-rules.md
----
Second of three removal tickets (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Previous: `constraint-trust-retire-check-flag`. Next: `constraint-trust-retire-module-wide-flags` (NOT NULL flag).

## What shipped

- **Read side.** `foreignKeyTrusted(fk)` is `fk.unverified !== true`, with no schema or module parameters. `permitsOrphans` is gone. `lookupCoveringFK` lost its `parentModule` parameter. `childModule` stays on `lookupCoveringFK` and `seedTableForeignKeyInds` because `fkChildNullable` still reads `permitsGrandfatheredNotNullViolators` through it, and `TableReferenceNode` still passes its module for that reason. The seeder now checks trust before it resolves the parent, so an untrusted FK skips the parent lookup.
- **The `NOTE:`** about the two producers reading off different module objects now applies only to the nullability bit. It was trimmed and moved to `fkChildNullable`, and the next ticket removes it together with the module parameter.
- **Registration guard.** `permitsOrphanedForeignKeyRows` is in `RETIRED_CAPABILITIES`, with the replacement text the ticket specified. `registerModule` refuses a module that sets it to `true`.
- **Parent-side responsibility** (the one place behaviour moves to the module) is documented in module-capabilities.md § Constraint verification state, as a new paragraph after *Reporting it*. A module that removes, or may have removed, parent rows the engine did not see marks every referencing FK through `getReferencingForeignKeys` + `setConstraintVerification`, whichever module owns the child table. The paragraph also covers two other cases. A child table created later starts verified, which is correct. Ingestion-seam deletes are the engine's to mark. The same point is made in the retired-flags paragraph near the top of the doc.
- **`foreign_key_info(t).verified`** now reports the FK's state alone. An FK whose parent sits on a module that used to set the flag now reads 1 unless someone marks it. This is the intended behaviour change.
- **Docs.** OPT-059 now has no module clause; its number and title are unchanged and its body got shorter, and `docs:check` passes. In module-capabilities.md the signaling table has four live flags, the FK surface row is removed, the "What it changes" intro ORs a module flag in for NOT NULL only, and the binding-gates paragraph says "Four flags". The other six docs lost their flag clauses.
- **Fixed in passing.** module-capabilities.md pointed at `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`, which no longer exists. The work it named now lives in `tickets/backlog/feat-ingestion-seam-marks-broken-constraints.md`, and the link points there.
- Final grep `permitsOrphanedForeignKeyRows|orphan-permitting` over `docs packages/*/README.md packages/*/src` finds only two hits: the `RETIRED_CAPABILITIES` row and the module-capabilities.md paragraph that lists retired flags. The CHECK flag has the same two hits, and the CHECK review accepted them.

## Tests

`test/optimizer/fk-trust-unverified-module.spec.ts` replaces `fk-trust-gated-by-capability.spec.ts`. The fixture `setupParChi` adds the orphan with `foreign_keys` off. It then puts each FK back to the state it had *before* that write, so a case differs from its memory control only by what the module reported. The old fixture reset everything to verified, which would have erased the module's own marking. `chi` now carries a second FK, to `sib`, which acts as the sibling.

- INNER control (memory, verified FK): the join is eliminated and the orphan leaks. This is the baseline for the next two tests.
- INNER, child module reports every FK unverified (`UnverifiedMemoryModule`, foreign keys only): the join survives and the orphan is dropped. Pins "everything unverified equals the old flag".
- INNER, parent side marks the FKs that reference it (`parentRowsRemovedUnseen` helper calls `getReferencingForeignKeys` + `setConstraintVerification`): the join survives, and the sibling FK's join is still eliminated with the correct result. Converted from the old :148.
- LEFT join with every FK unverified still eliminates: the at-most-one claim is not gated.
- Semi-join: memory control plus the child-module case.
- Unit test: after parent-side marking, `lookupCoveringFK` and `seedTableForeignKeyInds` both skip the marked FK and keep the sibling. Converted from the old :274 and :282.
- Fan-out with every FK unverified: the branches cluster as `cross` and the cluster is not dropped. This is the only test of the case where `checkFkPkAlignment` holds but `lookupCoveringFK` returns nothing. The nullable-FK case is a separate test in parallel-fanout.spec.ts.
- `capabilities.spec.ts` guard test: one more assertion, that the new key is refused and the error message names `getReferencingForeignKeys`.

**Dropped, not converted.** A reviewer may want any of these back.
- Anti-join pair: OPT-059's guard in `constraint-verification.spec.ts` already pins this.
- TableReferenceNode "construction-resolved module" pair: it proved the node passed its own module *for trust*, and no module is read for trust any more.
- Module-less schemas: the gate reads no module now.
- Self-referencing FK: the ticket says this needs no special case.
- Composite FK: the gated half is trivial now, and permutation rejection is covered in `ind-existence.spec.ts` and `rule-join-elimination.spec.ts`.
- Multi-hop chain: same producer and same predicate as the single-hop INNER case.
- Fan-out control (`atMostOne-inner`): covered by parallel-fanout.spec.ts.

**Runs.** `yarn workspace @quereus/quereus test`: 11257 passing, 23 pending, 0 failing. The drop of 12 from 11269 is the 20 old tests replaced by 8. `yarn workspace @quereus/quereus lint` is clean, and `yarn docs:check` passes.

## Known gaps / for the reviewer

- Nothing in this repo removes parent rows out of the engine's sight, so the parent-side protocol is exercised only by the test helper. Lamina is the real consumer and must adopt it; its board already requested this change.
- The test helper `parentRowsRemovedUnseen` lives in the spec, not in `test/util/unverified-module.ts`, because only this spec uses it. Move it if the next ticket wants it.
- I did not check other workspaces' tests. Nothing outside `packages/quereus` references the flag or the changed signatures (grep across `packages/`).

## Review findings

Reviewed the diff of `ticket(implement): constraint-trust-retire-foreign-key-flag` before reading the handoff.

- **Correctness of the read side.** `foreignKeyTrusted(fk)` is now a one-line predicate. Every caller was checked: the four `lookupCoveringFK` callers (join elimination, fan-out, semi and anti FK folds, coverage prover) take five arguments, `seedTableForeignKeyInds` gates before resolving the parent, and `foreign_key_info` calls the new signature. `git grep` finds no other caller and no other in-tree module that ever set the flag (`git grep` at `HEAD~1` outside `packages/quereus`), so no in-tree behaviour regresses. No defect found.
- **Registration guard.** The `RETIRED_CAPABILITIES` entry and its test assertion are correct. The replacement text names `getReferencingForeignKeys`. No defect found.
- **Parent-side protocol.** Checked that a module can follow it with public API alone. `getReferencingForeignKeys` and `setConstraintVerification` are public. `setConstraintVerification` addresses foreign keys by name. Every SQL path mints a name for an unnamed foreign key (`mintForeignKeyConstraintName`), so engine-built schemas always have one. Only a hand-built `TableSchema` with a nameless foreign key could not be marked this way. That limit predates this ticket and applies equally to CHECKs, so no action was taken.
- **Docs (fixed inline).** The new paragraph in docs/module-capabilities.md said parent rows deleted through the ingestion seam "are the engine's to mark". The paragraph above it says the engine does not mark them yet, because the work is parked in `feat-ingestion-seam-marks-broken-constraints`. The sentence now says "which it does not do yet", so a module author does not read it as a guarantee that holds today. The other touched docs (invariants OPT-059, mv-constraints, mv-maintenance, optimizer-fd, optimizer-joins, optimizer-rule-families, optimizer-rules) were grepped for leftover "either side's module" or flag wording. Nothing stale remains.
- **Comments and hygiene.** The moved `NOTE:` at `fkChildNullable` correctly narrows the module-object concern to the nullability bit. The `CapabilityProvider` JSDoc no longer lists consumers, which avoids drift. `ind-utils.ts` got shorter. No narrated comments were added.
- **Tests.** Each kept test pins a distinct contract: the module-reported state, the documented parent-side protocol (including that a sibling FK is unaffected), the ungated at-most-one claim, the semi fold, and the fan-out `cross` fallback. The producer-level unit test stays because it is the only direct check that `seedTableForeignKeyInds` skips an unverified FK; `inclusion-dependencies.spec.ts` has no such case. I agree with the list of dropped tests: each one covered a module read that no longer exists, or is pinned elsewhere. No tests were added or cut.
- **Tripwires:** none new. The existing `NOTE:` at `fkChildNullable` is the only one, and `constraint-trust-retire-module-wide-flags` removes it.
- **Error handling, performance, resource cleanup:** nothing in scope. The change removes code, and the seeder now skips the parent lookup for an untrusted FK, which is a small saving.
- **Runs.** `yarn workspace @quereus/quereus lint` is clean. `yarn docs:check` passes; it warns that invariants.md is 24 words under its cap, and this ticket made that file shorter. `yarn workspace @quereus/quereus test` gives 11257 passing, 23 pending, 0 failing.
