description: A query that keeps only the rows where a column is not empty now reports that column as never empty, so a table built from such a query can declare it never empty and keep the same key.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/analysis/null-rejection.ts
  - packages/quereus/src/planner/nodes/filter.ts
  - packages/quereus/src/planner/util/fd-utils.ts
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts
  - packages/quereus/src/planner/rules/subquery/rule-scalar-agg-decorrelation.ts
  - packages/quereus/test/logic/51.7.1-maintained-table-filter-narrowed-not-null.sqllogic
  - packages/quereus/test/logic/55.0.1-lens-prover-nullability.sqllogic
  - packages/quereus/test/alter-add-column-delegate.spec.ts
  - docs/types-inference.md, docs/types.md, docs/materialized-views.md, docs/lens-prover.md, docs/optimizer-rules.md
----
# A top-level `where c is not null` narrows `c` to not null

Requested from Lamina's board (`per-constraint-trust-state-replaces-grandfathering-flags`, Part 1), decided by Nathan Allan 2026-12-01; SiteCAD's move to Quereus 5.8 waits on it.

## What shipped

- `planner/analysis/null-rejection.ts` — one recognizer (`nonNullAttributeOf`, `nonNullAttributesUnder`) for the conjuncts that prove a bare column non-NULL: `c is not null` (unary, or binary `is not` with a literal NULL), `not (c is null)`, `not c`. It reads only the top-level `and` chain.
- `FilterNode.getType` / `getAttributes` announce those columns `nullable: false`. Ids, names, keys, `isSet`, row constraints and every physical property come from the source unchanged. `computePhysical` still reads the source's attributes.
- `buildPredicateFacts` (guard discharge, `fd-utils.ts`) reads the same recognizer, so `not (c is null)` now also discharges guards.
- A tripwire `NOTE:` at `reattachUnconsumedConstraints`: the narrowed announcement relies on a module-claimed `is not null` never being consumed as a seek key.
- Docs: `types-inference.md § Nullability of a column read through a relation` (with `### Filters` added beside the prereq's `### Outer joins`), plus one clause each in `types.md`, `materialized-views.md`, `lens-prover.md`.

Usage:

```sql
create table Src (id integer null primary key, name text);
create table T (entity_id integer primary key, tag text)
  maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null;  -- accepted
```

Over a module that declares `permitsGrandfatheredNotNullViolators`, add one `is not null` conjunct per copied column.

## Review findings

Read the implement diff (`ticket(implement): filter-narrows-is-not-null-column-type`) before the handoff, then probed the built engine with a scratch script (not committed).

**Soundness of the narrowing (the main question).** No case found where a column is announced NOT NULL while a row can hold NULL there, other than one that predates this change (see the recursive CTE below). What I checked:
- The recognizer: `not c` is sound for every type, since NOT of NULL is NULL and the row is dropped. Disjunctions, `case`, `(c is not null) = true`, `not not (c is null)` and `collate`-wrapped operands do not narrow (probed).
- Consumers that turn a non-NULL input into a possibly-NULL output: aggregates (`min`/`max`/`avg`/`sum` take only the argument's logical type and announce nullable), scalar subqueries (`ScalarSubqueryNode.getType` widens unless `alwaysYieldsARow`), `union all` with a NULL branch, and an outer join over a narrowed subquery. All announce nullable (probed).
- Optimizer removal of a narrowing filter. The narrowing states a fact about the rows that survive the predicate. Any rule that removes or moves the predicate without changing the result keeps that fact true, so a stale narrowed type left in a parent (e.g. `ProjectNode.withChildren`'s `predefinedAttributes`, the concern the handoff raised) can lose precision but cannot become false. The only way to get a false announcement would be a rule that deletes `c is not null` *because* the filter's own narrowed type says `c` is not null. No rule folds `is [not] null` by nullability (grep). So no tripwire at `ProjectNode.withChildren`.
- `rule-scalar-agg-decorrelation`'s filter site caps its rewrite with the original filter's (now narrowed) attributes. The rewritten filter keeps every bare-column conjunct, so the cap still holds.
- DML: `returning` resolves against the target row and stays nullable (pinned in 51.7.1 and checked under repr-strict). No DML builder or emitter reads plan-attribute nullability to skip a NOT NULL check (grep).
- The `Cached` attribute/type caches are safe because `source` and `predicate` are readonly and `withChildren` builds a new node.

**Found and filed — pre-existing:** a recursive CTE announces each column's nullability from its base case alone. `with recursive r(c) as (select 1 union all select null from r where c is not null) select c from r` announces `c` NOT NULL and yields a NULL. It reproduces with a literal base case, so this change did not cause it, but a narrowed base case is one more way to reach it. Filed `tickets/backlog/bug-recursive-cte-announces-base-case-nullability.md` (repro verified). The class-level check already exists: the repr-strict egress check `assertAnnouncedNonNull` catches it. Only a test of this shape was missing, so the ticket asks for that.

**Fixed inline (minor):**
- Added section 5 to `51.7.1-…sqllogic`: `not (id is null)` and `not id` each let a maintained table declare `entity_id integer primary key`. These were the two untested recognizer arms the handoff flagged, and `not (c is null)` is new to guard discharge.
- Stale comments and doc wording that still said a filter publishes its source's attributes "verbatim": `filter.ts` (`withChildren`), `rule-scalar-agg-decorrelation.ts` (two sites), `docs/optimizer-rules.md` (scalar-agg filter site).

**Refactor of `buildPredicateFacts`:** behaviour is unchanged for existing shapes. The old `columnIndexOf` also accepted only a bare `ColumnReferenceNode`, so moving `is not null` / `not c` recording to `nonNullAttributeOf` drops nothing. The numeric-only `literalEqs.set(cIdx, 0)` for `not col` is kept. `literalSqlValueOf` moved to `analysis/` so that `analysis/` does not import from `util/`.

**Tests reviewed:** the 51.7.1 sections, the lens `basis9`/`app9` scenario and the grandfathering-module spec each pin a named piece of the specification (shape check exact both ways, outer-join re-widening, lens conformance, the one-declaration-over-both-modules requirement). None restates the implementation or mocks an owned module. Nothing cut.

**Docs:** read every file the change touched, plus `optimizer-rules.md` and `optimizer-fd.md`. Only the stale wording above needed changing. `optimizer-fd.md`'s description of guard discharge is still accurate.

**Not checked (carried from the handoff):** reopening a store whose covering materialized view was persisted by an older build. Its derived backing column can now be NOT NULL, and the adopt gate should refill it from the body once. Not reproducible without a store written by the previous build. Mention it in release notes.

**Known completeness gaps, accepted and documented** in `types-inference.md`: expressions over a narrowed column and `group by` keys stay nullable; other NULL-rejecting predicates are `feat-filter-narrows-on-null-rejecting-comparisons`; the interaction with `declared-vs-verified-third-nullability-state` is to be checked by whichever of the two lands second. Case-sensitive operator matching (`'AND'`) only loses narrowings.

**Performance / resources:** the narrowing is computed lazily once per node and returns the source's own objects when nothing changes. Nothing to clean up.

**Validation:** `yarn build`, quereus `yarn lint`, quereus `node test-runner.mjs` (11218 passing), `--repr-strict` (11228), `--store` (11211), `yarn docs:check`: all green. My edits after the implement pass touch only one sqllogic file, comments and docs, so I did not re-run the other workspaces' suites.
