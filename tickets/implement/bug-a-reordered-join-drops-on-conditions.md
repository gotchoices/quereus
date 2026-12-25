---
description: When the planner changes the order of a join of three or more sources, it keeps only `on` conditions of the form `column = column`. Every other condition is dropped without a message, and the query returns rows that do not match.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts   # `extractJoinGraph` (39; the only recorded form ~99), `buildLeftDeepPlan` (180), `buildBushyPlan` (214), the adoption test (355)
  - packages/quereus/src/planner/cache/correlation-detector.ts   # `collectExternalReferences`
  - packages/quereus/src/planner/rules/join/rule-join-greedy-commute.ts   # 51: the same guard for a source that reads another
  - packages/quereus/test/optimizer/join-quickpick.spec.ts
  - docs/optimizer-joins.md, docs/quickpick-design.md
repro: read in the source at v6.4.0. Nothing was run. The adoption follows from the cost arithmetic.
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table t (id integer primary key, a integer, b integer);
insert into t values (1, 0, 7), (2, 10, 7);

select t.id from t
  join (values (5), (6)) v(x) on t.a > v.x
  join (values (7), (8)) w(y) on t.b = w.y;
```

Expected: 2, 2. Returned: 1, 1, 2, 2. The condition `t.a > v.x` is not applied. Counts and sums over such a join are wrong too.

Two shapes reach it with default settings:

- a table joined to two constant lists, with a condition other than `column = column`;
- three ordinary tables with an `on` condition that holds a costly subquery. Dropping the subquery drops its cost, so the new order looks cheaper and is taken.

# Why

`ruleQuickPickJoinEnumeration` builds the join again from the graph that `extractJoinGraph` returns. The graph records only `column = column` between two different relations. It skips every other part of a condition, and the plan built from it does not have it.

# Expected

Every part of every `on` condition is applied exactly once, in any order the planner picks.

# Direction

- `JoinGraph.conjuncts` replaces `predicates`. It holds every part of every condition with the set of relations it reads. `collectPredicateAttributeIds` gives the columns, including those a subquery reads from outside.
- `isDueAt` says whether a join of two sets of relations is the first place where a part can run. `joinConditionFor` combines all parts due at one join. The left-deep builder, the bushy builder and the test "is this candidate connected" all use it.
- **Decline when a condition is non-deterministic or writes.** Another order would run it another number of times.
- **Decline when one of the relations reads a column of another one**, as `cross join lateral json_each(t.j)` does. Its source has to stay on its left. Compare `collectExternalReferences(rel)` with the map from attribute to relation. Today such an order fails with "No row context found" when it is taken. `rule-join-greedy-commute.ts` has the same guard.

# Edge cases

- One relation read (`on t.a > 5`): applied at the first join that takes the relation in.
- No relation read (`on ? > 0`): tied to the first relation, so it runs once.
- Three or more read: applied when the last one joins.
- A column of an enclosing query is always in scope and does not decide the place.
- Joins with only `column = column` between two relations get the same conditions at the same joins as before. Only the order inside an `and` can differ.

# Formats

Nothing in the stored layout changes. The result of a query does, and a materialized view over such a join can have stored the extra rows. Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Tests

In `join-quickpick.spec.ts`, a block "a reordered spine keeps every ON condition":

- the query above; it also checks that the order really changed. Fails today;
- an equality over an expression; conditions that read three, one and no relations;
- an `exists` that reads the joined sources only through its correlation;
- a condition that reads an enclosing query; one table with three lists;
- `random()` in a condition: the rule leaves the join alone;
- a lateral source among three relations: the rule leaves the join alone, and the rows are right;
- three ordinary tables with a costly subquery in a condition.

`docs/quickpick-design.md` and `docs/optimizer-joins.md` say which conditions the graph holds and when the rule declines.

# Related

The last review arm of `bug-join-order-depends-on-wall-clock` describes this defect as dormant. It can be reached, and this ticket takes that arm over. The rest of that ticket stands. `feat-join-on-condition-pushdown` (backlog) would move a condition on one table below the join; it finds fewer parts to place here and nothing else changes.

# Not verified

- That the guard for lateral sources costs no plan that is good today. A join with a lateral source was never reordered successfully, as far as the source shows.
