---
description: Grouping the rows of `cross join lateral json_each(…)` by `value, id` puts rows with different values into one group and gives wrong counts, with no error. A fact that holds within one call of the function is applied across all of them.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer.md
files:
  - packages/quereus/src/planner/nodes/join-utils.ts   # `propagateJoinFds`, the `inner` / `cross` arm: the right side's FDs survive as `'determination'`
  - packages/quereus/src/planner/nodes/table-function-call.ts   # the function's advertised keys become the right side's keys
  - packages/quereus/src/func/builtins/json-tvf.ts   # `json_each` and `json_tree` advertise `id` as a key
repro: run on v6.3.0, 2026-12-24. The cause was read in the source at v6.4.0, where the same arm is unchanged; 6.4.0 was not run.
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-grouping-the-items-of-lists-by-two-columns-gives-wrong-counts`, 2026-12-24).

# Reproduction

```sql
create table T (id integer primary key, j text null) using memory;
insert into T values (1,'["Pole","East"]'), (2,'["Pole","West"]'), (3,'["Yard"]');

select s.value, s.id, count(*) as n
from T cross join lateral json_each(T.j) s
group by s.value, s.id;
```

| | Rows |
|---|---|
| Today | (Pole, 0, 3), (East, 1, 2) |
| Expected | (Pole, 0, 2), (Yard, 0, 1), (East, 1, 1), (West, 1, 1) |

These give the right rows:

- `group by s.value, s.key`: `key` is not an advertised key.
- `select distinct s.value, s.id`.
- the same query with `left join lateral … on true`, because the left arm drops the right side's FDs.
- a lateral subquery over a table with the primary key `(tid, k)`, filtered by `tid = T.id` and grouped by `v, k`.

A function registered by an application with `keys: [[{ index: 1 }]]` behaves as `json_each` does.

# Why

`json_each` advertises `id` as a key, which is true within one call. The join runs the function once per outer row. `propagateJoinFds` keeps the right side's FDs across an inner or cross join as `'determination'`: "every value claim survives unchanged". That is true when the right side is one relation joined to many rows. It is not true when the right side is computed from the outer row. `id → value` then holds for each outer row by itself, and rows of two outer rows can share an `id` and differ in `value`. Grouping reads the determination, drops `value` from the group key and picks one value for the group.

# Expected

When the right side of an inner or cross join reads the left side's columns, its value claims hold only together with the left row. Either drop them, or add a key of the left side to the determinants (`(T.id, s.id) → s.value`), which keeps the composite key that a materialized view over such a join needs.

The same question applies to what the same arm carries over beside the FDs: equivalence classes, constant bindings and domain constraints derived inside the right side. Pruning of `order by` keys reads the same facts; `order by s.id, s.value` came out in the right order on the data above, but that data does not separate the two cases.

Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. A stored view that groups over such a join holds the merged groups. Its key can change as well.

# Tests

The four queries above, the same with `json_tree`, and one with an application's function that advertises a key. Then the composite key: a materialized view over `T cross join lateral f(T.j)` still finds its key.
