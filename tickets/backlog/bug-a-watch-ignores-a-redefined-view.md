---
description: A program that watches a query over a view keeps watching the old tables after the view is given a different definition, so it is never told of changes to the tables the view reads now.
architecture: docs/change-scope.md#schema-change-invalidation
files:
  - packages/quereus/src/planner/analysis/change-scope.ts   # `ChangeScope` and `analyzeChangeScope`: the scope records only base tables
  - packages/quereus/src/core/database-watchers.ts   # the schema listener matches events against those table names only
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Redefining a view while a program watches it is rare, the fix adds a field to a public type, and a program that redefines views can re-subscribe itself.
----
# What goes wrong

`db.watch` takes a scope: the list of tables whose changes can alter a query's result. It is computed from the optimized plan, and a subscription ends when a schema change could make it wrong. The scope does not record what else that plan was built from, so some of those schema changes cannot be matched to the subscription:

| Change | Shown by |
|---|---|
| A plain view the query reads is dropped and created with another body | run |
| A materialized view the query reads is given another body (`alter table v set maintained as …`) | run |
| A table was removed from the plan because of one of its own constraints, and that constraint is later dropped | documented in § Schema-change invalidation; not run |

# Reproduction

```js
await db.exec('create table a (id integer primary key); create table b (id integer primary key)');
await db.exec('create view v as select id from a');
let calls = 0;
db.watch(db.prepare('select * from v').getChangeScope(), () => { calls++; });
await db.exec('drop view v; create view v as select id from b');
await db.exec('insert into b values (1)');   // calls is 0, although the result of the query changed
await db.exec('insert into a values (1)');   // calls is 1, although the result did not change
```

The same happens with `create materialized view v as select id from a` followed by `alter table v set maintained as select id from b`.

# Expected

The subscription ends, as it does for any other schema change that could make its scope wrong. One cause covers all rows: a scope should also carry the schema objects its plan depended on, including those the optimizer removed, and the listener should match events against them. A hand-built scope without that information keeps today's behaviour. Statistics, plain indexes, tags, defaults and added constraints must still leave the subscription in place.
