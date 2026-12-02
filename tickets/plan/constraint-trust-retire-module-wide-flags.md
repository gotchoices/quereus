description: Three switches let a storage module tell the optimizer never to rely on any NOT NULL, CHECK or foreign key on any of its tables. Once the engine records the same doubt per rule, the switches describe the same thing a second, cruder way. Remove them, so a module states its doubt only where it has one, and make sure a module that has not been updated cannot silently become trusted.
prereq: constraint-trust-check-and-foreign-key-readers, constraint-trust-marks-unchecked-dml-writes, constraint-trust-marks-unchecked-maintenance-writes, constraint-trust-alter-carries-and-marks-state
architecture: docs/module-capabilities.md#surface-inventory
difficulty: hard
files:
  - packages/quereus/src/vtab/capabilities.ts (`permitsGrandfatheredNotNullViolators` :183, `permitsGrandfatheredCheckViolators` :117, `permitsOrphanedForeignKeyRows` :143, `columnNeverNullOnRead` :228)
  - packages/quereus/src/planner/util/ind-utils.ts (`permitsOrphans` :67 and its three call sites), packages/quereus/src/planner/analysis/check-extraction.ts (:95)
  - packages/quereus/src/runtime/emit/add-constraint.ts (`rejectCheckViolatedByExistingRows` :341 — the CHECK flag also switches off the engine's existing-row scan, :349)
  - packages/quereus/src/schema/lens-prover.ts (`basisPermitsGrandfatheredNotNull` ~:447 — the per-body demotion; `checkTypeAndNullability` ~:488)
  - packages/quereus/src/planner/mutation/capture-correlation.ts (`keyColumnInfo` :28 and its `NOTE:`), packages/quereus/src/planner/mutation/multi-source.ts (:3224)
  - packages/quereus/src/core/database.ts (`registerModule` ~:1393)
  - packages/quereus-isolation/src/isolation-module.ts (`getCapabilities` :740 — spreads the wrapped module's flags)
  - packages/quereus/test: alter-add-column-delegate.spec.ts (:56), lens-row-local-null-write.spec.ts (:62-71, :475), lens-rowlocal-grouped-probe.spec.ts (:50), alter-add-constraint.spec.ts (:371, :613), optimizer/check-fold-gated-by-capability.spec.ts, optimizer/fk-trust-gated-by-capability.spec.ts, lens-ack.spec.ts (:362), logic/55.0.1-lens-prover-nullability.sqllogic
  - docs/module-capabilities.md (:20, :56-59, :164), docs/invariants.md (OPT-059), docs/lens-prover.md (:29, :43, :44), docs/lens-constraints.md (:19, :40, :49), docs/lens-default-mapper.md (:37), docs/module-authoring-schema-changes.md (:67), docs/module-authoring-transactions.md (:201), docs/schema-declarative.md (:177), docs/sql-alter.md (:45, :116, :118), docs/sql-ddl.md (:467), docs/optimizer-fd.md (:236, :264), docs/optimizer-joins.md (:213), docs/optimizer-rule-families.md (:183-195), docs/optimizer-rules.md (:43), docs/mv-constraints.md (:99), docs/mv-maintenance.md (:57)
----
Last step of "keep declared apart from verified" (request from Lamina's board, ticket `per-constraint-trust-state-replaces-grandfathering-flags`; direction decided by Nathan Allan, 2026-12-01). After the prereq chain, each NOT NULL, CHECK and foreign key carries its own "stored rows are not known to satisfy this" state, set by the module or the engine and changed through `SchemaManager.setConstraintVerification`. The three module-wide flags answer a cruder question ("could any table of this module ever hold a violator?") for the same consumers. This ticket removes them. It is a plan ticket: the removal itself is mechanical, and the four points below are not.

## What is settled

- Each consumer reads the per-constraint state only: `columnNeverNullOnRead` loses its module parameter's purpose (keep or drop the parameter by what its callers still need), `permitsOrphans` and its call sites go, `getTrustedCheckExtraction` filters per check only.
- A module that cannot say anything more precise marks every NOT NULL, CHECK and foreign key unverified on every table schema it hands the engine, and after catalog import. That reproduces today's planner behaviour exactly, while hosts keep declaring `not null` on derived tables.
- The test modules that declare a flag (listed in `files:`) become modules that report state, and their expectations do not otherwise change.
- The docs listed in `files:` lose their flag wording in the same change; OPT-059 is rewritten or retired per the register's rules ("retired numbers are never reused").

## Open — to design in this plan

1. **A module that has not been updated must not become trusted by default.** After removal, a module that still returns `permitsOrphanedForeignKeyRows: true` (JavaScript, or TypeScript built against an older engine) would be read as fully trusted, which is the wrong-result direction. Candidate: `registerModule` refuses a module whose `getCapabilities()` result carries any of the three retired keys, with an error naming the replacement. Check what the isolation wrapper's spread does to the keys and whether `getCapabilities` can be called at registration for every module shape.
2. **The CHECK flag does two jobs.** Besides withholding the planner's CHECK lift, it switches off the engine's own existing-row scan on `alter table … add constraint … check` (`rejectCheckViolatedByExistingRows`), which is what lets such a module accept the constraint over violating rows at all. The first job moves to state. The second is a fixed fact about how the module's ALTER behaves, like `delegatesNotNullBackfill`, and can stay a capability under a name that says only that (the module owns the existing-row decision for an added CHECK and reports the resulting state). Decide the name and whether `delegatesNotNullBackfill` should be folded into one "module owns existing-row validation" capability.
3. **The lens prover's per-body demotion.** `basisPermitsGrandfatheredNotNull` demotes `lens.nullability-mismatch` to an advisory when every table the body reads belongs to a flag-declaring module. Per-column state already covers a pass-through column (`declared-vs-verified-lens-prover-reads-column-state`). It does not cover the decomposition shape pinned in `lens-row-local-null-write.spec.ts` (:475): a `not null` logical column on a member the mapping advertisement declares `presence: 'optional'`, which the compiled body outer-joins, so the column is nullable by the body's structure and no basis column's state explains it. Candidate: the prover demotes exactly the logical columns that the advertisement places on an optional member, because there the absence of the member row is the declared way a row lacks the value; an author-written outer join over ordinary tables stays an error. This needs a read of `schema/lens-compiler.ts` to confirm the prover can tell such a column from the compiled slot, and a decision on whether an explicit marker on the advertisement is wanted instead.
4. **Key correlation form.** `keyColumnInfo` chooses between plain `=` and the NULL-safe form for correlating key columns in decomposition writes and the lens read body, from the declared NOT NULL. A key column whose NOT NULL is unverified can hold NULL, which plain `=` cannot address, so this is an answer-changing use and must read `columnNeverNullOnRead`. It was left as a `NOTE:` tripwire in 5.6 because under a module-wide flag the switch would have cost every table of the module its index-friendly form; with per-column state only columns actually in doubt pay. Measure the plan change on a decomposition lens before and after for a verified and an unverified key column.

## Dependency outside this repository

Lamina (`lamina-quereus`'s `LaminaModule.getCapabilities`) declares all three flags. It has to report per-constraint state before it can take the release that removes them; its ticket `per-constraint-trust-state-replaces-grandfathering-flags` is the counterpart. The implement ticket this produces should land in a release whose notes name the removal, and should not be started until Lamina's side reports state (ask Nathan Allan; do not infer it from this board).

## Design constraints (carry into the implement ticket)

- Remove a flag in the same change that removes its last reader. Do NOT leave a flag and a state describing the same constraint.
- Do NOT replace the flags with another module-wide switch that withholds trust. A capability that describes how the module's ALTER behaves (open point 2) is allowed; one that describes its stored rows is not.
- No declaration is weakened anywhere in the migration: no test or doc may tell a host to declare `null`, drop a CHECK or drop a foreign key because rows might violate it.
- Planner behaviour for a module that marks everything unverified must equal today's behaviour for a module that declares all three flags; pin that with the existing capability-gate specs, converted.

## TODO

- Settle open points 1–4; route to `blocked/` what the architecture cannot settle (point 3 is the likeliest).
- Confirm Lamina's side with the owner before emitting the implement ticket.
- Emit the implement ticket(s): readers switch and flags removed; registration guard; lens prover demotion rule; key correlation switch with its measurement.
