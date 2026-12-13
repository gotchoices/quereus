---
description: Let a column of a select carry metadata tags, written beside it as `<expr> as <alias> with tags (unit = 'm')`, the way a table's column already can. An application can then say what a view's computed column holds (its unit, for example) in the view's own SQL, and the tag survives parse, render and rename.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # the result-column parse (~l.950, where `with inverse` is taken via parseInverseClause ~l.2989); the view statement's trailing view-level `with tags`
  - packages/quereus/src/parser/ast.ts   # ResultColumnExpr (~l.600): `expr`, `alias`, `inverse`; no `tags`
  - packages/quereus/src/emit/ast-stringify.ts   # result-column rendering (~l.550-560, where `with inverse` is written back)
  - docs/sql-select.md   # § Result-column inverses (WITH INVERSE), the neighbouring clause
  - docs/sql-views.md, docs/sql-alter-rename.md   # view bodies; renames that rewrite a view's body in place
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-select-result-column-carries-tags`, 2026-12-08; not in 6.2.0). SiteCAD's follow-up, `a-view-column-says-what-unit-it-holds`, waits on a release carrying this.

# Use case

A table's number column declares its unit as a column tag: `post_spacing real with tags (unit = 'm')`. SiteCAD wants a view's column to declare its unit in the view's own body, on the result column it describes:

```sql
select f.id as id,
       f.post_spacing as post_spacing with tags (unit = 'm'),
       coalesce(…) as line_length with tags (unit = 'm')
  from Fence f
```

The body is the view's single source of truth, and every rename path already rewrites it, so a tag there cannot drift from the column it describes, as a separate column-name → unit map would.

# Requirements

1. **Parse.** `<expr> [as <alias>] with tags (<name> = <literal>, …)` parses as a result column in any select, including a view body inside `declare schema { view V as … }` and a `create view`. The result-column parse already takes `with inverse (…)` at that position; whether both clauses may stand on one column, and in which order, is this ticket's call.
2. **AST.** The tags land on the result column, e.g. `ResultColumnExpr.tags?: Record<string, SqlValue>`, as on a column definition.
3. **Render.** `selectToString` writes them back, so parse → render → parse gives the same tags. SiteCAD stores the rendering, not the author's text.
4. **Rename.** A table or column rename that rewrites a view's body in place keeps each result column's tags on that column.

The ambiguity to settle: a view-level trailing `with tags` after a body whose last result column could also take tags (`create view V as select 1 as x with tags (…)`, no `from`). SiteCAD refuses view-level tags on its own views and renders every body with Quereus's emitter, so it needs only that parse and render agree; which reading wins is Quereus's choice, documented.

Not needed by SiteCAD: the planner may ignore the tags (they are information, like every tag); they need not reach a planned column's attributes, `select *` over the view, or the declarative differ's comparison. Carrying them onto the view's column metadata (so `schema()` or a column-info function reports them) would be natural, but is the plan stage's call, not a requirement.

# Observed today (6.1.0; 6.2.0's parser and AST are the same)

| Statement | Result |
|---|---|
| `create view V2 as select id, a with tags (unit = 'm') from T` | `Expected statement type …, got 'from'` |
| `create view V3 as select id, a as a2 with tags (unit = 'm') from T` | same |
| `create view V4 (id, a with tags (unit='m')) as select id, a from T` | `Expected ')' after view column list` |

Related: `backlog/debt-ast-result-column-shares-column-tag` (`ResultColumnExpr` and `ColumnExpr` share `type: 'column'`). A walker that scans for column tags may meet the new field on the wrong node type, so the plan should check whether that debt should land first.
