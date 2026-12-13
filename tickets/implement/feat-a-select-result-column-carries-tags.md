----
description: Let a column of a select carry metadata tags written beside it, the way a table's column already can, so a view can say in its own SQL what a computed column holds (its unit, for example). The tag survives parse, re-rendering and renames.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/parser.ts   # columnList() ~l.905-958 (result-column parse); parseInverseClause ~l.2989; checkWithDefaults ~l.2242 (the lookahead pattern to copy); parseTags ~l.4445
  - packages/quereus/src/parser/ast.ts   # ResultColumnExpr ~l.600
  - packages/quereus/src/emit/ast-stringify.ts   # resultColumnToString ~l.552; tagsBodyToString ~l.1800
  - packages/quereus/src/planner/building/select-projections.ts   # ~l.168 validateAuthoredInverses — the eager result-column validation seam
  - packages/quereus/src/schema/reserved-tags.ts   # TagSite union ~l.47
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # ~l.364 rebuilds a result column field-by-field
  - packages/quereus/src/schema/lens-compiler.ts   # ~l.1489/1510 composes an effective body from override result columns
  - packages/quereus/test/visitor.spec.ts   # ~l.160 ResultColumnExpr field ledger
  - packages/quereus/test/emit-roundtrip-property.spec.ts   # ~l.429 selectWithInverseArb
  - packages/quereus/test/emit-roundtrip.spec.ts   # ~l.332 view-body round-trip cases
  - packages/quereus/test/logic/41.3-alter-rename-propagation.sqllogic   # rename-propagation suite
  - docs/sql-select.md   # § Result-column inverses / § Insert defaults — the neighbouring clauses
difficulty: medium
----

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-select-result-column-carries-tags`, 2026-12-08). SiteCAD's follow-up, `a-view-column-says-what-unit-it-holds`, waits on a release carrying this.

# Use case

A table's number column declares its unit as a column tag: `post_spacing real with tags (unit = 'm')`. SiteCAD wants a view's column to declare its unit in the view's own body, on the result column it describes, so the tag cannot drift from the column it describes the way a separate column-name → unit map would. The body is the view's single source of truth and every rename path already rewrites it.

# The spelling: `with column tags (…)`, not `with tags (…)`

**The clause is `<expr> [as <alias>] with column tags (<name> = <literal>, …)`.** The plan ticket asked for the bare `with tags (…)` at that position and left the view-level-versus-column-level reading to Quereus. The bare spelling turns out not to be available there, and the reason is stronger than a reading preference:

A view's own trailing `with tags (…)` is parsed immediately after the body (`createViewStatement`, `createMaterializedViewStatement`, `declareViewItem`, `declareMaterializedViewItem`, and `parseTableTrailingClauses` after `maintained as <body>`). When the body has no `from`, that position is also where a result-column clause would sit, and the body's column list is parsed **first** — so a result-column `with tags` would win and the view-level clause would become unreachable. Measured on the tree at HEAD:

```
create view v as select 1 as a with tags (p = 't')   →  tags land on the VIEW  (today)
```

That exact shape is the canonical fixture for view tags across `test/view-mv-ddl-persistence.spec.ts` (persistence, export/import, catalog reopen — `select 1 as a with tags (purpose = 'test')` and ~8 sibling cases) and `test/emit-roundtrip.spec.ts:307`. Worse than the test churn: a view's tags are **persisted as rendered DDL and reparsed on reopen**, so moving the reading would silently relocate stored view tags onto a result column the next time an existing database is opened. That is a data-fidelity break, not a grammar preference, so the bare spelling at that position stays with the view.

The alternatives considered and rejected:

- **Decide by what follows the clause** (take it as a column clause when a comma or a select-tail keyword follows, leave it to the DDL otherwise). Needs an exhaustive follow-set the grammar must keep in sync forever — a select-tail keyword added later would silently change the meaning of existing SQL — and makes one clause mean two things depending on context. This is the "janky half-baked parser" AGENTS.md rules out.
- **Thread a flag so the clause is suppressed only in a DDL body's outermost column list.** Same text would then mean two different things inside and outside a view body — and SiteCAD's bodies are exactly the DDL case, so the feature would be unusable where it is needed.
- **Write the clause before the alias and require an alias** (`<expr> with tags (…) as <alias>`). Unambiguous, and keeps the bare keyword — but puts the clause in a position no sibling clause uses, makes the alias mandatory, and splits a column carrying both clauses across its alias (`expr with tags (…) as a with inverse (…)`).

`with column tags` needs no lookahead beyond a non-consuming three-token check, leaves every existing statement's meaning untouched, and keeps the word "tags" for what these are. It also costs nothing to revisit: if the bare spelling is ever wanted, it is one parse-site change plus docs.

What SiteCAD needs is unaffected — it renders every body with Quereus's emitter and only needs parse and render to agree. Its authoring side writes `with column tags (…)`.

**Consequence to document, not to fix:** a view-level tag on a `from`-less body still has to be written where it is written today (trailing, or via `alter view v set tags (…)`), and a result-column tag on such a body is written with the new keyword. Both can appear on one statement: `create view v as select 1 as a with column tags (unit = 'm') with tags (purpose = 'test')`.

# Design

**AST.** `ResultColumnExpr` gains `tags?: Record<string, SqlValue>` — the same shape and the same meaning as `ColumnDef.tags`: informational metadata the engine does not interpret.

**Parse.** At the result-column position, `with inverse (…)` and `with column tags (…)` may both appear, **in either order, each at most once**; a repeat of either is a parse error naming the clause. Drive this with a small loop in `columnList()` so no ordering rule has to be documented:

- A non-consuming `checkWithColumnTags()` — `WITH`, then the contextual `COLUMN`, then the contextual `TAGS` — modelled on the existing `checkWithDefaults()` (~l.2242). Both `column` and `tags` lex as `IDENTIFIER` (neither is in the lexer's `KEYWORDS` map), so the check compares lexemes, and because it consumes nothing there is no cursor rewind to reason about.
- `parseInverseClause()` is unchanged: it already commits only once `INVERSE` follows `WITH` and rewinds the bare `WITH` otherwise, so the loop terminates with a trailing `with tags` / `with defaults` / `with schema` untouched for the outer parser.
- The tag list itself is `parseTags()` verbatim — same key/value grammar, same quoted-key handling, as every other tag surface.
- `*` and `t.*` reject the clause, mirroring `rejectInverseClauseOnStar` ("WITH COLUMN TAGS cannot apply to a '*' result column.") — a star names no single output column.

**Render.** `resultColumnToString` appends the clause after any `with inverse`, reusing `tagsBodyToString`. Canonical order (`with inverse` then `with column tags`) regardless of the authored order; an empty tag set renders nothing, exactly as `tagsClauseToString` already does for every other site.

**Reserved keys.** The repo's documented invariant is that *every* tag-authoring surface validates `quereus.*` keys at a site matching the object (docs/schema-rename-detection.md § Build-time paths), so a typo cannot be silently inert. Add a `'result-column'` member to `TagSite` and validate there; no `ReservedTagSpec` lists the new site, so any `quereus.*` key on a result column is a loud mis-site error and a free-form key passes untouched. Validate eagerly in `select-projections.ts` beside `validateAuthoredInverses` (one call per tagged column; `validateReservedTags` returns immediately for an untagged one) and raise through `raiseReservedTagDiagnostics` with the column's `expr.loc`. For a view body this means the check fires when the body is first planned rather than at `create view` — the same laziness the `view-ddl` site already documents.

Unlike `with inverse`, tags need **no** aggregate-result-column guard: the clause never rides the projection into the lineage walk, so there is nothing to drop silently.

**Rename.** Nothing to build. The rename walkers rewrite the body AST **in place** (`schema/rename-rewriter.ts` and the walkers under `schema/rename/`) and the stored view text is re-rendered from the mutated AST (`runtime/emit/alter-table.ts:2733` / `:2896`, `sql: astToString(view.selectAst)`), so a result column object — tags included — is never rebuilt. One test pins it, because a future rewrite that *did* rebuild would drop the field silently.

**Plan-time rebuilds that must carry the field.** Two sites reconstruct a result column field-by-field and would drop `tags`:

- `planner/mutation/cte-flatten.ts:364` — add `tags: rc.tags` (the sibling clone at `:412` spreads and already carries it, as do `scope-transform.ts:270` and `:343`).
- `schema/lens-compiler.ts:1489/1510` — the `coverage` map carries `expr` and `inverse`; add `tags` and pass it through to the composed column. A deployed lens's composed body is what gets stored and rendered back to the user, so dropping an authored tag there would be a wrong rendering.

**Out of scope** (filed as `backlog/feat-view-column-tags-reach-column-metadata`): carrying these tags onto a view's column metadata so `schema()` / `column_info` / `view_info` report them. Today they live only in the body AST and its rendering, which is all SiteCAD needs.

# Edge cases & interactions

Each case names how it is settled — most by inspection or by an existing test; only three want a new test (see *Tests*).

- **`from`-less view / MV / `maintained` body** — `create view v as select 1 as a with tags (p = 't')` keeps putting the tags on the view. Covered by the existing `view-mv-ddl-persistence.spec.ts` suite, which fails loudly if this moves. Both clauses on one statement (`… with column tags (…) with tags (…)`) is the new test case below.
- **Both clauses on one column, either order, each once; a duplicate errors.** Property test (orders) plus the loop's duplicate check (inspection).
- **`*` / `t.*`** — rejected with a clause-named message, like `with inverse`. By inspection.
- **DML `returning`** — `insert into t values (1) returning a with column tags (…)` parses and is inert. No collision: a DML statement's own `with tags` is parsed *before* `RETURNING` (`parser.ts` ~l.465 insert, ~l.2442 update), never after it. Measured: that spelling is a parse error at HEAD, so this is purely additive.
- **Every other relation site** — subquery, CTE body, lens body, `values`-wrapped select: the clause parses wherever `columnList()` runs and is inert, exactly like `with inverse`. By inspection.
- **Aggregate result column** — no guard needed (see above). By inspection; do not copy the `with inverse` aggregate error.
- **Empty list `with column tags ()`** — `parseTags` yields `{}`, the renderer omits an empty clause, and the round-trip comparator already treats empty `tags` as absent (`emit-roundtrip-comparator.ts:311`/`:355`). Equivalence-preserving; no special case.
- **Tag keys** — case-sensitive, quoted keys round-trip through `quoteIdentifier`; inherited from `parseTags` / `tagsBodyToString` with no new code.
- **`column` as an ordinary identifier** — `column` is contextual, not reserved, so a table/alias/CTE called `column` stays legal; the three-token check can only match this clause at this position (a CTE named `column` needs a following `as`). By inspection.
- **Visitor field ledger** — `test/visitor.spec.ts`'s `ResultColumnExpr` ledger will not compile until the new field is classified. It is literal metadata, never an expression: add the existing `tags` treatment constant (`noExpression: 'literal metadata values'`), the same entry `InsertStmt.tags` uses.
- **A tag edit is a body change.** The rendered body carries the clause, so editing a result-column tag changes a view's body text and a materialized view's `bodyHash` — the declarative differ recreates the view / rebuilds the MV. That is the price of the body being the single source of truth (named table constraints get a separate `set tags` diff channel precisely to avoid it; a result-column tag has no such channel by design). Record it as an accepted-tradeoff `NOTE:` in the new docs section, with the revisit condition: if MV rebuilds on tag-only edits become a real cost, give result-column tags their own diff channel.
- **Diagnostic quality for the rejected spelling.** `select a as b with tags (u = 'm') from t` fails with a generic leftover-token error (today it reports `Expected statement type …, got 'from'`), because the result-column parse must leave a bare `with tags` for a possible DDL owner. Improving it would mean threading a "this body may take trailing tags" flag from five DDL body sites into the select spine and clearing it for nested selects. Not worth it now: leave a `NOTE:` at the parse site stating the tradeoff and the revisit condition (users reporting confusion), and make the right spelling prominent in docs.

# Tests

Three additions; no new suite.

- **Property round-trip (the general net).** Extend `selectWithInverseArb` in `test/emit-roundtrip-property.spec.ts` (~l.429) with an optional tags record — a new small `tagsArb` (1–2 keys over the existing literal arbitraries; `identArb` already excludes `tags` and `column`). This probes alias × inverse × tags across 1–3 result columns structurally, which is what the suite exists for ("the net for stealth field-drops in `resultColumnToString`"). The comparator needs no change: it already compares a field named `tags` order-insensitively and treats an empty record as absent.
- **One precedence case** in `test/emit-roundtrip.spec.ts` beside the existing view-body case (~l.332): round-trip `create view v as select a as b with inverse (a = new.b) with column tags (unit = 'm') from t with defaults (c = 1) with tags (k = 'x')` and assert `stmt.tags` is `{ k: 'x' }` **and** `stmt.select.columns[0].tags` is `{ unit: 'm' }`. This pins the one decision this ticket makes.
- **One rename case** in `test/logic/41.3-alter-rename-propagation.sqllogic`: a view whose body carries a result-column tag, then `alter table … rename column`, then read the view's rendered body back and assert the tag is still on the column:

  ```sql
  create table t_rct (id integer primary key, a integer);
  create view v_rct as select a with column tags (unit = 'm') from t_rct;
  alter table t_rct rename column a to b;
  select sql from schema() where type = 'view' and name = 'v_rct';
  ```

  Assert after the rename, not before: at create time `sql` holds the authored text, while the rename re-renders it from the AST. Pin the expected string from an actual run (quoting comes from `quoteIdentifier`).

Nothing else earns a test: the AST field, the render call and the two carry-through lines are covered by the property test or by a type, and the reserved-key site is one registry entry with no branching of its own.

# Docs

- **docs/sql-select.md** — the authority for this clause. Add the clause to the `select_expr` synopsis (~l.139) and to the `select_expr` bullet (~l.146), then a `### Result-column tags (WITH COLUMN TAGS)` section after § Result-column inverses: the syntax, that tags are informational and the planner ignores them, that the clause parses at every relation site, that both result-column clauses may stand on one column in either order, that `*` rejects it, the `with column tags` / view-level `with tags` split **and why** (one paragraph, the persisted-DDL reason), and the accepted-tradeoff `NOTE:` about tag edits counting as body changes.
- **docs/sql-views.md** — one line under view bodies: a body's result column may carry its own tags, and the view's trailing `with tags` is unchanged.
- **docs/sql-alter-rename.md** — extend the existing view-body sentences (both verbs) to say a result column's tags ride the in-place body rewrite.
- **docs/schema-rename-detection.md § Build-time paths** — add the result-column surface to the enumerated build-time validation paths, with its `result-column` site and the view-body laziness.
- **docs/vu-inverses.md** — only if the inverse section's clause list reads as exhaustive; otherwise leave it.

# TODO

Phase 1 — grammar and AST

- [ ] `ast.ts`: add `tags?: Record<string, SqlValue>` to `ResultColumnExpr`, documented as informational metadata (cross-reference `ColumnDef.tags`).
- [ ] `parser.ts`: add `checkWithColumnTags()` (non-consuming three-token check, modelled on `checkWithDefaults`).
- [ ] `parser.ts`: replace the single `parseInverseClause()` call in `columnList()` with a clause loop taking `with inverse` / `with column tags` in any order, each at most once, erroring on a repeat; leave any other `WITH` to the outer parser.
- [ ] `parser.ts`: extend the `*` / `t.*` rejection to the new clause.
- [ ] `parser.ts`: `NOTE:` at the parse site — why the bare `with tags` spelling is not taken here, and the generic-diagnostic tradeoff with its revisit condition.

Phase 2 — render, validation, carry-through

- [ ] `ast-stringify.ts`: render the clause in `resultColumnToString` (after `with inverse`, via `tagsBodyToString`, empty set omitted); update its doc comment's syntax line.
- [ ] `reserved-tags.ts`: add the `'result-column'` `TagSite` member with a comment on what it covers.
- [ ] `select-projections.ts`: validate each result column's tags at that site beside `validateAuthoredInverses`, raising through `raiseReservedTagDiagnostics` with the column's `expr.loc`.
- [ ] `cte-flatten.ts:364` and `lens-compiler.ts:1489/1510`: carry `tags` through the two field-by-field result-column rebuilds.

Phase 3 — tests and docs

- [ ] `test/visitor.spec.ts`: classify the new field in the `ResultColumnExpr` ledger with the shared `tags` treatment.
- [ ] The three test additions above.
- [ ] The doc edits above.
- [ ] `yarn build`, `yarn lint`, `yarn test` from the repo root (uppercase drive letter, per AGENTS.md).
