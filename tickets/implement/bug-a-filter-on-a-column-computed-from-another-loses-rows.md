---
description: When a subquery or view returns a column computed as another column plus or minus a constant, or its negative, and the original column is not returned too, a filter or join on the computed column can lose rows. The optimizer takes the computed value for the original one. There is no error.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `deriveProjectionColumnMap` (114-157) and its result type (47)
  - packages/quereus/src/planner/nodes/project-node.ts   # its uses (115, 215, 256, 283-295, 310)
  - packages/quereus/src/planner/nodes/returning-node.ts   # its uses (93, 201, 235, 260-268)
  - packages/quereus/src/planner/util/fd-utils.ts   # `projectFds` (373)
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/optimizer/fd-propagation.spec.ts
  - packages/quereus/test/optimizer/inclusion-dependencies.spec.ts
  - packages/quereus/test/optimizer/keys-propagation.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - docs/materialized-views.md
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table item (id integer primary key, qty integer not null check (qty >= 1));
insert into item values (1, 1), (2, 5);
```

| Query | Expected | Today |
|---|---|---|
| `select * from (select id, qty - 1 as spare from item) where spare = 0` | (1, 0) | no row |
| `select * from (select qty + 1 as s from item where qty = 5) where s = 6` | 6 | no row |

A join has the same fault. With `up(id)` and `down(k)` as integer keys and matching rows for each `-id`, `select * from (select -id as nid from up) u join down d on u.nid = d.k` returns 1 row in place of 3: a merge join is chosen, and its left input is sorted the wrong way round. If the subquery returns `qty` as well as `qty - 1`, the results are right.

# Why

`x + c`, `x - c`, `c - x` and `-x` give a different result for each different `x`. So a key on `x` is also a key on the computed column, and `deriveProjectionColumnMap` maps source column `x` to that output column for this purpose, when `x` itself is not in the output.

`ProjectNode` and `ReturningNode` use the same map for facts about the **value**: the range from a check constraint, a constant from a filter, which columns are equal, foreign key inclusion, and the sort order. None of these hold for the computed column. The optimizer then concludes that `spare = 0` contradicts `qty >= 1` and answers with no rows.

# Expected

Facts about uniqueness carry over to a computed column that is one to one with its source. Facts about value or order carry over only to a column that is passed on unchanged.

# Direction

- `deriveProjectionColumnMap` returns a second map, `bareMap`, with only the columns passed on unchanged.
- `ProjectNode` and `ReturningNode` use `bareMap` for equality classes, constants, value ranges, inclusion dependencies and the sort order. Keys keep the existing map.
- **Functional dependencies need both.** An unconditional one (`x` determines `y`) carries over through the existing map. One with a condition (`if x = 5, then …`) names a value of `x`, so its condition may use only `bareMap`. `projectFds` takes a second map for these.
- Say in the comment at the map which facts belong to which one, and state the rule in `docs/optimizer-fd.md`.

Only these two nodes call the function. Aggregates map plain columns only.

# What else changes

- **Order.** `(select id, v + 1 as w from t order by v)` no longer counts as sorted by `w`. A merge join on `w` can become a hash join or get an extra sort. Keeping the order for `x + c` would be correct in most cases, but needs rules for ties and nulls. It is left out here.
- **The key of some materialized views changes,** because a stored key starts with the order of the body. `select id, v + 1 as w from t order by v` was keyed `(w, id)` and is now keyed `(id)`. On the next open the shapes differ, so the stored copy is dropped and filled again, once. `create table … primary key (w, id) maintained as` with this body is refused from now on: write `order by w`, or key on `(id)`.
- **A view body can return other rows for the same text.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. In `@quereus/store`, which keeps no stamps, a materialized view whose key does not change stays without the lost rows until `refresh materialized view`, or until `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` is done. This belongs in the release note.
- Base tables and formats do not change. An `insert … select`, update or delete that used such a filter has already missed its rows, and nothing brings those back.

# Not covered

`x + c` counts as one to one even where it is not: when `c` is null, and for reals so large that adding `c` changes nothing. A `distinct` or a key built on it can then be wrong. That needs a ticket of its own.

# Tests

- `07.7.11-filter-on-computed-column.sqllogic` (new): the queries above (all fail today) for each of the four forms; the join on `-id` and on `pos + 1`, with and without a final `order by`; the same through a view and through a common table expression; `returning qty - 1`; both columns returned; a materialized view with such a column, its rows and its key, and its upkeep after a write.
- `fd-propagation.spec.ts`: a constant, a range and an equality on `x` are absent on `x + 1` and present on a renamed `x`; the key on `x` is still a key on `x + 1`; the sort order is dropped.
- `conditional-fds.spec.ts`: a dependency with a condition on `x` does not carry over to `x + 1`.
- `inclusion-dependencies.spec.ts`: a foreign key column plus one no longer counts as included in the parent.
- `keys-propagation.spec.ts`: keys through all four forms, as before.
