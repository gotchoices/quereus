---
description: A query with a window function ignores its final `order by` when the sort column is not written out in the select list. The rows come back in the window's own order, and `limit` keeps the wrong ones. There is no error.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/window-functions.md
files:
  - packages/quereus/src/planner/building/select.ts   # lines 253-292: the sort goes below the window; 321-324: the sort above is switched off
  - packages/quereus/src/planner/building/select-modifiers.ts   # `applyOrderBy` (line 133), which already sorts above the projection
  - packages/quereus/src/runtime/emit/window.ts   # `promote` (1083-1107, 1238): the emitted row is the one a sort key reads
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/logic/07.5-window.sqllogic
  - packages/quereus/test/plan/window-one-sided-frames.spec.ts
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table orders (id integer primary key, total integer, created integer);
insert into orders values (1, 10, 4), (2, 30, 3), (3, 20, 2), (4, 40, 1);
```

| Query | Expected ids | Today |
|---|---|---|
| `select id, row_number() over (order by total desc) as rk from orders order by created` | 4, 3, 2, 1 | 4, 2, 3, 1 |
| the same with `limit 2 offset 1` | 3, 2 | 2, 3 |
| `select *, row_number() over (order by total desc) as rk from orders order by id` | 1, 2, 3, 4 | 4, 2, 3, 1 |
| `… order by created, rk` | sorted by both | fails with `Column not found: rk` |

A column that comes only from `*` counts as not written out. With `partition by` the rows come back one partition after another.

# Why

`buildSelectStmt` looks for sort columns that are missing from the select list. When it finds one it puts the statement's sort **below** the `WindowNode`, where that column is in reach, and marks the `order by` as done. The window then sorts and partitions its input again, so the order is lost.

The sort does not have to go there. The scope that `applyOrderBy` uses for a window query holds the output columns first and the source columns after them, and the window passes the source columns through. `order by upper(x)` on an unselected `x` already takes this way and is right: the test looks only at plain column names.

# Expected

The final `order by` sorts the finished rows, after every window is computed. It decides the output order and which rows `limit` keeps.

# Direction

- `select.ts`: remove the search for missing columns, the `SortNode` below the window, and the flag that switches off the sort above. `applyOrderBy` then always sorts above the window's projection. `redirectPostAggregate`, `SortNode` and `buildOrdinalAwareExpression` are no longer needed in this file.
- At run time the key is read from the row the projection is working on. `emitProject` keeps that row's context live while it yields, and only `DistinctNode` can sit between the projection and the sort; it passes rows straight through. The note at `applyOrderBy`'s call says what to do if a buffering node is ever put there.
- A streaming window reads ahead of the row it emits (`lead`, frames with rows that follow). The context that was set last wins, and the window sets its own before each row it emits, so the key belongs to the emitted row. This rests on reading; the `lead` test below settles it. Run it also with `QUEREUS_CONTEXT_STRICT` on.
- Document it in `docs/sql-select.md`, `docs/window-functions.md` and the corollary in `docs/runtime.md`.

# What else changes

- `row_number() over ()` and ties inside a window no longer follow the final `order by`. Their order was never defined, and a query that selects the sort column already behaves so.
- A sort name that is both an output alias and a source column now means the alias, as in every other query.
- `select count(*), row_number() over (…) from t order by a` without `group by` was refused. It now sorts the input rows, as § 3.5 of `docs/sql-select.md` says for the same query without a window.
- **Slower when both orders agree.** `select *, row_number() over (order by id) … order by id limit 10` could stream and stop early, because the sort below was served by the key. Now every row is read and sorted. The same query with `id` in the select list already is. A rule that drops a sort over input already in that order would help both, and is a separate piece of work.

# Stored rows

- No storage or message format changes and base tables are not touched.
- **A view body can return other rows for the same text.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line. With `limit` in the body the set of rows changes while its key stays the same, so nothing else in a derivation stamp shows the difference.
- The key of such a materialized view can change, because its stored key starts with the order of the body (`computeBackingPrimaryKey`). On the next open the shapes differ, so the stored copy is dropped and filled again. A new `create table … maintained as` that declares the old key can be refused; opening an existing one does not run that check.
- A view body of this shape in `@quereus/store`, which keeps no stamps, is filled again only when the key changed. Otherwise it needs `refresh materialized view`, until `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` is done. This belongs in the release note.

# Tests

- `07.5-window.sqllogic`, a table whose window order, `created` order and `id` order all differ: the four queries above (the first fails today); `desc` with a qualified name; `partition by`; two different windows; `distinct`; `limit` inside a subquery.
- `lead(total) over (order by id) … order by created`: the key has to come from the emitted row.
- The two grouped queries there that sort by `wg.b` expect the wrong order today. Let their windows sort by `a, b`, so that the numbers are defined, and expect the order of `b`.
- `window-one-sided-frames.spec.ts`: its `range` cases stream only because the final `order by k, id` was sorted below the window. Give them an ordered source, `from (select * from r order by k, id) q`, or they stop testing the streaming path. The two cases that must stay buffered need the same, or they pass without testing anything.
- `docs/runtime.md` and a comment in `merge-join.ts` name line 1959 of `07.5-window.sqllogic`; adjust the number.
- With a store: a materialized view of this shape with `limit`, created by the old code and opened by the new.
