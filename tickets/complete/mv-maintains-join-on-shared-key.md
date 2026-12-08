description: A maintained join, left join, exists or not-exists between two tables keyed by the same columns used to be rebuilt in full on every write; it now recomputes only the key a write touched. Also fixes grouped counts over a NULL group, which this work uncovered.
architecture: docs/mv-maintenance.md#shared-key-join-two-tables-joined-on-a-key-unique-on-both
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts, packages/quereus/src/planner/analysis/key-filter.ts, packages/quereus/src/core/database-materialized-views-plans.ts, packages/quereus/src/core/database-materialized-views-apply.ts, packages/quereus/src/core/database-materialized-views-analysis.ts, packages/quereus/src/core/database-materialized-views.ts, packages/quereus/test/incremental/maintenance-equivalence.spec.ts, packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic, packages/quereus/test/runtime/maintained-parent-fk.spec.ts, docs/mv-maintenance.md, docs/incremental-maintenance.md, docs/materialized-views.md, docs/mv-schema-change.md
----

# Maintain a join of two tables on their shared key

A sixth maintenance arm, `'shared-key-join'`. It covers a body that joins two distinct tables `L` and `R` with one inner, left, right, semi (`exists`, `in`) or anti (`not exists`, `left join … where r.k is null`) join, where the backing key is exactly a set of `ON` equality pairs read from a side the join preserves, and the paired columns are a unique key of each table. A write to either table at key `x` recomputes the body with the key filter injected on **both** table references (`injectKeyFilterVariantsOnAll`) and runs the existing forward kernel: upsert the row, or delete the key. Both sides accumulate into the statement batch's one forward map. The arm is tried before `'join-residual'`. Motivating case: SiteCAD's tag view (`Loose = EntityTagN not exists EntitySharedN`, `LooseRows = Loose join Entity`), whose two bodies now register as `'shared-key-join'` instead of `'full-rebuild'`.

Included fix: the delta-aggregate fast path read a NULL group's stored row with an equality-prefix seek that matches nothing on the memory host, so `count(*)` over a NULL group drifted (insert two NULL rows, delete one → `-1`). A group whose key holds a NULL now always re-derives from its residual. Regression in `53.6-materialized-view-nullable-group-key.sqllogic`.

Implementation: `ticket(implement): mv-maintains-join-on-shared-key`. Details in `docs/mv-maintenance.md` § `'shared-key-join'` and § *Delta-aggregate fast path → NULL group keys*.

## Review findings

Read the implement diff first, then the source around it, and ran the code with scratch probes (deleted afterwards).

**Correctness: checked, no defect in the new arm.**
- Shape gates: limit/offset, window, distinct and set-op bodies are turned away before join dispatch by `tryBuildBoundedDeltaArm`'s global gates, so the key filter is never pushed under a `limit` or a window. Probed: limit and window on either join side → `'full-rebuild'`, and the MV stays correct.
- Probed and correct: a non-primary `not null unique` shared key; a left join with a `WHERE` on the right side's columns; `in (subquery)` (→ shared-key) and `not in` (→ floor, which handles NULLs correctly); a composite key with NULL components over two grouped MVs, including deleting a NULL-keyed row.
- Pair resolution (`collectSharedKeyPairs`): which side is left comes from the join's own left/right attributes, so `preservedJoinSides` lines up. A self-join is refused. Non-null assertions on `attrById` are safe (ids come from the same attribute lists).
- Collation (`pairKeepsKeysUnique`): direction is right (the comparison must refine each key's collation). Key matching in `residualRowMatchesKey` uses each column's collation function, so a collation-equal, byte-different key from the other side would not be dropped. A NOCASE shared key cannot be reached today, though: a join on NOCASE primary keys has no provable key at all, so `create materialized view` refuses the body before arm selection (probed: `l2 join r2 on r2.k = l2.k`, both `collate nocase primary key`). That limitation is older than this change. Not filed: no current anchor asks for NOCASE-keyed joins.
- `injectKeyFilter` refactor: the single-target wrapper behaves as before (`null` when the target is not wrapped). The `!` on the null-key form is sound because it injects the same targets.

**Defect found (pre-existing, same class as the included NULL-group fix): filed `fix/backing-scan-null-key-prefix`.** `BackingHost.scanEffective({ equalityPrefix })` treats a NULL key component as matching nothing on the memory host, but the store host matches it, and the interface does not say which is right. The delta-aggregate fix routes around one caller. The `'prefix-delete'` arm hits the same scan: a lateral `json_each` fan-out over a grouped MV with a NULL group keeps stale rows after an update (reproduced: 4 rows where the body gives 2). Filed as one ticket for the class-level contract (key identity on every host), not a point fix. It lists all three `scanEffective` callers, including covering-UNIQUE enforcement, which wants SQL semantics. I kept the implementer's delta-aggregate workaround, since it is correct now, and added a `NOTE:` at it pointing to the ticket. On the ticket's question: the fix belongs in this change, since the SiteCAD cascade needs it.

**DRY: fixed inline.** The new builder added a sixth copy of the "backing table not found" internal-error block in `database-materialized-views-plan-builders.ts`. I extracted `requireBackingTable` and replaced all six.

**Tests.**
- Added one: *a composite key with NULL components (two grouped MVs) creates and deletes NULL-keyed rows*. This was unverified: the SiteCAD test never deletes a NULL-keyed row from a join MV, and no test had a composite NULL key.
- Kept the rest. The six-form property suite and the composite-order test pin the arm's contract. The deterministic "delete the `p` row" step overlaps the property run but pins the arm's defining case cheaply. The `maintained-parent-fk.spec.ts` change correctly keeps that suite on the floor.

**Docs.** Read `mv-maintenance.md`, `incremental-maintenance.md`, `materialized-views.md`, `mv-schema-change.md`, `mv-ingestion.md`, `invariants.md` (MV-004), `mv-query-rewrite.md`, `optimizer-rule-families.md`. They match the code. MV-004 and `mv-ingestion.md` speak of "the residual arms" in general, which covers the new arm. The rewrite docs are correctly untouched (`matchJoinFragmentToMv` proves its own 1:1 join).

**Tripwires, already parked by the implementer (one line each, no change):**
- Cross join keyed in `WHERE` floors: `NOTE:` in `buildSharedKeyJoinPlan`.
- The cost gate reads only the left table's stats. This matches `'join-residual'`, the bias only affects the degrade-to-rebuild crossover, and the gate never decides correctness. Not parked further.

**Considered, no action:**
- Behaviour change under `pragma nondeterministic_schema`: an outer, semi or anti shared-key body with a non-deterministic projection is now a hard reject instead of floor-maintained. This matches the single-source and 1:1-join arms. No accepted-tradeoff `NOTE:` exists, and none is needed: it follows the established rule.
- Plan-builders file size: 1879 lines (`wc -l`, after the extraction). It is large but organised by arm. No split ticket was filed, since nothing in this change makes it harder to split later.
- Schema change dropping a side's UNIQUE: recompile re-runs arm selection (`docs/mv-schema-change.md`). Checked by reading the code, not tested; same mechanism the other arms rely on.

**Validation.** `yarn workspace @quereus/quereus lint`: clean. `yarn workspace @quereus/quereus test`: 11291 passing, 23 pending, 0 failing. I did not re-run `test:store`; my changes are a refactor, a comment and a memory-path test.
