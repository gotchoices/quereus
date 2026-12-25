---
description: A query can name the columns of a table function, as in `generate_series(1, 3) as g(n)`. When the engine writes such a query back out as SQL text, it leaves the names out. A saved view then fails after a reopen or shows its columns swapped, a materialized view of this kind cannot be created, and a program that parses, changes and re-emits a statement can run a different one.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/emit/ast-stringify.ts   # `fromClauseToString` (736-803): `functionSource` (760-774) prints the alias only, `subquerySource` (747-758) prints the list; `subqueryTargetToString` (895-901)
  - packages/quereus/src/parser/parser.ts   # reads the list into `columns` (1173-1241); no change
  - packages/quereus/src/planner/nodes/table-function-call.ts   # applies the list (56-61); no change
  - packages/quereus/test/emit/ast-stringify.spec.ts
  - packages/quereus/test/emit-roundtrip-positions.spec.ts   # line 95
  - packages/quereus/test/emit-roundtrip-property.spec.ts   # after `subquerySourceArb` (592); it generates no function sources
  - packages/quereus/test/view-mv-ddl-persistence.spec.ts
  - docs/sql.md   # `table_or_subquery` (387)
  - docs/sql-functions.md   # § 5.6 (351)
repro: read in the source at v6.4.0. Nothing was run.
severity: wrong-result
likelihood: normal-use
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

A saved view:

```sql
create table orders (id integer primary key, items json) using store;
create view order_items as
  select o.id, j.k, j.v from orders o cross join lateral json_each(o.items) as j(k, v);
```

The view works until the database is closed. Its saved text ends in `json_each(o.items) as j`, so after a reopen the function has its own column names again and `select * from order_items` fails: `j.k` is not a column.

With names that the function also has, nothing fails and the values are wrong. In `json_each(o.items) as j(value, key)`, `j.value` is the key. After a reopen it is the value.

A materialized view is filled by running its emitted body, so it fails at once:

```sql
create table src (id integer primary key, n integer);
create materialized view numbers as
  select s.id, g.v from src s cross join lateral generate_series(1, s.n) as g(v);
```

A program that parses a statement, changes it and runs `astToString` of the result runs a different statement:

| Written | Emitted |
|---|---|
| `delete from t where id in (select id from generate_series(5, 6) as g(id))` | `delete from t where id in (select id from generate_series(5, 6) as g)` |

The emitted form finds no `id` in `g`, whose column is `value`, and takes `t.id` from the outer statement. The condition is then true for every row, and the delete empties the table.

# Why

The parser stores the list in `FunctionSource.columns`. In `fromClauseToString` the case `functionSource` writes the alias and never looks at `columns`. The case `subquerySource`, a few lines above, writes both. `subqueryTargetToString` has a third copy of the same code.

The random round-trip test did not find this, because it generates no function sources.

# Expected

`parse(text(ast))` gives `ast` for a function source with a list of names, in every position a `from` clause can have.

# Direction

One helper, `sourceAliasToString(alias, columns)`, returns `''` without an alias, ` as a` without names and ` as a(b, c)` with them. Names are quoted as identifiers. All three places use it.

The parser gives `columns: []` for `as j()`. Write that as `as j`, which means the same.

A list may be shorter than the function's columns, and the rest keep their own names. The helper writes exactly what the tree holds and does not fill the list up.

# What changes in existing databases

- The text of an affected view or materialized view now has the list. The grammar is the same, so an older version reads the new text correctly. An older version that saves the definition again drops the names again.
- **Text that was saved without the names stays without them.** The names are gone. The view has to be created again. This belongs in the release note.
- `apply schema` compares the declared text with the catalog, so an affected view is replaced once.
- `BUILTIN_SEMANTICS_EDITION` need not rise. A derivation stamp holds the text of the body, so a body whose text changes stops matching by itself. A body that was saved without the names still means what its rows were computed from.

# Together with `bug-saved-sql-loses-parentheses-that-change-its-meaning`

Both change `ast-stringify.ts`: that ticket the expressions, this one the `from` clause. They share no lines and can land in either order. They belong in the same release, so that an affected definition changes its text once and one release note lists everything that has to be declared again. Both extend `emit-roundtrip-property.spec.ts`.

# Tests

- `view-mv-ddl-persistence.spec.ts`: the view above across a reopen, once with new names and once with the swapped names `as j(value, key)`. The first fails today with an error, the second with wrong values. Assert values, not only that the query runs.
- The same file: the materialized view above can be created, follows an update of `src.n`, and has the same rows after a reopen.
- `ast-stringify.spec.ts`: a function source with no alias, with an alias, with a full list, with a short list, with a name that needs quotes, and `as j()`. A subquery source and a subquery as the target of an update print what they print today.
- `emit-roundtrip-positions.spec.ts`: `delete from t where id in (select id from generate_series(5, 6) as g(id))` survives writing and reading. Compare syntax trees.
- `emit-roundtrip-property.spec.ts`: function sources with 0 to 3 names, `lateral` or not, on either side of a join.

# Docs

`docs/sql.md` and `docs/sql-functions.md` § 5.6 do not say that a table function takes a list of names. Add the list to the grammar and one example.
