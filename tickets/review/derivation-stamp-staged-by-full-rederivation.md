description: Review the new "derivation stamp" — a description of exactly what a maintained table's stored rows were computed from — and the optional storage-module methods that store it alongside the rows each time the engine recomputes them in full. First half of letting a module reuse stored rows on the next open.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/schema/derivation-stamp.ts (new — `BUILTIN_SEMANTICS_EDITION`, `computeDerivationStamp`)
  - packages/quereus/src/planner/analysis/semantic-dependencies.ts (new — `collectSemanticDependencies`, `keyEnforcementCollations`)
  - packages/quereus/src/vtab/backing-host.ts (`readDerivationStamp?`, `stageDerivationStamp?`, `keepsDerivationStamps`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`BackingShape.semanticDeps`, `collectBodySemanticDeps`, `stageDerivationStamp`, call in `attachMaintainedDerivation`)
  - packages/quereus/src/runtime/emit/materialized-view.ts (`rebuildAndPropagate` tail)
  - packages/quereus/src/core/database-materialized-views-analysis.ts (`findNonReplicableFunction` / `findNonReplicableCollation` now read collected sets)
  - packages/quereus/src/core/database-materialized-views-plan-builders.ts (replicable gate call site)
  - packages/quereus/src/core/database.ts (`version` options, `_collationVersion`, `_isBuiltinCollation`, `isMaintenanceLive`, `_getPlanWithDependencies` returns `builtPlan`)
  - packages/quereus/src/core/database-materialized-views.ts (`hasRowTimePlan`)
  - packages/quereus/src/schema/function.ts, packages/quereus/src/func/registration.ts, packages/quereus/src/types/logical-type.ts, packages/quereus/src/types/registry.ts (`version`, `isBuiltinLogicalType`)
  - packages/quereus/test/derivation-stamp.spec.ts, packages/quereus/test/util/stamp-keeping-module.ts
  - docs/mv-backing-host.md (§ Derivation stamp), docs/materialized-views.md, docs/module-authoring.md, docs/usage.md, docs/plugins.md, docs/types.md
----
## What was built

- **`computeDerivationStamp(db, record, shape)`** (`schema/derivation-stamp.ts`): `JSON.stringify` of a fixed-key-order object — format, `BUILTIN_SEMANTICS_EDITION` (with the accepted-tradeoff NOTE), `generateMaintainedTableDDL(record)`, sorted sources / source views, key indices, coarsened flag, unverified-NOT-NULL indices, and sorted tokens for application functions (`name/argc@version|replicable`), collations (`NAME@version|replicable`, body + PK/UNIQUE enforcement collations) and types (`NAME@version`). `undefined` when any function lacks `FunctionFlags.DETERMINISTIC`, or an application function/collation has neither `version` nor `replicable`, or an application type has no `version`.
- **One walk** (`planner/analysis/semantic-dependencies.ts`) collects function schemas, collation names and logical types; the replicable gate (`findNonReplicableFunction` / `findNonReplicableCollation`, now taking the collected sets) and the stamp both read it. Gate behaviour is unchanged (same first-offender order; the gate still walks only the `analyzed` plan).
- **`BackingShape.semanticDeps`** is filled in `deriveBackingShapeUnguarded` from the built plan **and** the optimized plan, plus the output columns' types.
- **`BackingHost.readDerivationStamp?()` / `stageDerivationStamp?(conn, stamp)`** with the four host obligations in the doc comment; `keepsDerivationStamps(host)` is the both-or-neither check.
- **`Database.isMaintenanceLive(schema, table)`** = the manager has a row-time plan for it.
- **Staging**: `stageDerivationStamp(db, record, shape)` in `materialized-view-helpers.ts` — resolves the host, returns at once when it keeps no stamps (so memory/store compute nothing), else stages on `getBackingConnection`'s connection. Called in `attachMaintainedDerivation` after `linkAndPropagateAttach` inside the attach savepoint's try, and at the end of `rebuildAndPropagate` (both refresh arms, and `refreshAllMaterializedViews`).
- **`version`** on `BaseFunctionSchema`, the scalar / TVF / aggregate registration helpers, `Database.createScalarFunction` / `createAggregateFunction`, `registerCollation` options (`CollationEntry.version`, `_collationVersion`), and `LogicalType`.

## Deviations from the ticket — check these

- **`undefined` stamps are staged, as a void.** The ticket said stage nothing when the stamp is undefined because the old stamp "can never match (its definition differs)". That only holds when the body changed: a refresh, or a `set maintained` with the same body, keeps the definition, so an old stamp could later match again over rows this re-derivation replaced (e.g. a function loses its `version`, refresh recomputes with it, the app later restores the old version). So `stageDerivationStamp(conn, stamp: string | undefined)` — `undefined` voids the committed stamp at commit. The dependent ticket `maintained-table-create-adopts-vouched-backing` should use `keepsDerivationStamps(host)` for its gate 1 and knows nothing else changed.
- **Built-in collations by registry-entry identity** (`Database._isBuiltinCollation`), not the `BUILTIN_COLLATION_NAMES` name set: `NOCASE` and `RTRIM` may be re-registered with a different comparator (pinned by `collation-normalizer.spec.ts`), and a name check would let that change slip past the stamp. The replicable gate keeps its name-based rule unchanged.
- **Built-in type set lives in `types/registry.ts`** (`isBuiltinLogicalType`), not `builtin-types.ts`: the temporal and JSON types are defined in other files that `builtin-types.ts` cannot import without a cycle. The registry constructor now registers from the same list.
- **The built plan is walked too.** Verified that constant folding removes a deterministic UDF called on literals (`select id, v + f(1)` leaves no `f` node in the optimized plan), so an optimized-plan-only collection would miss a function whose value the rows hold. `_getPlanWithDependencies` now also returns `builtPlan`. Side effect, conservative: a join the optimizer eliminates still contributes its expressions' functions/collations/types, so an unversioned application type used only in an eliminated branch costs the stamp.

## Known gaps / things a reviewer may want

- **Aggregates registered via `db.createAggregateFunction` without `flags` have no `DETERMINISTIC` flag** (pre-existing default: `flags ?? FunctionFlags.UTF8`), so any maintained table calling one gets no stamp even with `version`. The ticket's "reachable only under `pragma nondeterministic_schema`" is false for these: the MV determinism gate does not consult aggregate flags, so such tables exist today. Documented in docs/usage.md and the method's doc comment; not changed. A reviewer may prefer to default `createAggregateFunction` to deterministic (like the registration helper does) — that is a behaviour change outside this ticket.
- **Untested by design (inspection only):** refresh staging (one call at the end of `rebuildAndPropagate`), the savepoint-rollback discard inside a failing attach, collation and type no-stamp branches (parallel to the tested function branch), `replaceContents` voiding (a host obligation, exercised only by the harness).
- **Cross-session equality of `definition`** is assumed, not tested: the adopt ticket needs `generateMaintainedTableDDL` of a record rebuilt from a re-declaration to equal the one stamped at create. It should pin that with a reopen-style test.
- `isMaintenanceLive` does not call `checkOpen()` — deliberate, so a module can ask during commit/close.

## Tests added

`packages/quereus/test/derivation-stamp.spec.ts`:
- *renders the same declaration the same way in two databases* — stamp is deterministic and carries no per-instance identity.
- *is absent when the body calls a function with neither version nor replicable* — the no-stamp rule.
- *is present for a replicable function and changes when a function version changes* — both qualifiers; version bump changes the stamp.
- *names a function that constant folding evaluated away* — pins the built-plan walk (verified: fails when only the optimized plan is walked).
- *commits the stamp with a create, and a rolled-back re-attach leaves it in place* — create stages and commits; `begin; alter table … set maintained as …; rollback` keeps the earlier stamp; the same alter in autocommit changes it.
- *isMaintenanceLive follows staleness and refresh* — true → false after `alter table t add column` → true after `refresh`.

`packages/quereus/test/util/stamp-keeping-module.ts` — `StampKeepingMemoryModule`: memory host plus the two methods, staging per connection (wrapping the connection's transaction methods on first stage, since the engine may reuse a connection a `select` registered), committing on `commit()`, discarding on rollback / rollback to a savepoint taken before the stage, voiding in `replaceContents`. Intended for reuse by the adopt ticket.

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean.
- `yarn workspace @quereus/quereus run test` — 11264 passing, 23 pending, 0 failing.
- `corepack yarn build` — all packages build.
- `corepack yarn workspace @quereus/store run test` — 2027 passing.
