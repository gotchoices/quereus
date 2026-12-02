description: A logical table split across storage tables can put a required column on a part that a row is allowed to lack. Deploying it is now accepted with a warning on any storage module, because the mapping itself says the part may be missing.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens.ts (`LensColumnProvenance.advertisedBy` doc, new `memberColumn`)
  - packages/quereus/src/schema/lens-compiler.ts (`compileDecompositionBody` returns `{ body, provenance }`; `resolveAdvertisedColumn` / `nameMatchAgainstMembers` return the member; `annotateProvenanceWithAdvertisement` runs only for override bodies)
  - packages/quereus/src/schema/lens-prover.ts (`buildNullabilityDemotion`, `readsNotNullColumnOfOptionalMember`, advisory message)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (describe "lens logical NOT NULL on an optional decomposition member — module without capability flags")
  - docs/lens-prover.md, docs/lens-default-mapper.md, docs/lens-constraints.md, docs/lens.md, docs/module-capabilities.md
----
Split out of `constraint-trust-retire-module-wide-flags` (point 3). That plan removes the per-body module-flag rule later; this ticket only adds a rule.

## What landed

At `apply schema`, `lens.nullability-mismatch` on a `not null` logical column is demoted from error to warning when the synthesized decomposition body (resolved primary-storage advertisement, no `declare lens` override) reads that column through a plain column reference from a member that is not the anchor, not an EAV pivot, and advertised `presence: 'optional'`, and that basis column is declared NOT NULL. No capability flag is involved. The compiler now records, while building the decomposition body, which member each logical column is read from (`advertisedBy`) and, for a plain column reference, the member's basis column (`memberColumn`); the prover reads those from the slot's provenance and checks the basis column's declaration in the live catalog at each proof. Forward writes through the lens still enforce the logical NOT NULL.

Visible side effect: `quereus_effective_lens(...).advertised_member` for a decomposition body now reports the compiler's own resolution — a name-matched column reports the member it was found on (was NULL), and the singleton (`primary key ()`) + single EAV pivot case reports the name-matched member instead of the pivot the body never used. docs/lens.md describes the new values.

## Review findings

Read the `ticket(implement): constraint-trust-optional-member-nullability-demotion` diff before the handoff, then the surrounding code in lens-compiler.ts, lens-prover.ts, `currentLensVerdict` / `reproveSlot`, and every consumer of `columnProvenance` / `advertisedBy`.

**Correctness / soundness — checked, no defect found.**
- The demotion only admits a NULL that comes from the member being absent: a present member row cannot hold NULL in a declared-NOT-NULL column except when that declaration is unverified, which the existing per-column reason already demotes. Member column declared `null`, mandatory member, anchor, EAV pivot, computed mapping (`memberColumn` undefined for non-column expressions) and any override body (`memberColumn` never set there) all stay the error. Name-match resolves anchor first, so a column present on both the anchor and an optional member is attributed to the anchor and not demoted.
- Indexing `columnProvenance` by body-output index is the established convention (`buildOutputIndex`, `authoredForwardMap`), and the decomposition body's columns are emitted in provenance order.
- The prover's basis lookup (`schemaManager.getSchema(member.relation.schema || basisSchemaName)`) resolves the same table as the compiler's `resolveBasisRelation` (the compiler's `basis.schema` is itself `schemaManager.getSchema(...)`). A member relation that is a basis view (`getTable` undefined) is not demoted — conservative.
- Re-prove after `drop not null` on the member column: `reproveSlot` only logs re-prove errors and records obligations; the NOT NULL obligation's classification (`enforced-row-local` whenever the output is nullable) does not depend on the demotion, so writes are unaffected either way. Consistent with the docs; no test added since the only observable effect is a log line.
- No other consumer of `advertisedBy` besides `quereus_effective_lens` (explain.ts), so the attribution change has no behavioural effect beyond introspection. Agree with the implementer that the old singleton+EAV attribution was wrong.

**Docs — one stale sentence fixed.** docs/module-capabilities.md (`permitsGrandfatheredNotNullViolators` row) still said the per-body flag rule "covers … an outer-joined optional member"; reworded to say that case is now demoted on any module without the flag, with a link to the coverage checklist. The other four docs touched by the implement commit read correctly.

**Type safety / hygiene — one minor fix.** Removed an unneeded `as AST.ColumnExpr` cast in `compileDecompositionBody` (the `type === 'column'` check narrows the union). Comments in the diff explain why, not what. File sizes unchanged in any meaningful way.

**DRY — tripwire.** The prover's member-table lookup duplicates the compiler's private `resolveBasisRelation` because the compiler imports the prover. Parked as a `NOTE:` above the lookup in `readsNotNullColumnOfOptionalMember` (share a helper if a third caller appears).

**Tests.** The single added `it` pins the three branches that matter (NOT NULL member column → warning and write still rejects NULL; nullable member column → error; authored outer join → error) and the implementer confirmed it fails with the rule disabled. Kept as is; nothing to cut, nothing added. Existing decomposition NOT NULL write suites still use `GrandfatheredAdvertisingModule`; moving them off the flag module belongs to `constraint-trust-retire-module-wide-flags`, as the plan says.

**Performance / resource cleanup / error handling.** Nothing new: the optional-member check runs only on a nullability mismatch and does one catalog lookup; no resources acquired; no new error paths.

**Validation.** `yarn workspace @quereus/quereus lint` exit 0; `yarn workspace @quereus/quereus test` 11257 passing, 23 pending, after the review edits.
