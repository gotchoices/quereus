description: A query that keeps only the rows where a column is not empty now reports that column as never empty, so a table built from such a query can declare it never empty and keep the same key. Review the change for soundness: the engine must never report a column as never empty when a row can hold an empty value there.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/analysis/null-rejection.ts  # new: nonNullAttributeOf, nonNullAttributesUnder, literalSqlValueOf (moved from fd-utils)
  - packages/quereus/src/planner/nodes/filter.ts  # getType/getAttributes narrow through Cached; computePhysical still reads the source
  - packages/quereus/src/planner/util/fd-utils.ts  # buildPredicateFacts records isNotNullCols via nonNullAttributeOf
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts  # tripwire NOTE on reattachUnconsumedConstraints
  - packages/quereus/src/planner/nodes/project-node.ts  # context: effectiveProjectionType, withChildren carries old attribute types (no edit)
  - packages/quereus/test/logic/51.7.1-maintained-table-filter-narrowed-not-null.sqllogic  # new
  - packages/quereus/test/logic/55.0.1-lens-prover-nullability.sqllogic  # appended basis9/app9 scenario
  - packages/quereus/test/alter-add-column-delegate.spec.ts  # new `it` on TotalMemoryModule
  - docs/types-inference.md, docs/types.md, docs/materialized-views.md, docs/lens-prover.md
----
# Review: a top-level `where c is not null` narrows `c` to not null

Requested from Lamina's board (`per-constraint-trust-state-replaces-grandfathering-flags`, Part 1), decided by Nathan Allan 2026-12-01; SiteCAD's move to Quereus 5.8 waits on it. The prereq (outer-join references carry the padded, nullable type) had landed before this work.

## What changed

- **`planner/analysis/null-rejection.ts`** (new) — `nonNullAttributeOf(conjunct)` returns the attribute id of the bare column one conjunct proves non-NULL, for four shapes: unary `c IS NOT NULL`, binary `c IS NOT <literal NULL>`, `NOT (c IS NULL)`, `NOT c`. `nonNullAttributesUnder(predicate)` collects them over the top-level `AND` chain (`splitConjuncts`) only. `literalSqlValueOf` moved here from `fd-utils.ts` (exported) so `analysis/` does not import from `util/`.
- **`FilterNode`** — three lazily built caches: the non-null id set, the attributes (`{ ...attr, type: { ...attr.type, nullable: false } }` for each id in the set, returning the source's array when nothing changes), and the relation type (column `i` narrowed when `source.getAttributes()[i].id` is in the set; keys, `isSet`, `rowConstraints`, `isReadOnly` passed through; returns the source's type object when nothing changes). The type cache keys off attribute ids, not object identity, so a source that mints a fresh attribute array on each call cannot cause every column to be narrowed. `computePhysical` is unchanged and still reads `this.source.getAttributes()`.
- **`buildPredicateFacts`** — the `AND` split moved to the top of the loop; each non-`AND` node calls `nonNullAttributeOf` once and maps through `attrIdToIndex`. The three old `isNotNullCols` population sites are gone; the `NOT col` arm keeps its numeric `literalEqs.set(cIdx, 0)`. `NOT (col IS NULL)` is newly recognized for guard discharge.
- **Tripwire `NOTE:`** at `reattachUnconsumedConstraints`: the narrowing relies on a module-claimed `IS NOT NULL` never being consumed as a seek key.
- **Docs** — `types-inference.md`: the prereq's `## Column reference types` section became `## Nullability of a column read through a relation`, with `### Outer joins` (the prereq's paragraph, unchanged) and `### Filters` (rule, shapes, what stays nullable, keys unchanged, why it holds through optimization, the grandfathering-module consequence, `#### Rejected alternatives`). The opening sentence and the `docs/types.md` topic-table row now mention it. `materialized-views.md` declared-shape paragraph and `lens-prover.md` *Type / nullability conformance* row each gained one clause, the lens one with the write caveat. `yarn docs:check` passes. No `docs/invariants.md` entry (13 words from its cap).

## Tests added

- `test/logic/51.7.1-maintained-table-filter-narrowed-not-null.sqllogic` — the reproduction flips (`T` accepted with `entity_id integer primary key`); maintenance follows the filter both ways (NULL→5 enters, 1→NULL leaves); the exact shape check still refuses a declared `null` (`T2`); an `OR` (`T3`), a bare column read through the padded side of a left join (`T4`) and `abs()` over that column (`T4c`) stay nullable; a view passes the narrowing through (`T5`); `update … where id is not null returning id` returns NULL. Each create also compares the declared primary key, so the derived key is pinned unchanged. `T4c` is now measured, not predicted: it errors with this ticket and the prereq both in. Passes in the memory and store lanes.
- `55.0.1-lens-prover-nullability.sqllogic`, appended `basis9`/`app9` scenario — a lens body `select * from basis9.t where note is not null` deploys under a `not null` logical `note` and reads `[{"id":1,"note":"a"}]`. Passes in both lanes.
- `alter-add-column-delegate.spec.ts`, new `it` on `TotalMemoryModule` (declares `permitsGrandfatheredNotNullViolators`) — a NOT NULL column added with NULL backfill; `maintained as select id, required from t where id is not null and required is not null` is accepted and empty, then holds `{ id: 1, required: 'x' }` after an update; the same body over a memory-module copy `m` is accepted. This covers the one-declaration-over-both-modules requirement. Passes under `QUEREUS_REPR_STRICT=1`.

## Validation run

From the repository root / `packages/quereus`, all green: `yarn build`; `yarn lint` (quereus: eslint + test typecheck); quereus `node test-runner.mjs` (11218 passing), `--store` (11211), `--repr-strict` (11228); `yarn test:scripts` and every other workspace's `test`; `yarn docs:check`; `yarn bench:gate` (counters match, ratio guards hold).

Measured with a scratch probe against the built `dist` (not committed): `where not (id is null)` and `where not v` narrow; `having max(v) is not null` narrows `m`; subquery, `distinct`, `union all` of two narrowed branches, and `order by … limit` keep the narrowing; `lower(name)` under `where name is not null` stays nullable; a multi-conjunct `where` narrows exactly the `is not null` columns.

## Existing tests updated

None. The full memory, store and repr-strict runs passed without changes, and a grep for `maintained as` bodies with `is not null` found only the new tests. No existing maintained-table, declared-shape or lens body declared the filtered column `null`.

## Known gaps / where to push

- **`NOT (c IS NULL)` and `NOT c` have no committed test.** I checked them only with the scratch probe. The four shapes are listed in one function, but neither of those two arms is pinned, and `NOT (col IS NULL)` is new to guard discharge. Decide whether one sqllogic line each is worth it.
- **`ProjectNode.withChildren` carries the old instance's attribute *types* as `predefinedAttributes`** while `getType()` recomputes from the new source. This was already true before this ticket, but narrowing gives it a new way to show up. If a rule moved a narrowing Filter below an already-built Project, that Project's attributes would stay un-narrowed, which only loses the narrowing. If a rule removed a narrowing Filter outright, a Project above it would keep announcing NOT NULL in `getAttributes()`. No current rule removes a Filter for these four shapes (see the reattach `NOTE:`); the statement-level announcement reads `getType()`. Worth checking whether a tripwire belongs at `ProjectNode.withChildren`.
- **Store-backed covering MVs persisted by an older build** (`create materialized view ix as select x, id from t where x is not null …`): the derived backing column `x` is now NOT NULL. Per the planning ticket, the adopt gate fails on reopen and `importMaterializedView` (`schema/manager.ts`) refills from the body, once. I did **not** reproduce this, because it needs a store written by the previous build. Mention it in release notes.
- **Completeness gaps, documented not fixed:** an expression over a narrowed column and a `GROUP BY` key over it stay nullable (they take their type from the FROM scope). Other null-rejecting predicates (`=`, ranges, `in`, `like`) are `tickets/backlog/feat-filter-narrows-on-null-rejecting-comparisons`.
- **Declared-versus-verified third state** (`declared-vs-verified-third-nullability-state`, in `implement/`): narrowing writes `{ ...type, nullable: false }`. Whichever of the two lands second should check this by inspection, per the planning ticket.
- **Operator spelling:** the recognizer and `splitConjuncts` compare operators case-sensitively (`'IS NOT NULL'`, `'AND'`), as `fd-utils` did. A synthesized lowercase `and` (`util/mutation-statement.ts`) is not split, which only loses a narrowing.

## Usage

```sql
create table Src (id integer null primary key, name text);
create table T (entity_id integer primary key, tag text)
  maintained as select s.id as entity_id, s.name as tag from Src s where s.id is not null;  -- accepted
```

Over a module that declares `permitsGrandfatheredNotNullViolators`, add one `is not null` conjunct per copied column.
