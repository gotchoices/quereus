description: A materialized view over an inner join that keeps only matching rows (no foreign key guarantees every row has a match) is rebuilt in full on every write today. Maintain it incrementally: when a row of the looked-up table changes, find the affected driving rows by reading the driving table alone, so rows that lost their match are deleted even after the looked-up row is gone.
architecture: docs/mv-maintenance.md#join-residual-11-innercross-join-shape
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildJoinResidualPlan` ~968, `collectSharedKeyPairs` ~1290, `pairKeepsKeysUnique` ~1340, `compileLookupMembershipResidual` ~1405 — to be removed, `compileResidual` ~1586), packages/quereus/src/core/database-materialized-views-plans.ts (`JoinResidualPlan` ~409), packages/quereus/src/core/database-materialized-views-apply.ts (`applyLookupResidual` ~562, `collectLookupResidualKeys` ~582, `computeLookupResidualOps` ~604), packages/quereus/src/core/database-materialized-views-analysis.ts (`findLogicalJoin` ~237, `bodyWhereReferencesLookup` ~314), packages/quereus/src/planner/analysis/key-filter.ts (`injectKeyFilterVariants`, `selectResidualVariant`), packages/quereus/test/incremental/maintenance-equivalence.spec.ts (1:1 inner-join suite ~405, P-WHERE plan selection ~664, shared-key over maintained group-by sources ~888 as a template), docs/mv-maintenance.md (§ 'join-residual'), docs/materialized-views.md
difficulty: hard
----

# Maintain an inner join that drops unmatched rows

Reported from SiteCAD (its ticket `quereus-maintains-a-join-that-drops-unmatched-rows`; one of three Quereus changes its tag view needs — `mv-maintains-join-on-shared-key` has landed, `feat-mv-maintains-scalar-aggregate` is independent).

## The shape

```sql
create table EntityTag (entity_id integer, tag text, primary key (entity_id, tag));
create materialized view TagCount  as select tag, count(*) as n from EntityTag group by tag;
create materialized view SharedTag as select tag from TagCount where n >= 2;
create materialized view EntityShared as
  select et.entity_id, et.tag from EntityTag et join SharedTag s on s.tag = et.tag;
```

Probed on the current tree: `EntityShared`'s backing key is `(entity_id, tag)` — `EntityTag`'s primary key — and it registers `'full-rebuild'`. `buildJoinResidualPlan` declines because `proveOneToOneJoin` needs a NOT-NULL foreign key from `T` (the driving table, here `EntityTag`) to `P` (the looked-up table, here `SharedTag`) to prove no `T` row is lost; this join drops unmatched rows by design.

## Why the current lookup side cannot handle it

The `'join-residual'` arm maintains `P` writes with a *reverse residual*: the body with `P.key = :pk0` injected, which reaches `T` through the join. Upsert-only is sound only while the set of `T` rows joined to a `P` row cannot change on a `P` write (the foreign-key proof). Without it, deleting `P[k]` (or a `P`-referencing WHERE turning false) must delete the output rows of every `T` row with `T.fk = k` — but the reverse residual, and the existing delete-capable `compileLookupMembershipResidual` (WHERE stripped, still keyed on `P` and reaching `T` through the join), return nothing once `P[k]` is gone. Stale rows would stay.

## Design

### Soundness argument (the core of the change)

Let the join's `ON` condition contain equality pairs `T.a_i = P.b_i` whose `P` columns `b` are a unique key of `P`, compared under a collation equal to both columns' declared collations and between columns of the same logical type. Then a `T` row `t` can join only `P[t.a]` — the one `P` row whose key equals `t`'s values — and every other `ON` conjunct and WHERE term reads only `t` and that row. So `t`'s output row (at most one, keyed by `t`'s primary key) is a function of `t` and `P[t.a]` alone.

For a changed `P` key value `k`:

- **Candidates:** `C(k) = { t.pk : t in T, t.a = k }`, read from `T` alone — it answers whether or not `P[k]` still exists.
- **Recompute:** `R(k)` = the reverse residual keyed on `P.b = k` (WHERE retained) — every currently in-scope output row joined to `P[k]`.
- **Diff:** delete each candidate key not produced by `R(k)`; upsert every row of `R(k)` (the host's value-identical skip suppresses unchanged ones).

A candidate `t` not produced by `R(k)` has no output row at all: it can only join `P[k]`, and that join did not produce it. Every op therefore states the live truth for its key, so when the forward path (`T` writes) and this lookup path both emit an op for the same `T` key in one flush, the two ops agree and their order does not matter. That is what makes the same-statement and cascade cases safe — e.g. one `EntityTag` insert changes `TagCount`, then `SharedTag` (a `P` change in a later flush round), and `EntityTag` itself (a `T` change).

Transitivity of the equality is what requires the collation equality: with `T.a` NOCASE, `P.b` BINARY and a BINARY join, a candidate read under NOCASE at `'abc'` would include a `t.a = 'ABC'` that joins a live `P['ABC']` the reverse residual at `'abc'` never sees, and the diff would wrongly delete it. `collectSharedKeyPairs` already enforces this: it keeps a pair only when `collationsMatch` (both operands' collations equal) and `pairKeepsKeysUnique` (same logical type; comparison collation refines each declared collation). Reuse it as is; the implementer confirms that the injected key filter (`injectKeyFilter` in `planner/analysis/key-filter.ts`) compares `col = :pk_i` under the column's declared collation (it should — the column reference carries it), since the argument relies on candidate read, reverse residual and join all comparing under one collation.

### Plan builder (`buildJoinResidualPlan`)

The lookup side gets three modes, chosen at create:

| condition | lookup mode | lookup key |
|---|---|---|
| foreign-key proof holds (`proveOneToOneJoin` ok, inner/cross) and the WHERE does not reference `P` | upsert-only (unchanged) | `P`'s primary key |
| otherwise, if the join is `inner` with key pairs whose `P` side is a unique key of `P` | **candidate diff** (new) | `P`'s pair columns `b`, in pair order |
| otherwise | none — return `null` (floor) | — |

So the candidate diff replaces the membership residual for the existing "foreign key + `P`-referencing WHERE" case too, and `compileLookupMembershipResidual` is deleted (one delete-capable mechanism instead of two; it also drops the AST-level WHERE stripping that declined bodies reading a view with its own WHERE). Accepted consequence: a foreign-key join with a `P`-referencing WHERE whose pair columns differ in collation now falls to the floor instead of the membership residual; record that as a `NOTE:` at the gate.

Candidate-mode gates, after the existing ones (two base tables, no aggregate, backing key exactly `T`'s primary key through passthrough columns, not a self-join, deterministic projection):

- `findLogicalJoin(analyzed)` is an `inner` join; its `condition`, if any, is deterministic (`checkDeterministic`), and a WHERE is deterministic (`bodyWhereIsNonDeterministic`, as today).
- `collectSharedKeyPairs(join, refInfos, producingByAttrId)` returns pairs; orient each pair to `(tCol, pCol)` by which input is `T` (the helper reports left/right inputs, not `T`/`P`). Rename the helper and `SharedKeyPair` to something join-generic (e.g. `collectKeyEquiPairs`, `KeyEquiPair`) since both arms now use it; keep `pairKeepsKeysUnique`'s doc accurate for both uses.
- `isUnique(pCols, pRef)` — `P`'s pair columns (all usable pairs; a superset of a key is fine) are a unique key of `P`. No uniqueness is required on `T`'s side.
- Extra `ON` conjuncts beyond the key pairs are allowed — the soundness argument covers any term that reads only `t` and `P[t.a]`. The ticket proposal said "equality-only"; the argument does not need it, and the reverse residual and forward residual both carry the full `ON`.

Compiled pieces:

- **Forward residual** — unchanged (`compileResidual(ctx, analyzed, tRelKey, tPkCols, 'pk')`).
- **Reverse residual** — in candidate mode keyed on `pCols`: `compileResidual(ctx, analyzed, pRelKey, pCols, 'pk')`. `lookupBindColumns = pCols`.
- **Candidate residual** — a `T`-only query projecting `T`'s primary-key columns **in backing-key order** (`backingPkSourceCols`), keyed on `tCols` in the same pair order as `pCols`, so one bound tuple `k` drives both. Build it the way `compileLookupMembershipResidual` built its stripped body: synthesize a `select <pk cols> from <schema>.<T>` AST, `ctx._buildPlan` + `optimizeForAnalysis` under `withSuppressedMaterializedViewRewrite`, locate `T`'s reference by base name, then `compileResidual(ctx, plan, tRelKey, tCols, 'pk')`. It goes through the full optimizer (`compileOverSources`), so an index whose leading columns are `T`'s join columns makes it a seek. Quote identifiers safely when building the AST (build AST nodes directly rather than SQL text if that is simpler).

### Seek on `T`'s join column — decision

The plan ticket left open how the candidate read becomes a seek (a user-declared covering maintained table keyed `(tag, entity_id)`, or reading candidates from the view's own backing). Decided here:

- **Chosen: read candidates from `T`, planned by the ordinary optimizer.** A plain secondary index on `T`'s join columns (`create index EntityTag_tag on EntityTag(tag)`) — or join columns leading `T`'s primary key — makes it a seek, and the same index serves the reverse residual's join from `P[k]` into `T`. No create-time seek gate: without an index each changed `P` key scans `T`, which is about the cost of the full rebuild the body gets today, and the per-statement degrade-to-rebuild still applies.
- **Rejected: reading candidates from the view's backing.** The backing holds the previous flush's output while the sources are live; a stale backing row at `k` whose `T` row moved to `k'` in the same statement would get a lookup-side delete that conflicts with the forward path's upsert, making op order matter. Also needs `T.a` projected and a declared index on the view.
- **Rejected: planning against a covering maintained table.** Maintenance residuals compile with the read-side materialized-view rewrite suppressed (`compileOverSources`), so a covering view would never be chosen; a secondary index on `T` gives the same seek.

SiteCAD therefore needs `create index … on EntityTag(tag)` for bounded per-key work; say so in the docs.

### Apply (`database-materialized-views-apply.ts`)

- `JoinResidualPlan`: replace `lookupMembershipResidualScheduler` with `lookupCandidateScheduler?: KeyedResidual<Scheduler>` (present iff candidate mode); update the interface doc (which still says "1:1 … proven by `proveOneToOneJoin`") and `lookupBindColumns`' doc (primary key in upsert-only mode, pair columns in candidate mode).
- `collectLookupResidualKeys`: in candidate mode, skip a key tuple with any NULL component — the join's `=` never matches NULL (`extractEquiPairs` only takes `=`, never `is`), so no output row can be joined to it, and skipping avoids the null-safe residual form, which is a whole-source scan (`selectResidualVariant`). Upsert-only mode is unchanged.
- `computeLookupResidualOps`: in candidate mode, per key `k`: run the reverse residual (produced set = canonical backing keys of its rows, as today), run the candidate residual, emit `delete-key` for each candidate key not produced, then upsert every reverse row. This replaces the membership branch; candidate rows are already backing-key tuples, so `buildPrimaryKeyFromValues(row, plan.backingPkDefinition)` builds the delete key directly. Byte-exact matching holds because both reads see the same live `T` bytes (keep the existing comment's reasoning).
- Update the `applyLookupResidual` doc to the soundness argument above (the "enforced RI" paragraph stays for upsert-only mode).

### Docs

- `docs/mv-maintenance.md` § `'join-residual'`: retitle (no longer only 1:1 — "inner join keyed by the driving table"), add the candidate-diff mode, its soundness argument, the gate table above, the null-key skip, the index advice, and replace the `WHERE handling` membership-residual text with the candidate diff. Fix the sentence "Outer joins and fanning joins are not made bounded-delta this way" — fanning on `T` (a `P` key that is not unique) still floors; dropping joins no longer do. Keep the anchor `#join-residual-11-innercross-join-shape` working or update every link to it (`grep -rn "join-residual-11" docs packages tickets`), including this ticket's `architecture:` field.
- `docs/materialized-views.md`: any strategy summary that says the join arm needs a foreign key.

## Edge cases & interactions

- **`P` row deleted while two `T` rows match** — both output rows deleted (the case the old design cannot do). Test.
- **`T` row's join column moves matched → unmatched → matched** — forward path: recompute yields nothing → delete, then upsert. Test (property suite covers it).
- **One statement changing a `T` row and its `P` row** — via the cascade (`EntityTag` insert changes `TagCount` → `SharedTag` and `EntityTag`); order of forward and lookup ops must not matter (soundness argument). Test (cascade suite).
- **`P` update changing its key value** (`k_old → k_new`) — both keys collected; `k_old`'s candidates not produced are deleted, `k_new`'s produced rows upserted. Covered by the property suite's `p-updateKey` mutation.
- **Composite join keys** — pairs map in order; candidate key and reverse key share pair order. Test (composite shape in the property suite).
- **Nullable `T` join column** — a `T` row with NULL `a` is never a candidate (key tuples with NULL are skipped and `=` never matches NULL) and its forward recompute yields nothing. Test (property suite uses a nullable `fk`).
- **NULL in `P`'s key** (a maintained `group by` source's NULL group) — skipped in candidate mode. By inspection.
- **`P`'s pair columns not unique** (fan-out on `T`) — `isUnique` fails → floor. By inspection; the existing ">2-source"/fanning floor suites stay green.
- **Collation/type mismatch between pair columns** — pair dropped by `collectSharedKeyPairs`; with no usable pair → floor. By inspection (the soundness note above).
- **Foreign-key join, no WHERE or `T`-only WHERE** — still upsert-only; `lookupCandidateScheduler` absent. The existing plan-selection test (~line 686) asserts this; rename its field.
- **Foreign-key join with a `P`-referencing WHERE** — now candidate mode; the existing "1:1 inner-join, P-WHERE membership flips" equivalence suite (~line 613) must stay green unchanged and is the regression check for removing `compileLookupMembershipResidual`. Update plan-selection assertions (~lines 697, 704) to `lookupCandidateScheduler`.
- **Outer, semi, anti joins** — still floor unless the shared-key arm takes them (it is tried first). By inspection.
- **Degrade-to-rebuild accounting** — each lookup key counts as one distinct key at the forward residual's cost, though a candidate-mode key costs a candidate read plus a reverse residual over `|C(k)|` rows. Same under-count the existing reverse residual has; leave a `NOTE:` tripwire at `applyResidualBatch`'s distinct-key count ("lookup keys are counted at forward cost; if a wide `P` key fan-out shows up slow, weight lookup keys by candidate count or stamp a lookup residual cost").
- **Statement-atomic rollback / OR FAIL** — unchanged machinery; the property suite's in-transaction + rollback assertions cover it.
- **Sync / replicable derivations** — no new functions or collations are introduced; nothing to do.

## Tests

The equivalence oracle (`assertEquivalent` / `readGroundTruth` compare the maintained view with the body evaluated live) is the check; add, don't multiply:

- **Property suite, no foreign key** — modelled on "1:1 inner-join shape" (~line 405), parameterized over two shapes, `numRuns` ~60 each, asserting `registeredPlanKind(db, 'mv') === 'join-residual'` first:
  - `t(id integer primary key, fk integer null)`, `p(id integer primary key, name text)`, body `select t.id, t.fk, p.name from t join p on t.fk = p.id`, an index on `t(fk)`; mutations: t insert / fk move (including to NULL and to a missing `p`) / key change / delete, p insert / name update / key update / delete (with matching `t` rows allowed — no foreign key).
  - Composite: `p(a, b, name, primary key (a, b))`, `t(id primary key, a, b)`, body joining on both columns plus a `P`-referencing WHERE (`where p.name <> 'z'`).
- **SiteCAD cascade, scripted** — the `EntityTag` / `TagCount` / `SharedTag` / `EntityShared` chain above with `create index … on EntityTag(tag)`, modelled on "shared-key join over maintained group-by sources" (~line 888): assert `EntityShared` registers `'join-residual'`; in a transaction, step through a tag reaching count 2 (one statement inserts the `T` row and, by cascade, the `P` row), a second entity gaining it, a tag dropping back to 1 (`P` row deleted while one `T` row still matches), an entity's tag rewritten from a shared to an unshared tag and back; assert all four views equal their bodies after each step and after rollback.
- **Plan selection** — rename the `lookupMembershipResidualScheduler` assertions (~686–704) and add one: the no-foreign-key body selects `'join-residual'` with `lookupCandidateScheduler` present.

No test for the seek itself — confirm by inspection during implement (e.g. compare the candidate residual's compiled cost with and without the index, or log the optimized plan once) and say what you saw in the review handoff.

## TODO

- Rename `collectSharedKeyPairs` / `SharedKeyPair` to join-generic names; keep the shared-key arm's behaviour identical.
- Restructure `buildJoinResidualPlan` into the three lookup modes; add the candidate-residual compile helper; delete `compileLookupMembershipResidual` and its imports.
- Replace `lookupMembershipResidualScheduler` with `lookupCandidateScheduler` in `JoinResidualPlan`; update docs on the interface.
- Candidate diff + NULL-key skip in `collectLookupResidualKeys` / `computeLookupResidualOps`; update `applyLookupResidual`'s doc.
- `NOTE:` tripwires: collation-mismatch foreign-key join now floors (at the gate); lookup-key degrade under-count (at `applyResidualBatch`).
- Tests as above; update the existing plan-selection assertions.
- Update `docs/mv-maintenance.md` § join-residual and `docs/materialized-views.md`; fix anchor links if the heading changes.
- `yarn workspace @quereus/quereus run lint`, `yarn test` (quereus package at least); `yarn test:store` is optional but worth one run since maintained tables on the store path are what SiteCAD uses.
