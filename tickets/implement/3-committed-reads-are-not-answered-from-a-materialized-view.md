description: A query that asks for the last committed state of a table can be answered from a materialized view, which already holds the open transaction's changes, so it returns uncommitted rows. Such a query must read the table itself.
architecture: docs/mv-query-rewrite.md
difficulty: easy
repro: verified
files:
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts   # `walkScanFilterChain` (single-source arms) and `analyzeJoinQueryFragment` (join arm)
  - packages/quereus/src/planner/nodes/reference.ts   # `TableReferenceNode.readCommitted`
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION`
  - packages/quereus/test/query-rewrite-equivalence.spec.ts
  - docs/mv-query-rewrite.md
----

Taken out of `backlog/bug-a-materialized-view-miscounts-or-keeps-rows-that-never-were` (its first row), because `distinct-reaches-materialized-view-substitution` would otherwise give `select distinct` over a grouped view the same fault, which it does not have today.

# What is wrong

`committed.t` is a `TableReferenceNode` over the same `TableSchema` as `t`, with `readCommitted` set to true. The matcher that answers a query from a materialized view compares only the table's qualified name, so it treats the two as the same table. A view's rows follow the open transaction, so the query returns uncommitted rows. An assertion that compares the old state with the new can pass when it should fail.

All three existing arms (projection and filter, aggregate, join) were run on the memory backend on 2026-12-31, and all three are wrong:

```sql
create table p (id integer primary key, name text not null);
create table t (id integer primary key, pid integer not null references p(id), a integer not null, b integer not null);
insert into p values (1, 'x'), (2, 'y');
insert into t values (1, 1, 1, 1), (2, 2, 2, 1);
create materialized view f as select id, a from t where a > 0;
create materialized view g as select a, b, count(*) as n from t group by a, b;
create materialized view j as select t.id, t.a, p.name from t join p on t.pid = p.id;
begin;
insert into t values (3, 1, 9, 1);
select id, a from committed.t where a > 0;                                        -- today also (3, 9)
select a from committed.t group by a;                                             -- today also 9
select t.id, p.name from committed.t join committed.p on t.pid = p.id;            -- today also (3, 'x')
select t.id, p.name from committed.t as t join p on t.pid = p.id;                 -- the same, one side only
```

# The change

A fragment that reads any table with `readCommitted` is not a candidate for the rewrite. Two sites decide it, both while the fragment is analyzed, before any view is looked at:

- `walkScanFilterChain`: return `undefined` when the leaf `TableReferenceNode` has `readCommitted`. This covers the projection and aggregate arms, and the DISTINCT arm the dependent ticket adds.
- `analyzeJoinQueryFragment`: return the `'shape'` failure when either of the two table references has `readCommitted`.

No new failure reason is needed.

This changes the rows a query returns, so the rule in `docs/releasing.md` § The semantics edition applies. `BUILTIN_SEMANTICS_EDITION` is 2 both at tag `v6.5.0` and in the tree when this was planned, so it goes to 3 with a new history line naming this ticket. If another ticket has already raised it since that tag, add this name to its line instead.

## Edge cases & interactions

- **One side of a join is `committed.`, the other live.** Must decline. Covered by the test.
- **A live query beside a committed one in the same statement** (`t` joined with `committed.t`, or an `exists` over one of them). The live fragment may still be rewritten, because each fragment is analyzed on its own. A join of `t` with `committed.t` is already refused as a self-join. By inspection.
- **Outside a transaction** the view and the committed state agree, and a committed query is now slower there. Accepted: the plan is cached and may run later inside a transaction, so the decision cannot depend on the transaction state.
- **A view body that names `committed.`** is not affected. The rewrite is suppressed while a view's own body is planned.
- **Store backend.** `bug-store-committed-ref-sees-uncommitted-rows` is a separate fault in how the store reads `committed.`, so put the test in the memory-only spec below, not in a `.sqllogic` file that `yarn test:store` also runs.

## TODO

- Decline at the two sites above, with a short comment saying why.
- Add one test to `query-rewrite-equivalence.spec.ts` that runs the four queries above inside the open transaction and expects only the committed rows. Confirm it fails before the change.
- Raise the semantics edition as described.
- Add one sentence to `docs/mv-query-rewrite.md` (§ Automatic query rewrite) saying that a `committed.` reference is never answered from a view.
- Run `yarn workspace @quereus/quereus run lint`, `yarn test`, and the docs check that `yarn check` runs.
