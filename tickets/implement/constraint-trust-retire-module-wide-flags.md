description: Remove the last of the three switches: the one that lets a storage module tell the optimizer never to rely on any NOT NULL of its tables, now that each column records its own doubt. With it go the engine's module-wide fallback rule for lens deploys and the last wording about the switches in the docs.
prereq: constraint-trust-retire-foreign-key-flag, constraint-trust-optional-member-nullability-demotion
architecture: docs/module-capabilities.md#surface-inventory
difficulty: hard
files:
  - packages/quereus/src/vtab/capabilities.ts (`permitsGrandfatheredNotNullViolators` :183, `columnNeverNullOnRead` :241 and its module parameter, `permitsGrandfatheredNotNull` :259, the live-gates comment :43, `delegatesNotNullBackfill` JSDoc :62-88, the retired-keys table)
  - packages/quereus/src/planner/type-utils.ts (`relationTypeFromTableSchema` :18, `tableColumnReadType` :156 — module parameters), packages/quereus/src/planner/nodes/reference.ts (:83, passes `vtabModule`), packages/quereus/src/planner/util/ind-utils.ts (`fkChildNullable` :197 and the remaining module parameters of `lookupCoveringFK` / `seedTableForeignKeyInds`)
  - packages/quereus/src/schema/lens-prover.ts (`basisPermitsGrandfatheredNotNull` ~:622 and its `NOTE:`, `buildNullabilityDemotion` ~:648, the advisory message ~:700, comments :2161, :2295)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts (:393 comment), packages/quereus/src/schema/column.ts, packages/quereus/src/schema/derivation.ts (comments)
  - packages/quereus/test: alter-add-column-delegate.spec.ts (:40-90 `TotalMemoryModule`), lens-row-local-null-write.spec.ts (:55-71, :475-, :610-), lens-rowlocal-grouped-probe.spec.ts (:50), declared-nullability.spec.ts (:21, :71), maintained-table-declared-nullability.spec.ts (:17, :26), constraint-verification.spec.ts (:25), lens-ack.spec.ts (:369 comment), logic/55.0.1-lens-prover-nullability.sqllogic (header)
  - docs/module-capabilities.md, docs/lens-prover.md (:29, :44), docs/lens-constraints.md (:19, :40, :49), docs/lens-default-mapper.md (:37), docs/materialized-views.md, docs/optimizer-rule-families.md, docs/sql-alter.md, docs/sql-ddl.md (:467), docs/types-inference.md, docs/usage-types.md, docs/module-authoring-schema-changes.md, docs/design-isolation-layer.md
  - tickets/backlog/feat-constraint-trust-refresh-declares-unverified-not-null.md (names the flag in its scenario)
----
Last of three removal tickets planned here, in plan stage, under this slug (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"; request from Lamina's board, ticket `per-constraint-trust-state-replaces-grandfathering-flags`). The CHECK and foreign-key flags went in `constraint-trust-retire-check-flag` and `constraint-trust-retire-foreign-key-flag`; the lens rule that replaces the per-body demotion for Lamina's decomposition shape landed in `constraint-trust-optional-member-nullability-demotion`. The key-correlation switch the plan also covered follows in `constraint-trust-key-correlation-reads-column-state`.

The design constraints from `constraint-trust-retire-check-flag` apply: remove the flag with its last reader; no replacement module-wide switch; no weakened declaration in any test or doc; planner behaviour for a module that marks every NOT NULL column unverified equals today's under the flag.

## What the flag does today, and where each job goes

`permitsGrandfatheredNotNullViolators` has two readers, both through `permitsGrandfatheredNotNull`:

1. **`columnNeverNullOnRead`** answers false for every column of a declaring module's table. → It reads the column's state and the maintained table's derived doubt only. Its `module` parameter then has no purpose: remove it, and the module parameters that exist only to feed it (`relationTypeFromTableSchema`, `tableColumnReadType`, `fkChildNullable`, and whatever `lookupCoveringFK` / `seedTableForeignKeyInds` / `TableReferenceNode` still pass for it). Keep a parameter only where a caller still needs it for something else.
2. **The lens prover's per-body demotion** (`basisPermitsGrandfatheredNotNull`): `lens.nullability-mismatch` becomes the advisory for every column when every table the body reads belongs to a declaring module. → Removed. What remains in `buildNullabilityDemotion`: the per-column reason (`isUnverifiedNotNull`) and the optional-member reason. Behaviour that changes, by design: in a body over only a flag-declaring module's tables, a column made nullable by `nullif`, a table-valued function source, an EAV pivot, or a basis column declared `null` is now the error, as it already is in any other body. Reword the advisory message to drop the module clause.

Add `permitsGrandfatheredNotNullViolators` to the retired-keys table that `registerModule` checks, with the replacement text: "mark each NOT NULL column unverified (`ColumnSchema.notNullUnverified`, `setConstraintVerification`)". Remove `permitsGrandfatheredNotNull` and the flag from `ModuleCapabilities`. Update the live-gates comment in `capabilities.ts` to the gates that remain (`delegatesNotNullBackfill`, `delegatesAddCheckValidation`, `ddlTransactionality`), and the `delegatesNotNullBackfill` JSDoc: a module that leaves pre-existing rows NULL returns the column with `notNullUnverified`; the "or declare the flag" alternative goes.

## Tests

The test modules that declare the flag become modules that report state; their expectations do not otherwise change. Two ways to get "declared NOT NULL, unverified, and a row actually holds NULL":

- **Every column, from creation:** the shared unverified-module helper from `constraint-trust-retire-check-flag` (NOT NULL only). It marks the columns but write enforcement still rejects a NULL insert, so it fits specs that only need the read-side state (`declared-nullability.spec.ts`, `maintained-table-declared-nullability.spec.ts`, `constraint-verification.spec.ts`'s module).
- **A real stored NULL in a NOT NULL column:** the ADD COLUMN delegation that `alter-add-column-delegate.spec.ts`'s `TotalMemoryModule` already performs (declares `delegatesNotNullBackfill`, relaxes the column for the base manager, presents NOT NULL in the answer). Change it to return the added column `notNullUnverified: true` instead of declaring the flag, and move it into the shared helper file so the lens specs can use it: create the table without the column, insert rows, `alter table … add column tag text not null`, then fill the rows that should have a value.

Conversions:

- `alter-add-column-delegate.spec.ts`: `TotalMemoryModule` drops the flag and marks the added column; same expectations.
- `lens-row-local-null-write.spec.ts` decomposition cases (`GrandfatheredAdvertisingModule`, :55-66, :475-): use the plain `AdvertisingModule`. The member column `W_tag.tag` is already NOT NULL by the session default, so the optional-member rule demotes the deploy; the grandfathered row is an anchor row with no `W_tag` row, as today. Same expectations.
- `lens-row-local-null-write.spec.ts` single-source cases (`GrandfatheredMemoryModule`, :610-): today the basis declares `tag text null` and inserts a NULL — exactly the "declare `null` because rows might violate it" pattern the constraints forbid. Convert to a basis that declares `tag` NOT NULL with the grandfathered NULL seeded through the delegated ADD COLUMN; the per-column reason then demotes the deploy. Same write expectations. Apply the same to the other `gfmem` cases (:674-:770) according to what each needs (`P (… tag text not null unique)` keeps its UNIQUE).
- `lens-rowlocal-grouped-probe.spec.ts` (:50): plain advertising module; the optional-member rule covers it.
- `lens-ack.spec.ts` (:369): comment only — the dual-severity advisory now applies over a column whose NOT NULL is unverified or on an optional member.
- `logic/55.0.1-lens-prover-nullability.sqllogic` header: it was split out because a flag-declaring backend demotes the case. With no such backend the split reason is gone; reword the header (or fold the file back into `55-lens-prover.sqllogic` if the split serves nothing else — check `test-runner.mjs` and the store run for why it exists).
- One more assertion in the existing guard test for the new key.

## Edge cases & interactions

- `TableReferenceNode` resolves its module by name at construction and passed it to `relationTypeFromTableSchema` and the FK seeder; once no trust is read off a module, the only remaining reason to pass it goes. Check that nothing else (cost, access plan) relied on that argument before removing it.
- Maintained tables: `TableDerivation.unverifiedNotNull` is unchanged; a maintained table over a module's unverified column still inherits the doubt (documented in materialized-views.md § Declared and verified NOT NULL — reword the flag sentence there).
- Materialized views keyed on a NOT NULL UNIQUE column: already follow per-column state; no change.
- The `IS NOT NULL` access-path shortcut, best-access-plan's null-safe ordering, MV rewrite partial-argument checks, partial-UNIQUE extraction: all already call `columnNeverNullOnRead` without a module argument; behaviour follows the state. Inspection.
- The prover's verdict snapshot (`currentLensVerdict`) re-proves on any basis record replacement, including a verification change, so a column becoming unverified after deploy is picked up at the next plan (lens-prover.md § When the verdict is recomputed). Unchanged.
- quereus-isolation and quereus-store: grep for the key; the isolation wrapper's spread is covered by the guard.
- `feat-constraint-trust-refresh-declares-unverified-not-null` (backlog) describes its scenario as a module declaring the flag; reword that one sentence to "a module whose `set not null` does not scan and reports the column unverified".

## Final sweep (this ticket closes the series)

`grep -rn "permitsGrandfatheredNotNullViolators\|permitsGrandfatheredCheckViolators\|permitsOrphanedForeignKeyRows\|permitsGrandfatheredNotNull\b\|grandfather" docs packages/*/README.md packages/*/src packages/*/test` — everything left must be the retired-keys table, the guard test, or prose that describes the per-constraint state (the word "grandfathered" for a row stored before a rule applied is fine where it says that). module-capabilities.md: the signaling table lists the live flags that remain; § Constraint verification state loses "until `constraint-trust-retire-module-wide-flags`" and every "OR-ed with the flag" clause; the "Absent means verified" paragraph names the delegation capabilities as the ALTER-side exceptions.

## TODO

- Remove the flag and `permitsGrandfatheredNotNull`; add it to the retired-keys table; fix the capabilities comments and the `delegatesNotNullBackfill` JSDoc.
- `columnNeverNullOnRead` without the module parameter; remove the parameters that only fed it, through every call site.
- Remove the per-body demotion and its `NOTE:`; reword the advisory message.
- Shared test helpers (move `TotalMemoryModule`'s ADD COLUMN delegation into the helper file); convert the specs listed above; extend the guard test.
- Docs listed in `files:` plus the final sweep; reword the backlog ticket's sentence.
- Run `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/quereus lint`, `yarn docs:check`, then `yarn test` for all workspaces.
- Release notes: the release carrying this series must name the removal of the three flags, the registration refusal, and `delegatesAddCheckValidation`. Put that in whatever release-notes file the repository keeps (check `CHANGELOG.md` / `docs/` before creating anything; if none exists, say so in the handoff instead of adding one).
