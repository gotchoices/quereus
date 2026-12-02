description: A logical table split across storage tables can put a required column on a part that a row is allowed to lack. Deploying it today is refused unless the storage module claims it never vouches for NOT NULL anywhere. Accept it with a warning on any module, because the mapping itself says the part may be missing.
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`buildNullabilityDemotion` ~:648, `basisPermitsGrandfatheredNotNull` ~:622 and its `NOTE:`, `checkTypeAndNullability` ~:672 — the advisory message)
  - packages/quereus/src/schema/lens-compiler.ts (`compileDecompositionBody` ~:780, `resolveAdvertisedColumn` ~:1080, `nameMatchAgainstMembers`, `annotateProvenanceWithAdvertisement` ~:2058, the `fromDecomposition` flag ~:152)
  - packages/quereus/src/schema/lens.ts (`LensColumnProvenance.advertisedBy` :64, `LensSlot`)
  - packages/quereus/src/vtab/mapping-advertisement.ts (`DecompositionMember.presence` :94)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (the decomposition shape :475 — reference only; it keeps its flag module until `constraint-trust-retire-module-wide-flags`)
  - docs/lens-prover.md (type / nullability row :29, Grandfathered NOT NULL row :44), docs/lens-default-mapper.md (optional members, :37), docs/lens-constraints.md
----
Split out of the plan `constraint-trust-retire-module-wide-flags` (point 3). It lands before the flag removal and adds a rule; it removes nothing.

## Background

At `apply schema` of a logical schema the lens prover reports `lens.nullability-mismatch` when a `not null` logical column is fed by a nullable body expression and has no default. That is a deploy-blocking error, demoted today to an acknowledgeable warning for two reasons (`buildNullabilityDemotion`):

- **per column:** the body output type is "declared NOT NULL, unverified" (`isUnverifiedNotNull`) — the stored rows just are not checked;
- **per body:** every table the body reads belongs to a module declaring `permitsGrandfatheredNotNullViolators`.

The per-body reason is the only thing that admits the decomposition shape Lamina uses: a module advertises (`MappingAdvertisement`) that a logical table is split over an anchor table and per-column member tables, a member with `presence: 'optional'` is outer-joined onto the anchor by the synthesized body (`compileDecompositionBody`), and a logical row that lacks that member reads NULL there. The outer join drops the "declared" mark (`nullSupplied`), so the per-column reason cannot see it. When the module flag is retired the per-body reason goes, so this case needs a rule of its own, and it should not depend on the module at all.

## The rule

A `lens.nullability-mismatch` on logical column `c` is the advisory, not the error, when all of these hold:

- the slot's body is the synthesized decomposition (no hand-authored override: the compiler's `fromDecomposition` case);
- the member the synthesized body reads `c` from — through the advertisement's explicit column mapping, or through the name-match fallback the compiler applies — is not the anchor, is not an EAV pivot member, and is advertised `presence: 'optional'`;
- its backing expression is a plain column reference, and that basis column is declared NOT NULL (`ColumnSchema.notNull`, verified or not).

Why: the advertisement declares that a logical row may lack that member. A NULL in `c` can then come only from that declared absence (the basis column itself is declared NOT NULL), which is the same situation as a declared-but-unverified NOT NULL: forward writes through the lens are held to the logical NOT NULL (the obligation classifies `enforced-row-local` whenever the body output is nullable, any module — `classifyNotNullConstraint`), while rows written past the lens may lack the member.

What stays the error: an author-written outer join (a hand-authored override body), a member column declared `null` (then a present member row may hold NULL, and the logical declaration contradicts the basis declaration as in any single-source lens), a mandatory member, an EAV-backed column (`docs/lens-default-mapper.md` documents that an entity with no triple for an attribute reads NULL and the deploy fails), and a backing expression that is not a plain column reference.

The decision is made from compile-time facts, so the compiler should record it on the slot rather than the prover re-deriving the member resolution: for example, have the decomposition compile record per logical column the member it read the column from (extending `advertisedBy`, which today is set only for explicit mappings and the sole EAV member, to the name-matched member too), and have the prover look up that member's `presence`, its EAV-ness and the basis column's declaration. Pick whichever keeps one resolution of "which member backs column `c`"; do not write a second resolver in the prover.

The per-body module rule stays in place for now; `constraint-trust-retire-module-wide-flags` removes it. Update the `NOTE:` above `basisPermitsGrandfatheredNotNull`: the optional-member case is now covered by this rule; what the per-body rule still adds is only over-demotion (`nullif`, a table-valued function source) in an all-declaring body.

Reword the advisory message to cover the new reason too (for example: "… the stored rows it reads are not verified to have a value, or the value lives on a decomposition member the mapping declares optional, so a read may yield NULL. Forward writes through the lens still enforce the declared NOT NULL."). Acknowledgment fingerprints do not include the message, so existing acks keep matching.

## Edge cases & interactions

- Mandatory member, anchor column, EAV pivot column, override body, member column declared `null`, backing expression `upper(tag)`: no change, error as today. Verified by the rule's conditions (inspection) and by the negative cases in the test below.
- A column name-matched (not explicitly mapped) onto an optional member: demoted, same as an explicit mapping. Inspection that the recorded member comes from the compiler's own resolution.
- A sparse override that gap-fills from the advertisement: the compiled body is the merged override, not `compileDecompositionBody`; the rule does not apply (the author wrote a join). Inspection.
- Re-prove after a basis change (`currentLensVerdict` → `reproveSlot`) runs the same `checkTypeAndNullability`; the recorded member data is on the slot, so a re-prove gives the same answer. Inspection.
- A basis column whose `not null` is later dropped (`alter column … drop not null`): the next re-prove sees `notNull` false and the column is no longer demoted; a re-prove never blocks, it logs (documented in lens-prover.md § When the verdict is recomputed). Inspection.
- Write enforcement: the logical NOT NULL obligation already classifies `enforced-row-local` for a nullable body output on any module; the existing write suites in `lens-row-local-null-write.spec.ts` cover the seams. No change needed; confirm by reading `classifyNotNullConstraint`.
- `quereus_lens_advisories` and the deploy report show the demoted diagnostic; `error-on: lens.nullability-mismatch` still escalates it. No change.

## Test

One test (new `it` in an existing lens prover spec, or beside the decomposition cases in `lens-row-local-null-write.spec.ts`), on a plain memory module that advertises a decomposition (the `AdvertisingModule` pattern, no capability flag): anchor `W_core (id, name)`, optional member `W_tag (id, tag)` with `tag` declared NOT NULL, logical `tag text not null`. Expected: `apply schema` succeeds and reports `lens.nullability-mismatch` with severity `warning`. Contrast cases in the same test: the member column declared `tag text null` → the deploy fails with `lens.nullability-mismatch`; the same tables read through a hand-authored override body with a `left join` → fails. Before this change the first case fails on a plain module, so the test reproduces the gap.

## TODO

- Record, at decomposition compile time, the member each logical column is read from (one resolution shared with the body compiler).
- Add the optional-member reason to `buildNullabilityDemotion`; reword the advisory message.
- Update the `NOTE:` above `basisPermitsGrandfatheredNotNull`.
- Docs: lens-prover.md (type / nullability row; Grandfathered NOT NULL row — add the optional-member reason), lens-default-mapper.md (optional members: a `not null` logical column on an optional member deploys with the advisory; writes through the lens enforce it), lens-constraints.md if it restates the demotion reasons.
- Add the test above; run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
