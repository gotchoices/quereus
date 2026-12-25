description: A database-wide rule can be created while existing rows already break it, and the query planner then assumes every row obeys it, so queries can return wrong results.
files:
  - packages/quereus/src/runtime/emit/create-assertion.ts  # `emitCreateAssertion` (l.58-113): builds the violation SQL, plans it to find dependent tables, registers the assertion; never runs the violation query
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts  # `getAssertionHoistedConstraints` (l.94-160): turns every qualifying assertion into facts on its table, with no state saying whether the stored rows were checked
  - packages/quereus/src/planner/analysis/assertion-classifier.ts  # `classifyAssertionForHoisting` (l.47-133): decides which assertions are hoisted
  - packages/quereus/src/planner/nodes/reference.ts  # `computePhysical` (l.157-172): folds the hoisted facts into the table reference
  - packages/quereus/src/schema/assertion.ts  # `IntegrityAssertionSchema`: no verification field
  - packages/quereus/src/schema/schema-differ.ts  # `apply schema` creates assertions by running `create assertion` text (`createAssertionToString`, l.1466)
  - docs/sql-ddl.md  # § 2.6.1 CREATE/DROP ASSERTION: creation plans the body; nothing about existing rows
  - docs/optimizer-fd.md  # assertion hoist section (around l.355-380)
  - docs/module-capabilities.md  # § Constraint verification state: the precedent for CHECKs and foreign keys
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Assertions are usually created before the data they govern, and both fixes cost something real (a full evaluation of the predicate at every creation, or a new per-assertion state to carry and persist), so a maintainer may prefer to document that an assertion must hold when it is created.
----

# An assertion created over rows that already violate it is used as a fact

## What is wrong

`create assertion` accepts a predicate that the rows already stored violate: it plans the body (`docs/sql-ddl.md` § 2.6.1: "The CHECK body is **validated at create time**, at exactly the strictness a `CREATE VIEW` body is validated") but never runs it. An assertion of the form `not exists (select 1 from T where P)` is then hoisted onto `T` as the per-row fact `not P` (`assertion-hoist-cache.ts`), and the planner uses that fact to rewrite queries. Rows that break it disappear from query results.

Observed on current source, default options, memory tables. Each query was run against the same table without the assertion for comparison.

Equality form:

```sql
create table t (id integer primary key, a real, b real);
insert into t values (1, 1, 1), (2, 2, 1);
create assertion ax check (not exists (select 1 from t where a <> b));   -- accepted
```

| query | with the assertion | correct |
| --- | --- | --- |
| `select * from t where a = 2` | `[]` | `[{id: 2, a: 2, b: 1}]` |
| `select * from t where b = 2` | `[]` | `[]` |
| `select b, a, count(*) as n from t group by b, a order by b, a` | `[{b: 1, a: 1, n: 1}, {b: 1, a: 2, n: 1}]` | same |
| `select distinct a, b from t order by a, b` | `[{a: 1, b: 1}, {a: 2, b: 1}]` | same |
| `select * from t where a <> b` | `[{id: 2, a: 2, b: 1}]` | same |

The plan of the wrong query shows the equivalence `a = b` in use: the filter becomes `FILTER | WHERE a = 2 and t.b = 2`, which row 2 (`b = 1`) fails.

Range form:

```sql
create table t (id integer primary key, a real, b real);
insert into t values (1, -5, 0), (2, 3, 0);
create assertion ap check (not exists (select 1 from t where a < 0));   -- accepted
```

| query | with the assertion | correct |
| --- | --- | --- |
| `select * from t where a < 0` | `[]` | `[{id: 1, a: -5, b: 0}]` |
| `select count(*) as n from t where a >= 0` | `[{n: 1}]` | same |
| `select count(*) as n from t where a < 0 or a > 100` | `[{n: 1}]` | same |

The plan of the wrong query is `EMPTYRELATION | EMPTY RELATION (3 cols)`: the hoisted range `a >= 0` contradicts the filter, so the filter is folded away.

What a user sees on later writes (observed). The statement that creates the assertion succeeds. A write to another table (`insert into other values (1)`) succeeds. Every insert or update of `t`, whether it touches the violating row or another row, fails at commit with `Integrity assertion failed: ax [(1)]` (or `ap`), because commit-time enforcement re-runs the predicate over the whole table. `delete from t where id = 2`, which removes the violating row, succeeds, and after it the assertion holds. Until such a write, reads of `t` return wrong results with no error.

By reading, no other path checks the data either:

- `emitCreateAssertion` (`runtime/emit/create-assertion.ts` l.58-113) builds the violation SQL, plans it only to record dependent tables (`discoverDependentTables`), and registers the assertion with `schemaManager.addAssertion`. Nothing executes the violation query.
- `apply schema` creates an assertion by running the `create assertion` text the schema differ generates (`schema-differ.ts` l.1466), so it goes through the same emitter and has the same exposure.
- `SchemaManager.importCatalog` does not accept `create assertion` (it throws for statement types other than tables, indexes, views, materialized views and index tag changes), and no assertion persistence was found in `packages/quereus-store`. An application that re-creates its assertions after reopening a database, or a peer that replays the statement, runs the same emitter and has the same exposure.

## The nearest precedents

- `alter table … add constraint … check` scans the existing rows before the CHECK is declared and refuses the statement when a row violates it (`rejectCheckViolatedByExistingRows`, `runtime/emit/add-constraint.ts` l.350-359). The scan runs before the CHECK becomes visible to the planner, precisely so that the planner cannot fold the scan's own `where not (…)` to empty.
- A CHECK or foreign key installed without that scan is recorded as unverified and contributes no fact (`docs/module-capabilities.md` § Constraint verification state).

Assertions have neither: no creation-time check of the stored rows, and no verification state (`IntegrityAssertionSchema` in `schema/assertion.ts` has no such field). The hoist (`getAssertionHoistedConstraints`) treats every qualifying assertion as true of every stored row.

## Expected behaviour

The planner never uses an assertion as a fact about rows that were not checked against it.

## Direction to weigh

- **(a) Check at creation.** `create assertion` evaluates the predicate over the existing rows and refuses when it is violated, as `add constraint … check` does. Cost: one full evaluation of the violation query at every creation, including each `apply schema` that recreates an assertion and each application or sync replay of the statement. Open: the evaluation must run with the hoist suppressed for that assertion (the evaluator already sets `isAssertionHoistSuppressed` while compiling its own query), and any future path that restores an assertion without the statement must check too.
- **(b) Hoist only checked assertions.** Creation stays as it is, and an assertion is not hoisted until something has checked the stored rows, through a verification state like the one CHECKs and foreign keys carry. Cost: a new state to carry, to persist or recompute wherever assertions are restored, and to set when a commit-time evaluation passes. Open: the user still holds violating rows and every write to the table fails until they are removed, as today.

`bug-an-assertion-is-gone-after-a-reopen` saves assertions and restores them with a new field `IntegrityAssertionSchema.unverified`, which `classifyAssertionForHoisting` reads. If it lands first, option (b) is: `create assertion` sets the same field, and something clears it after a full check. The line under "What is wrong" that says `importCatalog` does not accept `create assertion` is then out of date. Until this ticket lands, an assertion that `apply schema` drops and creates again loses the flag and is trusted.
