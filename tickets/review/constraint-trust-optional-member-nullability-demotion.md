description: A logical table split across storage tables can put a required column on a part that a row is allowed to lack. Deploying it is now accepted with a warning on any storage module, because the mapping itself says the part may be missing; review the new rule and the record the compiler keeps for it.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens.ts (`LensColumnProvenance.advertisedBy` doc, new `memberColumn`)
  - packages/quereus/src/schema/lens-compiler.ts (`compileDecompositionBody` now returns `{ body, provenance }`; `AdvertisedColumnResolution` 'expr' carries `member`; `nameMatchAgainstMembers` returns `{ expr, member }`; `annotateProvenanceWithAdvertisement` now runs only for override bodies)
  - packages/quereus/src/schema/lens-prover.ts (`buildNullabilityDemotion`, new `readsNotNullColumnOfOptionalMember`, `NOTE:` above `basisPermitsGrandfatheredNotNull`, advisory message in `checkTypeAndNullability`)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (new describe "lens logical NOT NULL on an optional decomposition member — module without capability flags"; suite comment above the NOT NULL section)
  - docs/lens-prover.md (type / nullability row; Grandfathered NOT NULL row), docs/lens-default-mapper.md (EAV / optional member paragraph), docs/lens-constraints.md (row-local NOT NULL sentence), docs/lens.md (`advertised_member` column)
----
Split out of `constraint-trust-retire-module-wide-flags` (point 3). It adds a rule and removes nothing; that plan removes the per-body module rule later.

## What changed

**The rule.** At `apply schema`, `lens.nullability-mismatch` on a `not null` logical column is demoted from the blocking error to the warning when the synthesized decomposition body (a resolved primary-storage advertisement, no `declare lens` override) reads that column unchanged — a plain column reference — from a member that is not the anchor, not an EAV pivot, and advertised `presence: 'optional'`, and that basis column is declared NOT NULL (`ColumnSchema.notNull`, verified or not). It applies on any module; no capability flag is involved.

**One resolution of "which member backs column c".** `compileDecompositionBody` now builds the slot's provenance itself, while it resolves each column: `advertisedBy` = the member it read the column from (explicit mapping, EAV pivot, or the name-matched member), and `memberColumn` = that member's basis column when the projection term is a plain column reference. `resolveAdvertisedColumn` and `nameMatchAgainstMembers` return the member alongside the expression. `annotateProvenanceWithAdvertisement` no longer runs for the decomposition body, only for an override over an advertisement (introspection only, unchanged there). `memberColumn` is never set for an override, so its presence means "synthesized decomposition".

**The prover** (`readsNotNullColumnOfOptionalMember`) reads `columnProvenance[outputIndex]` (provenance order is the body-output order, per `buildOutputIndex`), looks the member up in `slot.advertisement.storage`, checks anchor / EAV / presence, and reads the basis column's `notNull` from the live catalog (`schemaManager.getSchema(member.relation.schema || basisSchemaName).getTable(...)`), so a re-prove after `drop not null` stops demoting. This reason does not need the logical plan, so it still applies if `planLogicalBody` fails.

**Advisory message** now reads "… or the value lives on a decomposition member the mapping declares optional, so a read may yield NULL …". Ack fingerprints do not include the message.

## Behaviour change outside the rule (check it is wanted)

`quereus_effective_lens(...).advertised_member` for a decomposition body is now the compiler's own resolution. Two visible differences from before:
- A name-matched column (no explicit mapping, no EAV) now reports the member it was found on; before it was NULL. The ticket asked for this.
- A table with exactly one EAV pivot but an empty anchor key (the `primary key ()` singleton) used to report the pivot member for every unmapped column, though the body actually name-matched those columns (`eavContext` returns undefined without an anchor key). It now reports the name-matched member. I believe the old value was wrong; no test covered it.

docs/lens.md's `advertised_member` row is updated (it also wrongly said "the existence anchor for an EAV pivot"; the code and tests report the pivot member).

## Test

Added one `it` in `lens-row-local-null-write.spec.ts`, on the plain `AdvertisingModule` (no capability flag) with the file's `split()` advertisement (anchor `W_core (id, name)`, optional `W_tag (id, tag)`), logical `tag text not null`:
- `W_tag.tag text not null` → deploy succeeds; report carries `lens.nullability-mismatch` on `tag` with severity `warning`; an insert through the lens with `tag = null` rejects as `NOT NULL constraint failed: W.tag` (forward writes still enforce on a plain module).
- `W_tag.tag text null` → deploy fails with `[lens.nullability-mismatch] … 'W.tag'`.
- Same tables (tag NOT NULL) through a hand-authored `left join` override → deploy fails the same way. This case also exercises the override path where `advertisedBy` is set by `annotateProvenanceWithAdvertisement` but `memberColumn` is not.

Verified the test reproduces the gap: with the new reason disabled, the first case fails ("the deploy succeeds: expected QuereusError … to equal undefined").

Validation run: `yarn workspace @quereus/quereus test` (11257 passing, 23 pending) and `yarn workspace @quereus/quereus lint` (exit 0).

## Not covered by a test (checked by inspection)

- Mandatory member, anchor column, EAV pivot column, computed backing expression (`upper(tag)`): excluded by `readsNotNullColumnOfOptionalMember`'s conditions (`memberColumn` is undefined for a subquery or computed expression; the member checks cover the rest).
- A column name-matched (not explicitly mapped) onto an optional member: demoted the same way, since `nameMatchAgainstMembers` now supplies the member and the plain column.
- A sparse override that gap-fills from the advertisement: `compileOverrideBody`'s provenance never sets `memberColumn`, so the rule does not apply.
- Re-prove (`currentLensVerdict` → `reproveSlot`) reads the same slot provenance and the live basis column, so it gives the same answer, and stops demoting after `drop not null` on the member column.
- Write enforcement: `classifyNotNullConstraint` classifies `enforced-row-local` whenever the body output is nullable, and the optional member's column is a plain column projection so `isReconstructibleColumn` holds; no `lens.unrealizable-constraint`.

## Known gaps / for the reviewer

- The existing decomposition NOT NULL write suites in the same spec still use `GrandfatheredAdvertisingModule`; per the plan they move off the flag module in `constraint-trust-retire-module-wide-flags`. Only the suite comment above them was updated, because it said a grandfathered basis was the only way to deploy this shape.
- The prover resolves the member's basis table with a direct schema-manager lookup instead of the compiler's private `resolveBasisRelation`, to avoid importing from `lens-compiler.ts` (which already imports the prover). It does the same thing; the two could share a helper if a third caller appears.
