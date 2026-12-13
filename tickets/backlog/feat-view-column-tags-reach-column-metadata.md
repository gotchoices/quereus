----
description: A tag written beside a column inside a view's own SQL is visible only in that SQL today; make the engine's schema-inspection functions report it alongside the column, so a tool can read a view column's unit without re-parsing the view.
prereq: feat-a-select-result-column-carries-tags
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/ast.ts   # ResultColumnExpr.tags — where the tag lives after the prereq lands
  - packages/quereus/src/schema/view.ts   # ViewSchema: `columns?: ReadonlyArray<string>` — names only, no per-column record
  - packages/quereus/src/func/builtins/schema.ts   # schema() / view_info output columns
  - packages/quereus/src/planner/building/select-projections.ts   # where a result column becomes a projection attribute
tradeoffs: Nobody has asked for it — the requesting application reads the tag out of the view's own SQL, which it already stores — and exposing it means giving views a per-column metadata record they do not have today, plus deciding whether the declarative differ compares it, so a maintainer may reasonably leave the tag where it is.
----

# What this is about

A view's body can carry a tag beside one of its result columns — `select post_spacing with column tags (unit = 'm') from Fence` — once `feat-a-select-result-column-carries-tags` lands. The tag is kept in the parsed body and written back when the body is re-rendered, which is enough for a tool that stores the view's SQL and reads the tag from there.

It is *not* enough for a tool that asks the engine about a view's columns. `schema()`, `view_info` and `column_info` report a view's column names and types, and nothing about this tag, so such a caller has to fetch the view's SQL and parse it to learn that a column holds metres. A table's column tag has no such gap: it is part of the column's stored record and the inspection functions report it.

# Expected behaviour

Asking the engine for a view's columns should report the tags the body wrote on each one, in the same shape a table column's tags are reported.

A caller should be able to tell "no tags" from "a tag whose value is null", and the tags reported for a column should be the ones its body actually carries after any rename has rewritten the body.

# Open questions for whoever plans this

- A view has no per-column schema record today (`ViewSchema.columns` is a list of names). Exposing per-column tags means either adding one, or deriving the tags on demand from the body each time they are asked for.
- Which columns can carry them: an explicitly named view column list (`create view v (a, b) as …`) and a `select *` body both detach the output column from the body's result columns.
- Whether the declarative differ should compare them. They already ride the body text, so a tag edit is already seen as a body change; a second channel would need a reason.
- Whether a materialized view's backing columns should carry them too, which makes it a schema-change question rather than an inspection one.
