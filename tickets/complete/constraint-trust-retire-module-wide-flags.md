description: Removed the last module-wide constraint-trust switch, the one that let a storage module tell the optimizer never to rely on any NOT NULL of its tables. Each column now records its own doubt, the lens deploy check no longer demotes a whole query body, and registering a module that still sets the switch fails.
prereq: constraint-trust-retire-foreign-key-flag, constraint-trust-optional-member-nullability-demotion
architecture: docs/module-capabilities.md#surface-inventory
files:
  - packages/quereus/src/vtab/capabilities.ts (flag, `permitsGrandfatheredNotNull` and `CapabilityProvider` removed; `RETIRED_CAPABILITIES` gains `permitsGrandfatheredNotNullViolators`; `columnNeverNullOnRead(table, columnIndex)`)
  - packages/quereus/src/planner/type-utils.ts, src/planner/nodes/reference.ts, src/planner/util/ind-utils.ts (module parameters removed)
  - packages/quereus/src/planner/building/{alter-table,delete,insert,update}.ts (call sites)
  - packages/quereus/src/schema/lens-prover.ts (per-body demotion removed)
  - packages/quereus/test/util/unverified-module.ts (`TotalMemoryModule`)
  - docs: module-capabilities.md, lens-prover.md, lens-constraints.md, materialized-views.md, optimizer-rule-families.md, sql-alter.md, sql-ddl.md, types-inference.md, usage-types.md
  - .release-notes.pending.md (untracked, gitignored, for the maintainer)
----
The last of three removal tickets (direction decided by Nathan Allan, 2026-12-01: keep "declared" apart from "verified"). Earlier: `constraint-trust-retire-check-flag`, `constraint-trust-retire-foreign-key-flag`. Next on the board: `constraint-trust-key-correlation-reads-column-state`.

## What shipped

- **Read side.** `columnNeverNullOnRead(table, columnIndex)` reads only the column's `notNullUnverified` and a maintained table's `TableDerivation.unverifiedNotNull`. The module parameters that existed only to feed it are removed from `relationTypeFromTableSchema`, `tableColumnReadType`, `tableSchemaAttributes`, `fkChildNullable`, `lookupCoveringFK` and `seedTableForeignKeyInds`, and from every call site. `CapabilityProvider` had no other user and was removed. `TableReferenceNode.vtabModule` stays: the concurrency mode and cost profile still read it.
- **Lens prover.** The per-body demotion (`basisPermitsGrandfatheredNotNull`) is removed. `lens.nullability-mismatch` becomes the advisory only for a column whose derived type is declared-but-unverified, or one the synthesized decomposition reads from an optional member's declared-NOT-NULL column. This is a deliberate behaviour change: in a body over only a flag-declaring module's tables, a column made nullable by `nullif`, a table-valued function, an EAV pivot or a basis column declared `null` is now the deploy error. No in-tree module declared the flag.
- **Registration guard.** Setting `permitsGrandfatheredNotNullViolators: true` makes `registerModule` throw `MISUSE`, naming `notNullUnverified` as the replacement.
- **Docs.** module-capabilities.md lists three live flags and the third retired one. The flag's list of consequences moved into the NOT NULL row of § Constraint verification state. The other eight docs no longer mention the flag.
- **Release notes.** `.release-notes.pending.md` at the repo root (untracked, per docs/releasing.md) covers all three retired flags, the registration refusal, `delegatesAddCheckValidation` and the lens behaviour change.
- **Tests.** The flag-declaring test modules became `UnverifiedMemoryModule({ checks: false, foreignKeys: false })` (marks every NOT NULL column from creation) or the shared `TotalMemoryModule` (marks a NOT NULL column added over existing rows). Every expectation is unchanged. One test was folded into its neighbour (net −1). `55.0.1-lens-prover-nullability.sqllogic` stays a separate file because Lamina's known-failure list names it.

## Review findings

Read the diff of `ticket(implement): constraint-trust-retire-module-wide-flags` before the handoff, then every touched source, test and doc file.

- **Correctness.** `columnNeverNullOnRead` keeps the same three-way test minus the module arm. Every call site lost only the module argument. No code under `packages/*/src` or `packages/*/test` still reads the flag (grep for `permitsGrandfathered`, `CapabilityProvider`, `grandfather`): the only hits are the retired-keys table, the `registerModule` JSDoc example, the guard test, and prose that uses "grandfathered" to mean a row stored before a rule applied. The guard test covers the new `RETIRED_CAPABILITIES` entry. `collectTableReferences` still has other users after its import was removed from lens-prover.ts. Nothing found.
- **Lens behaviour change.** I agree with the implementer that no test is needed for "an all-unverified body with a `nullif` column now errors". The branch is deleted, not gated, so the remaining per-column and optional-member reasons are what the converted mixed-module, basis-view, MV and UNIQUE tests pin.
- **Tests.** The conversions keep their assertions. `TotalMemoryModule` returns the added column as `notNull` and unverified, while the memory table's own copy of the schema stays nullable. That is conservative: the memory access plan reads that copy and says "may be null". Forward NOT NULL enforcement comes from the registered schema, and the single-source lens tests confirm it. The `constraint-verification.spec.ts` dedup onto the shared module is correct (same behaviour, plus the `default_column_nullability` resolution). No tests cut or added.
- **Docs.** module-capabilities.md (§ Surface inventory, § Constraint verification state, design principle 3), lens-prover.md (Grandfathered NOT NULL row, still the heading the 55.0.1 header cites), lens-constraints.md, types-inference.md, materialized-views.md and the release note all describe the per-column-only world. No stale references.
- **Source hygiene (fixed).** I rewrapped three comments the implement pass left with overlong or broken lines: `rule-minmax-index-boundary.ts` (the NULL-source `NOTE:`), `materialized-view-helpers.ts` (the tighten `NOTE:` in `classifyBackingReshape`), and `lens-prover.ts` (the `enforced-row-local` bullet). Comments only.
- **Error handling, resource cleanup, performance, type safety.** The change only removes parameters and one branch, and adds no new paths. Dropping the per-body demotion saves a plan walk per mismatch. Nothing found.
- **Tripwire, not a ticket.** Folding `55.0.1-lens-prover-nullability.sqllogic` back into `55-lens-prover.sqllogic` is a one-step follow-up once Lamina confirms it passes the scenario. The file header already says why it is kept separate, so the note lives there.
- **External dependency.** Lamina, the only known declarant, must switch to per-column marking before taking this release. Its own board tracks that, and the release note announces it.

**Runs.** `yarn workspace @quereus/quereus lint`: clean. `yarn workspace @quereus/quereus test`: 11256 passing, 23 pending, 0 failing. `yarn test:store` was not run: the store never declared the flag, and only sqllogic header comments changed.
