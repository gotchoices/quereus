description: The engine now computes a "derivation stamp" — a description of exactly what a maintained table's stored rows were computed from — and hands it to storage modules that opt in, each time it recomputes those rows in full. First half of letting a module reuse stored rows on the next open.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/schema/derivation-stamp.ts (`BUILTIN_SEMANTICS_EDITION`, `computeDerivationStamp`)
  - packages/quereus/src/planner/analysis/semantic-dependencies.ts (`collectSemanticDependencies`, `keyEnforcementCollations`)
  - packages/quereus/src/vtab/backing-host.ts (`readDerivationStamp?`, `stageDerivationStamp?`, `keepsDerivationStamps`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`BackingShape.semanticDeps`, `stageDerivationStamp`, call in `attachMaintainedDerivation`)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate` tail)
  - packages/quereus/src/core/database-materialized-views-plan-builders.ts (replicable gate now walks the built plan too)
  - packages/quereus/src/core/database.ts (`version` options, `_collationVersion`, `_isBuiltinCollation`, `isMaintenanceLive`)
  - packages/quereus/test/derivation-stamp.spec.ts, packages/quereus/test/util/stamp-keeping-module.ts, packages/quereus/test/materialized-view-replicable.spec.ts
  - docs/mv-backing-host.md (§ Derivation stamp), docs/mv-maintenance.md, docs/materialized-views.md, docs/module-authoring.md, docs/usage.md, docs/plugins.md, docs/types.md
----
## What shipped

Implemented in `ticket(implement): derivation-stamp-staged-by-full-rederivation`:

- `computeDerivationStamp(db, record, shape)` renders a fixed-order JSON string of: format, `BUILTIN_SEMANTICS_EDITION`, the canonical DDL, sorted sources / source views, key indices, coarsened flag, unverified NOT NULL columns, and version tokens for every application function, collation (body + key enforcement) and logical type. `undefined` (no stamp) when a function is not deterministic, or an application function/collation has neither `version` nor `replicable`, or an application type has no `version`.
- One walk (`collectSemanticDependencies`) over the body's built and optimized plans collects functions, collations and types; both the stamp and the replicable gate read it.
- `BackingHost.readDerivationStamp?()` / `stageDerivationStamp?(conn, stamp | undefined)`, both or neither (`keepsDerivationStamps`), with four host obligations documented. Staged after every create / `set maintained` / refresh; `undefined` voids the stored stamp.
- `Database.isMaintenanceLive(schema, table)` — the table has a registered row-time maintenance plan.
- `version` on function schemas and registration helpers, `registerCollation` options, and `LogicalType`. Built-in identity is by object for functions, collation registry entries and types.

Method names to relay to module authors (SiteCAD's lamina): `BackingHost.readDerivationStamp()`, `BackingHost.stageDerivationStamp(conn, stamp)`, `Database.isMaintenanceLive(schemaName, tableName)`.

## Review findings

**Read first**: the implement diff in full (source, tests, docs), then the handoff. The handoff's four deviations from the plan were each checked and accepted:
- Staging `undefined` as a void is correct: a refresh or same-body re-attach keeps the definition, so an old stamp could match again over replaced rows.
- Built-in collations by registry-entry identity: correct, since `NOCASE`/`RTRIM` can be re-registered.
- Built-in type list in `types/registry.ts`: fine, avoids an import cycle; the registry constructor reads the same list.
- Walking the built plan: correct; confirmed constant folding removes a UDF called on literals.

**Correctness — found and fixed (minor):**
- The replicable gate (`buildMaintenancePlan`) still walked only the analyzed plan, and `optimizeForAnalysis` runs constant folding. So `select v + nonrepl(1)` passed a demanding host's gate even though each peer folds `nonrepl(1)` with its own implementation. The same blind spot the stamp work fixed for the stamp, left open for the gate. Fixed: the gate collects over `[built, analyzed]`. Added one regression test to `materialized-view-replicable.spec.ts` (*rejects a non-replicable UDF that constant folding evaluated on this peer*); confirmed it fails without the fix. No host in this repo sets `requiresReplicableDerivations` yet, so the defect was dormant here but reachable for an external module. Updated docs/mv-maintenance.md to match.
- `BUILTIN_SEMANTICS_EDITION`'s comment and docs said to bump it only when a built-in function's, collation's or type's output changes. A change to operator evaluation (join null-padding, arithmetic, comparison, aggregation) also changes stored rows without changing any other stamp input. Broadened the wording in `derivation-stamp.ts` and docs/mv-backing-host.md.

**Correctness — checked, no issue:**
- Gate behaviour after the refactor: same first offender in the same order (insertion-ordered sets, body before key collations, normalization unchanged).
- `isMaintenanceLive` vs close: `tearDown` disconnects connections before `materializedViewManager.dispose()` releases plans, so a commit never sees every table as not live at close.
- Every place that releases a row-time plan (stale marking, schema-change listener, drop, re-register) is consistent with "not live". A table that is live but has no plan would only void stamps too often, which wastes work but is safe.
- Planner rules that swap aggregates resolve schemas from the registry (`findFunction`), so built-in identity holds after optimization. No synthesized `FunctionSchema` copies.
- `getBackingConnection` reuses the connection that wrote the rows (owned-by-host lookup), so the stamp rides with them on both attach and refresh arms. The refresh reshape arm stages after its early commit, on the re-begun connection.
- Every `deriveBackingShape` caller is DDL-time (create, attach, refresh, recompile, rename restore, catalog import), so the extra walk over the built plan adds no per-row cost.

**Known gaps carried from the handoff, not changed:**
- `db.createAggregateFunction` without `flags` registers no `DETERMINISTIC` flag, so a maintained table calling such an aggregate gets no stamp even with `version`. This is an existing default, documented in docs/usage.md and the method's comment. It only costs a recompute, never a wrong result. Not filed: changing the default changes behaviour for everyone, and passing `flags` works around it.
- Cross-session equality of the `definition` input (candidate record vs the attach path's `live` record) is not pinned. It belongs to `maintained-table-create-adopts-vouched-backing`, whose round-trip test covers it; a note was appended to that ticket, along with the `keepsDerivationStamps` / `string | undefined` signature points.

**Tests:** kept all six implementer tests. Each pins branching logic or a contract: stamp determinism across databases, the no-stamp rule, version/replicable qualifiers, the built-plan walk, staging/rollback lifetime, and `isMaintenanceLive` transitions. No test restates the implementation or only checks a mock. Added the one gate regression above. Untested by design (inspection only, as the handoff says): refresh staging, savepoint discard inside a failing attach, the collation/type no-stamp branches that parallel the tested function branch.

**Hygiene:** new files are small (stamp 135 lines, walk 80 lines, harness 96 lines). Comments explain why things are done, not what each line does. The harness patches connection methods, which is acceptable in a test-only helper and is explained in its doc comment.

**Docs:** read every doc the change touched (mv-backing-host, materialized-views, module-authoring, usage, plugins, types) plus mv-maintenance.md, which it should have touched (the gate's walk description); updated the latter and the edition wording.

**Tripwires / tickets filed:** none. The only items found were fixed in this pass.

## Validation

- `yarn workspace @quereus/quereus run lint` — clean.
- `yarn workspace @quereus/quereus run test` — 11265 passing, 23 pending, 0 failing.
