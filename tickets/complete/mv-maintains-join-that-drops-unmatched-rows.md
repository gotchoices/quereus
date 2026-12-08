description: A materialized view over an inner join that keeps only matching rows (no foreign key guarantees every row has a match) used to be rebuilt in full on every write. It is now maintained incrementally: when a row of the looked-up table changes, the affected rows of the driving table are found by reading the driving table alone, so rows that lost their match are deleted even after the looked-up row is gone.
architecture: docs/mv-maintenance.md#join-residual-inner-join-keyed-by-its-driving-table
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildJoinResidualPlan`, `resolveDrivingTable`, `selectLookupMode`, `lookupWritesKeepMembership`, `candidateLookupMode`, `compileLookupCandidateResidual`, `collectKeyEquiPairs`, `compileSeekResidual`, `compileKeyedResidual`), packages/quereus/src/core/database-materialized-views-plans.ts (`JoinResidualPlan`), packages/quereus/src/core/database-materialized-views-apply.ts (`applyLookupResidual`, `collectLookupResidualKeys`, `computeLookupResidualOps`, `staleCandidateDeletes`), packages/quereus/src/core/database-materialized-views.ts, packages/quereus/test/incremental/maintenance-equivalence.spec.ts, docs/mv-maintenance.md, docs/incremental-maintenance.md, docs/materialized-views.md, docs/mv-query-rewrite.md, docs/architecture.md, docs/todo.md
difficulty: hard
----

# Maintain an inner join that drops unmatched rows

Reported from SiteCAD: its tag view `EntityShared = EntityTag join SharedTag on tag`, where `SharedTag` is a maintained table derived from `EntityTag` itself, used to register `'full-rebuild'`. It now registers `'join-residual'`.

## What shipped

Implemented in `ticket(implement): mv-maintains-join-that-drops-unmatched-rows`.

The `'join-residual'` arm picks one of two ways to handle writes to its looked-up table `P` when the view is created (`selectLookupMode`):

| condition | mode | lookup key |
|---|---|---|
| provably 1:1 by a NOT-NULL foreign key (`proveOneToOneJoin`), inner/cross, WHERE does not reference `P` | upsert-only (unchanged) | `P`'s primary key |
| otherwise: `inner` join whose `ON` equalities pair `T` columns with a unique key of `P`, each pair's columns declaring the same collation | candidate diff (new) | `P`'s pair columns |
| otherwise | floor (full rebuild) | — |

Candidate diff, per changed `P` key `k`: run the reverse residual (body, WHERE kept, filtered on `P.b = k`) and the candidate residual (`select <T pk> from T where T.a = :k`, `T` alone). Delete every candidate the reverse residual did not produce and upsert every reverse row. A `T` row can join only the one `P` row at its own key, so each op states the live truth for its key, and forward and lookup ops in one flush agree in either order. Keys with a NULL component are skipped. The old membership residual (the body with WHERE stripped) is gone; foreign-key joins with a `P`-referencing WHERE use the candidate diff.

Users should add an index on `T`'s join columns (SiteCAD: `create index … on EntityTag(tag)`). The implementer measured the candidate residual at a compiled cost of 2001 without the index and 2.04 with it.

## Review findings

**Read first:** the implement diff (source, tests, docs, backlog edit), with fresh eyes, before the handoff.

**Soundness — checked by reasoning and by probes, no defect found.**
- Collation transitivity: the join compares under a collation that refines each column's declared collation, and the new gate makes both declared collations equal (`D`). So a row joined at `k` is always a candidate at `k`. A candidate the reverse residual misses has no output row, because any `P` row it could join equals `k` under `D`, and `P`'s key is unique under `D`. Two lookup keys equal under `D` hit the same `P` row, so their ops cannot conflict.
- Flush ordering across cascade rounds (`flushDeferredMaintenance`): `EntityShared`'s forward ops in round 1 can read `SharedTag` before it is updated. `SharedTag` changes in round 2 and emits lookup keys that cover every `T` row at the changed key, so round 3 corrects those rows from live state. Within one round, forward and lookup ops are computed from the same state before anything is applied.
- Duplicate or absent `delete-key` ops are no-ops in the host (`applyMaintenanceToLayer`).
- Candidate key byte equality: candidates and reverse rows both carry `T`'s primary-key bytes as passthrough, in backing-key order.
- Temporary property probes (80 runs × ≤15 mutations each, removed afterwards) passed:
  - a join on a unique non-primary-key column of `P` with an extra non-equality `ON` conjunct (`t.v < p.lim`), including `P` primary-key changes;
  - a composite `T` primary key declared `(b, a)` and projected in a different order, with a `P`-referencing WHERE.
- The non-BINARY collation branch is not reachable today. A NOCASE join on a NOCASE unique column fails create as a bag, because `keysOf` derives no key, so the equal-collation gate is a defensive check only. The implementer's argument for that gate holds.

**Shape coverage.** A comma join (`from t, p where …`) is unsupported by the planner. A `cross join … where t.fk = p.id` has no provable key and fails create as a bag. Neither shape regressed: the old foreign-key membership path required the same key.

**Read-side rewrite (pre-existing, outside the diff).** The join arm of `query-rewrite-matcher.ts` states that join view bodies carry no WHERE, and never reads the view's WHERE. That has been false since filtered join views became maintainable. A probe showed the rewrite declining filtered views for both `T`-only and `P`-referencing WHEREs, so no wrong rows appear today, but nothing explicit requires that decline. I did not add an inline guard: a WHERE absorbed into an index seek would get past a plan-level `Filter` check, so that guard would be only a partial fix. Filed `backlog/debt-mv-join-rewrite-ignores-body-where` (rung 3, boundary invariant), which also covers fixing the stale text in `docs/optimizer-rule-families.md`.

**Code hygiene — fixed inline.**
- Rewrapped two comment runs the edit left over-long: the `bodyWhereIsNonDeterministic` doc and the join-dispatch comment in `tryBuildBoundedDeltaArm`.
- `database-materialized-views-plan-builders.ts` is 1957 lines (measured with `wc -l`; 1879 before the implement commit). I added a `NOTE:` tripwire above `buildJoinResidualPlan` naming the join arms (about 560 lines) as the unit to split out if the file grows further. No ticket filed, since this is conditional.
- The other changes need nothing: `joinRefInfos` and `resolveDrivingTable` extraction is clean, the renames are complete (no stale references in source or docs), and `seekOnly` is a minimal option.
- The pre-existing unused `mv` parameter in `buildDeltaAggregateDescriptor` (an editor hint, not a lint error) is not part of this diff.

**Docs.** The implementer updated every file it touched. I read the ones it should also have touched and fixed two stale summaries: `docs/architecture.md` (MV arm list still said "1:1 inner/cross join") and `docs/todo.md` (floor-covered shapes list said "fanning (non-1:1) keyed join, outer 1:1 join"). Other remaining "1:1 join" mentions are about the coverage prover and the read-side rewrite, which still require 1:1 joins, so they are accurate.

**Tests.** Kept as written:
- the two dropping-join property suites;
- the scripted `P`-delete tests;
- the SiteCAD chain test;
- the plan-selection assertions.

The implementer's mutation check showed 7 tests go red with `staleCandidateDeletes` disabled. The plan-selection tests are white-box, but they pin routing that would otherwise silently fall to the floor (a slow path that tests based on results cannot see). No test added: nothing I found is a defect inside this diff.

**Tripwires indexed** (the first two were added by the implementer; I checked them):
- `candidateLookupMode` doc: a foreign-key join with a `P`-referencing WHERE whose pair columns differ in collation now falls to the floor.
- `applyResidualBatch`: lookup keys are costed at the forward residual's cost.
- New: the plan-builders file size note.

**Error handling, resource cleanup, types.** Nothing found. The builders return `null` to fall back to the floor, as the other arms do. No new resources are held. No `any` (the `ctx as unknown as Database` cast follows the existing pattern).

**Validation.**
- `yarn workspace @quereus/quereus run lint`: exit 0.
- `yarn workspace @quereus/quereus run test`: 11300 passing, 23 pending, 0 failing.
- `test:store` was not rerun. The review changed only comments and docs; the implementer's run was 11293 passing, 0 failing.
