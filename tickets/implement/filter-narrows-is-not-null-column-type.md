description: A query that keeps only the rows where a column is not empty still reports that column as possibly empty, so a table built from such a query cannot declare the column as never empty. Make a top-level `where x is not null` mark `x` as never empty in the query's result type, without changing which columns form the derived key.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/analysis/null-rejection.ts  # new: the one "conjunct proves a column non-null" recognizer
  - packages/quereus/src/planner/nodes/filter.ts  # FilterNode.getType / getAttributes narrow; computePhysical unchanged
  - packages/quereus/src/planner/util/fd-utils.ts  # buildPredicateFacts — its isNotNullCols arms switch to the shared recognizer
  - packages/quereus/src/planner/nodes/project-node.ts  # effectiveProjectionType — already takes the source attribute's type (no edit)
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts  # reattachUnconsumedConstraints / holdsForEveryRow — add the tripwire NOTE
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts  # deriveBackingShapeUnguarded reads root.getType(); describeAttachShapeMismatch; computeBackingPrimaryKey (no edit)
  - packages/quereus/src/core/statement.ts  # getColumnDefs reads the optimized root's type (no edit)
  - packages/quereus/src/vtab/capabilities.ts  # columnNeverNullOnRead / permitsGrandfatheredNotNullViolators (context, no edit)
  - packages/quereus/test/logic/51.7.1-maintained-table-filter-narrowed-not-null.sqllogic  # new
  - packages/quereus/test/logic/55.0.1-lens-prover-nullability.sqllogic  # append one scenario
  - packages/quereus/test/alter-add-column-delegate.spec.ts  # one new `it` on TotalMemoryModule (grandfathered NULLs)
  - docs/types-inference.md, docs/materialized-views.md, docs/lens-prover.md
difficulty: medium
----
# A top-level `where x is not null` narrows `x` to not null

Requested from Lamina's board (`per-constraint-trust-state-replaces-grandfathering-flags`, "Part 1"); decided by Nathan Allan, 2026-12-01. SiteCAD's move to Quereus 5.8 waits on it.

**Why the prereq.** `declared-vs-verified-outer-join-reference-keeps-not-null` makes column references above an outer join carry the padded (nullable) type. Without it, this ticket opens a new path to an existing defect: measured with the narrowing patched in memory and no prereq, `create table T4c (k integer primary key, a integer) maintained as select o.k, abs(s.entity_id) as a from Other o left join (select id as entity_id from Src where id is not null) s on s.entity_id = o.k` was accepted and stored `a = NULL` in a NOT NULL column, because `abs` read the narrowed type captured from the subquery's output. The `T4c` test line below pins that.

## What is wrong (bare engine, v5.8.0, measured 2026-12-01)

```sql
create table Src (id integer null primary key, name text);
select s.id as entity_id from Src s where s.id is not null;      -- announced: entity_id nullable
create table T (entity_id integer primary key, tag text)
  maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null;
-- error: column 'entity_id': body derives nullable but the table declares not null
```

No row the body returns can hold NULL in `entity_id`, yet the column is typed nullable. The maintained-table shape check is exact in both directions, and `coalesce(s.id, -1)` narrows the type but loses the derived key ("body derives a 2-column primary key but the table declares 1"). The consumer that needs this first is a host whose source table lives in a module declaring `permitsGrandfatheredNotNullViolators`, where every column reads nullable (`columnNeverNullOnRead`, `vtab/capabilities.ts`): today no single maintained-table declaration is accepted over both that module and the memory module.

## What to build

1. **One recognizer.** New `packages/quereus/src/planner/analysis/null-rejection.ts` exporting:
   - `nonNullAttributeOf(conjunct: ScalarPlanNode): number | undefined` — the attribute id of the bare `ColumnReferenceNode` a single conjunct proves non-NULL in every row where the conjunct is TRUE. Shapes: `UnaryOpNode` `IS NOT NULL` over a column; `BinaryOpNode` `IS NOT` whose right side is a literal NULL (`literalSqlValueOf(right) === null`; that helper is module-private in `fd-utils.ts` today, so export it or move it beside the recognizer) over a column on the left; `UnaryOpNode` `NOT` over `UnaryOpNode` `IS NULL` over a column; `UnaryOpNode` `NOT` over a bare column (`NOT NULL` is NULL, so the row is rejected).
   - `nonNullAttributesUnder(predicate: ScalarPlanNode): ReadonlySet<number>` — walks top-level `AND` only (never into `OR`, `NOT (… and …)`, `CASE`, subqueries) and collects `nonNullAttributeOf` of each conjunct.
   Doc comment: conservative (an omitted id costs a narrowing, an included wrong id announces a NOT NULL that a row can violate); the constraint-operator counterpart for pushed filters is `NULL_EXCLUDING_OPS` in `vtab/best-access-plan.ts`; `tickets/backlog/feat-filter-narrows-on-null-rejecting-comparisons` and `tickets/backlog/feat-outer-join-to-inner-on-null-rejecting-filter` extend and consume this module rather than adding their own definition.
2. **Reuse it in guard discharge.** `buildPredicateFacts` (`planner/util/fd-utils.ts`) records `isNotNullCols` for exactly the first, second and fourth shapes today. Replace those three population sites with one call to `nonNullAttributeOf` per conjunct (mapped through `attrIdToIndex`), keeping the `NOT col` arm's numeric `literalEqs.set(cIdx, 0)` where it is. The third shape (`NOT (col IS NULL)`) is newly recognized there too; it is sound for the same reason.
3. **`FilterNode` narrows its output.** In `planner/nodes/filter.ts`, build two caches in the constructor (as `ProjectNode` does with `Cached`, `util/cached.ts`):
   - attributes: `source.getAttributes()` with every attribute whose id is in `nonNullAttributesUnder(this.predicate)` and whose `type.nullable !== false` replaced by `{ ...attr, type: { ...attr.type, nullable: false } }`. Same ids, names, `sourceRelation`. When nothing changes, return the source's array itself.
   - type: `source.getType()` with the same columns narrowed positionally (column `i` corresponds to `source.getAttributes()[i]`), and `keys`, `isSet`, `rowConstraints`, `isReadOnly` taken unchanged. When nothing changes, return the source's type object itself.
   `computePhysical` keeps reading `this.source.getAttributes()` (its `isColumnNonNullable` must not see the narrowing it is computing). Nothing else changes: `ProjectNode` already takes a projected bare column's type from the source attribute by id, and `Alias`, `Sort`, `Distinct`, `LimitOffset`, `Retrieve`, `RemoteQueryNode`, set operations and inner joins forward their sources' attributes.
4. **Tripwire.** At `reattachUnconsumedConstraints` in `planner/rules/access/rule-select-access-path.ts`, add a `NOTE:` that `FilterNode` narrowing (this ticket) relies on a module-claimed `IS NOT NULL` never being consumed as a seek key, so it is always re-applied by this Filter; a change that consumes it (`tickets/backlog/feat-store-claim-is-not-null-seek-bound`) removes the Filter and with it the narrowed announcement, unless the announced-type step in `feat-filter-narrows-on-null-rejecting-comparisons` lands first.

### Why the narrowing survives optimization today (verified while planning)

- `rule-select-access-path`: a module may claim `IS NOT NULL` handled (the memory module marks it handled on any declared NOT NULL column), but no seek role consumes it, so `reattachUnconsumedConstraints` puts a `FilterNode` back above the leaf — except when `holdsForEveryRow` says the column never reads NULL, in which case the column's type is already not null. `holdsForEveryRow` uses `columnNeverNullOnRead`, so under `permitsGrandfatheredNotNullViolators` the Filter is re-applied (measured: a stacked `Filter [IS NOT NULL required]` over the scan, no NULL emitted).
- A module answering `supports()` gets a `RemoteQueryNode` over the whole pipeline, which forwards the pipeline's type and attributes (`planner/nodes/remote-query-node.ts`).
- `rule-join-predicate-pushdown` moves a conjunct onto one side; the narrowed attributes flow up through the join (inner join forwards them; the preserved side of an outer join is not re-typed; nothing is pushed to a padded side).
- `rule-filter-merge` produces one AND, whose top-level conjuncts are the union.

Measured with an in-memory patch that does what step 3 describes (no repository edits): the reproduction above flips to success; `select *`, `distinct`, `union all`, subqueries and views keep the narrowing; `where a is not null or b = 1` does not narrow; a narrowed column read from a left join's padded side is nullable; `update … where x is not null returning x` stays nullable.

### Out of scope (filed)

- Other null-rejecting predicates (`x = …`, ranges, `in`, `between`, `like`, inner-join equality) and the announced-type step that makes a narrowing survive a predicate consumed as a seek key: `tickets/backlog/feat-filter-narrows-on-null-rejecting-comparisons`. With equality narrowing patched in, `where s.v = 3` over an index became an `IndexSeek` with no Filter and the announcement reverted to nullable, so those shapes cannot ship without that step.
- A checked assertion (raise on NULL, type not null, keep the key): `tickets/backlog/feat-not-null-assertion-keeps-derived-key`.
- **Not done, by decision:** accepting a declared `null` column over a body that derives not null. The shape check stays exact in both directions.

### Rejected alternatives

- **Relax the shape check** so `null` over a not-null body is accepted. Declined by the requester: a declaration must keep saying what has to hold.
- **`coalesce(x, …)`**: narrows the type but the projection is no longer a pass-through column, so the derived key is lost.
- **Re-resolve select-list references through a narrowed scope** (so `lower(s.name)` under `where s.name is not null` narrows too). Broader reach, but it changes the captured type of every reference above a WHERE; not needed for pass-through columns. Revisit with the backlog ticket above.
- **Announce types from the built (pre-optimization) plan now.** Not needed while `IS NOT NULL` is never consumed (above); it is the first step of the comparisons ticket, where it is observable and testable.

## Edge cases & interactions

- **Derived key unchanged.** `FilterNode.getType()` passes `keys` through, and `computePhysical` is untouched, so `keysOf` and `computeBackingPrimaryKey` see what they saw before. Verified by the reproduction's create succeeding against a declared single-column key (the shape check compares primary-key components) and by the full MV corpus staying green.
- **OR branch, CASE, NOT over a conjunction.** Not top-level conjuncts; no narrowing. Test line (OR).
- **Outer join padded side.** A bare narrowed column read through the padded side is re-typed nullable by `buildJoinAttributes`; a computed expression over it is typed nullable by the prereq ticket. Test lines `T4` (bare column) and `T4c` (computed).
- **Declared-versus-verified state** (`declared-vs-verified-third-nullability-state`, filed the same day). Narrowing writes `{ ...type, nullable: false }`, which in that design is the "declared and verified" state; its proposed lint rule keeps `nullable: false` over a spread legal and ignores `declaredNotNull` when `nullable` is false. Whichever of the two lands second checks this by inspection; no extra test.
- **Correlated references.** An `is not null` over an outer query's column names an attribute the Filter's source does not publish, so nothing is narrowed. Inspection.
- **Other conjuncts non-deterministic or with side effects.** Irrelevant: each emitted row satisfied the `is not null` conjunct on the value it carries. Inspection.
- **HAVING.** A HAVING filter is a `FilterNode` over the aggregate; `having max(v) is not null` narrows that output column. Sound for the same reason. Inspection.
- **Write paths.** UPDATE / DELETE WHERE filters narrow their source, but RETURNING resolves against its own row descriptor and stays nullable (measured); NOT NULL enforcement reads table schemas. Test line (`update … set id = null where id is not null returning id`).
- **Grandfathered module.** Under `permitsGrandfatheredNotNullViolators` with real NULLs in a declared NOT NULL column, the claimed filter is re-applied and no NULL escapes. Spec test below, which also runs under `yarn test:repr-strict`.
- **Isolation layer.** Staged rows are merged into the module's stream and the re-applied Filter re-checks them (`reattachUnconsumedConstraints` doc comment). Verified by `yarn test:store`.
- **Lens prover.** It reads the optimized body root's type, so a lens body `select * from basis.t where note is not null` now deploys over a `not null` logical `note` (measured). A write through that lens with a NULL `note` still lands in the basis and is invisible through the lens: logical NOT NULL is not attached to basis writes (`permitsGrandfatheredNotNullViolators` doc comment in `vtab/capabilities.ts`). Unchanged behaviour; say it in `docs/lens-prover.md`. Test: appended scenario below.
- **Covering MVs** (`create materialized view ix as select x, id from t where x is not null order by x`, used across `covering-structure.spec.ts`, `lens-enforcement.spec.ts`, `lens-prover.spec.ts`, `54-covering-mv-enforcement.sqllogic`): the derived backing column `x` becomes NOT NULL. The coverage prover reads the source schema, not the backing. Verified by those suites in both lanes. A store-backed MV persisted by an older build fails the adopt gate on reopen and is refilled from its body (`importMaterializedView`, `schema/manager.ts`), once; record that in the handoff.
- **Declared `null` over such a body** is now refused, at create and at reload. Intended. Grep the corpus and specs for maintained / declared-shape bodies with `is not null` and update any that declare the filtered column `null`, naming each in the handoff.
- **Completeness gaps, documented not fixed:** a computed expression over the narrowed column (`lower(s.name)`) and a GROUP BY key stay nullable, because they capture their type from the FROM scope.
- **Type object identity.** Spread the type, never clone `logicalType` (`mergeSetOpColumnType` and the write path compare logical types by identity). Inspection.
- **Cost.** Two lazily built caches per `FilterNode` instance; the recognizer is a walk over top-level conjuncts. Covered by `yarn bench:gate` in `yarn check`.
- **Host consequence (for the docs):** over a module declaring the flag, every copied column reads nullable, so one declaration accepted over both modules needs one `is not null` conjunct per copied column (measured: `where id is not null and required is not null`).

## Tests

**`packages/quereus/test/logic/51.7.1-maintained-table-filter-narrowed-not-null.sqllogic`** (new). Every line below was run against v5.8.0 with the narrowing patched in memory:

```
create table Src (id integer null primary key, name text);
insert into Src values (1, 'a'), (null, 'n');

create table T (entity_id integer primary key, tag text) maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null;
select * from T order by entity_id;
→ [{"entity_id":1,"tag":"a"}]

update Src set id = 5 where id is null;
select * from T order by entity_id;
→ [{"entity_id":1,"tag":"a"},{"entity_id":5,"tag":"n"}]

update Src set id = null where id = 1;
select * from T order by entity_id;
→ [{"entity_id":5,"tag":"n"}]

create table T2 (entity_id integer null primary key, tag text) maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null;
-- error: body derives not null

create table T3 (entity_id integer primary key, tag text) maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null or s.name = 'zz';
-- error: body derives nullable

create table Other (k integer primary key);
insert into Other values (5), (7);
create table T4 (k integer primary key, entity_id integer) maintained as select o.k, s.entity_id from Other o left join (select id as entity_id from Src where id is not null) s on s.entity_id = o.k;
-- error: body derives nullable

create table T4c (k integer primary key, a integer) maintained as select o.k, abs(s.entity_id) as a from Other o left join (select id as entity_id from Src where id is not null) s on s.entity_id = o.k;
-- error: body derives nullable

create view V as select s.id as entity_id, s.name as tag from Src s where s.id is not null;
create table T5 (entity_id integer primary key, tag text) maintained as select entity_id, tag from V;
select * from T5 order by entity_id;
→ [{"entity_id":5,"tag":"n"}]

delete from Src where id is null;
update Src set id = null where id is not null returning id;
→ [{"id":null}]
select * from T order by entity_id;
→ []
```

`T4c`'s expected error is predicted, not measured: it needs both this ticket and the prereq; with this ticket alone it is accepted (above), and at v5.8.0 it errors because nothing is narrowed. These pin: the reproduction flipping, maintenance following the filter both ways, the exact check still refusing `null`, the OR, padded-side and computed-over-padded cases staying nullable, a view passing the narrowing through, RETURNING not narrowed, and the derived key preserved (each create compares the primary key).

**`55.0.1-lens-prover-nullability.sqllogic`** — append (measured: deploys and reads `[{"id":1,"note":"a"}]`):

```
declare schema basis9 { table t ( id integer primary key, note text null ) }
apply schema basis9;
insert into basis9.t values (1, 'a'), (2, null);
declare logical schema app9 { table t ( id integer primary key, note text ) }
declare lens for app9 over basis9 { view t as select * from basis9.t where note is not null }
apply schema app9;
select * from app9.t order by id;
→ [{"id":1,"note":"a"}]
```

(follow that file's `-- run` separators and declaration layout.)

**`alter-add-column-delegate.spec.ts`** — one `it` on the existing `TotalMemoryModule` (declares the flag). Measured: `create table t (id integer primary key)`, insert ids 1 and 2, `alter table t add column required text not null` (rows backfilled NULL); `create table mt (id integer primary key, required text) maintained as select id, required from t where id is not null and required is not null` is accepted and `mt` is empty; after `update t set required = 'x' where id = 1`, `mt` holds `[{ id: 1, required: 'x' }]`. Also assert that the same `maintained as` declaration is accepted over a memory-module copy of `t`, which is the one-declaration-over-both-modules requirement.

No other new test: the recognizer, the cache and the fd-utils switch are covered by these and by the existing guard-discharge tests.

## Docs

- `docs/types-inference.md`: a section `## Nullability of a column read through a relation` (create it, and move into it the outer-join sentences the prereq adds, so relation-level nullability has one home; widen the doc's opening sentence and the `types-inference.md` row of the `docs/types.md` topic table to mention it), with a subsection on filters — the rule (top-level conjuncts, the four shapes, pass-through columns only), what stays nullable (OR, padded side, computed expressions and GROUP BY keys, RETURNING), keys unchanged, why it holds through optimization (the reattach rule), the host consequence above, and the rejected alternatives above as `### Rejected alternatives` bullets.
- `docs/materialized-views.md` § the declared-shape paragraph ("nullability (exact, both directions)"): one clause saying a body's top-level `where c is not null` makes `c` not null, linking the new subsection.
- `docs/lens-prover.md` coverage-checklist row *Type / nullability conformance*: one sentence that a body conjunct `where c is not null` makes `c` not null, plus the write caveat above.
- No `docs/invariants.md` entry (register is 13 words under its cap; `tickets/blocked/invariant-register-outgrows-word-cap.md`). Run `yarn docs:check`.

## TODO

- Add `planner/analysis/null-rejection.ts` with the two exports and doc comment.
- Switch `buildPredicateFacts`'s `isNotNullCols` population to `nonNullAttributeOf`.
- Narrow `FilterNode.getAttributes` / `getType` through constructor-built caches; leave `computePhysical` on the source.
- Add the tripwire `NOTE:` at `reattachUnconsumedConstraints`.
- Add `51.7.1-maintained-table-filter-narrowed-not-null.sqllogic`, the lens scenario, and the grandfathered-module spec case.
- Update existing tests that declare `null` over a narrowing body; list them in the handoff.
- Update the three docs; `yarn docs:check`.
- Run `yarn build`, `yarn lint`, `yarn test`, `yarn test:store`, `yarn test:repr-strict` from the repository root.
