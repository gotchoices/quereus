---
description: A view that combines several tables with `union all` can mark each part with a constant, such as `cast('1' as integer) as kind`. Deleting or updating the rows of one part by that constant changes nothing and reports success, although the same filter finds the rows in a `select`.
architecture: docs/vu-setops.md
files:
  - packages/quereus/src/planner/mutation/set-op.ts   # `peelToLiteral` (1617), read by `legColumnKind`; the value becomes a binding in the leg's oracle (1915)
  - packages/quereus/src/planner/analysis/null-rejection.ts   # `literalSqlValueOf`, which applies casts as the runtime does
  - packages/quereus/test/logic/93.6-set-op-flagless-write.sqllogic
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: easy
tradeoffs: It only happens when the constant is written with a cast that changes its value, and writing the constant directly (`1 as kind`) avoids it.
---

Named in `bug-a-number-bound-as-text-finds-nothing-in-a-join`, which asked to file it once that ticket landed. It has a different cause and code site.

# Reproduction

Run on the tree of 2026-12-30.

```sql
create table b1 (id integer primary key, n text);
create table b2 (id integer primary key, n text);
insert into b1 values (1, 'a');
insert into b2 values (2, 'b');
create view v as
	select id, n, cast('1' as integer) as kind from b1
	union all
	select id, n, cast('2' as integer) as kind from b2;
```

| Statement | With `cast('1' as integer) as kind` | With `1 as kind` |
|---|---|---|
| `select * from v where kind = 1` | finds row 1 | finds row 1 |
| `delete from v where kind = 1` | **removes nothing, no error** | removes row 1 |
| `update v set n = 'z' where kind = 1` | **changes nothing, no error** | changes row 1 |
| `insert into v (id, n, kind) values (3, 'c', 1)` | **refused: "the supplied values are consistent with no writable leg"** | inserted into `b1` |

# Why

Before a write goes to a part of the union, the engine checks whether the filter can match that part's constant. `peelToLiteral` reads the constant from the SQL text and drops the cast, so it compares the text `'1'` with the number 1, finds that they differ, and skips the part.

# Expected

The check uses the value the view shows for that column. A write reaches the same rows as a `select` with the same filter.
