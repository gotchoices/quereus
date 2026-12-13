description: A column of a select can now carry metadata tags written beside it, the way a table's column already can, so a view can say in its own SQL what a computed column holds (its unit, for example). Review the grammar choice, the validation seam and the places that rebuild a result column.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/ast.ts   # ResultColumnExpr.tags ~l.605
  - packages/quereus/src/parser/parser.ts   # checkWithColumnTags ~l.2250; parseResultColumnClauses + rejectResultColumnClausesOnStar ~l.3040; columnList call site ~l.950
  - packages/quereus/src/emit/ast-stringify.ts   # resultColumnToString ~l.552
  - packages/quereus/src/schema/reserved-tags.ts   # TagSite 'result-column' ~l.64; siteLabel exhaustiveness ~l.723
  - packages/quereus/src/planner/building/select-projections.ts   # validateResultColumnTags ~l.137, called ~l.191
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # composeColumns ~l.364, cloneResultColumn ~l.412, cloneTags ~l.422
  - packages/quereus/src/schema/lens-compiler.ts   # coverage map ~l.1465/1494/1515
  - packages/quereus/test/emit-roundtrip-property.spec.ts   # columnTagsArb ~l.147, selectWithInverseArb ~l.447
  - packages/quereus/test/emit-roundtrip.spec.ts   # the precedence case ~l.338
  - packages/quereus/test/visitor.spec.ts   # ResultColumnExpr ledger ~l.163
  - packages/quereus/test/logic/41.3-alter-rename-propagation.sqllogic   # section 68 at end of file
  - docs/sql-select.md   # new section: Result-column tags (WITH COLUMN TAGS)
  - docs/sql-views.md, docs/sql-alter-rename.md, docs/schema-rename-detection.md, docs/vu-inverses.md
difficulty: medium
----

# What shipped

A select result column may carry `with column tags (key = literal, …)` — informational metadata on that one output column, same shape and meaning as a table column's `with tags (…)`. It parses wherever a select parses, round-trips through the emitter, survives schema renames, and the engine never reads it.

`ResultColumnExpr` gained `tags?: Record<string, SqlValue>`. The parse site in `columnList()` now runs a small loop (`parseResultColumnClauses`) that accepts `with inverse` and `with column tags` in either order, each at most once, erroring by name on a repeat, and leaves any other `WITH` for the outer parser. The emitter renders them in one canonical order (`with inverse` then `with column tags`) and omits an empty tag set. Reserved `quereus.*` keys validate at a new `result-column` tag site, where no reserved key is legal, so every such key is a loud mis-site error and a free-form key passes untouched.

The spelling is `with column tags`, not the bare `with tags` the plan ticket asked for. The implement ticket had already settled that, and the reason held up when measured: on a `from`-less body the result-column position *is* the view's own trailing-clause position, the column list is parsed first, and a view's tags persist as rendered DDL that is reparsed on reopen — so a bare result-column clause would silently relocate the stored view tags of existing databases on their next open.

## One thing the ticket did not anticipate

`siteLabel()` in `reserved-tags.ts` is a `switch` with no default, and `noImplicitReturns` is off repo-wide, so adding a `TagSite` without a label rendered the literal string `undefined` into the user-facing message ("is not allowed on undefined"). Caught by probing the new site. Fixed with a label plus a `const unlabelled: never = site` narrowing, so the next site added without a label is a compile error instead. The module's "never throws" guarantee is kept — it returns the raw site string rather than throwing. This is a type-level fix for the whole class, not just the instance.

# How to exercise it

```sql
create table fences (id integer primary key, post_spacing real, run_length real);

-- the motivating shape: a view body declaring what each column holds
create view fence_layout as
  select post_spacing with column tags (unit = 'm'),
         run_length * 3.28084 as run_length_ft with column tags (unit = 'ft')
  from fences;

-- read back: the clause is in the stored body text and does nothing to the answer
select sql from schema() where type = 'view' and name = 'fence_layout';
select * from fence_layout;
```

Behaviours worth poking at, each verified by hand against the built tree:

- **Both clauses, either order, on one column.** `select a as b with column tags (unit = 'm') with inverse (a = new.b) from t` re-renders as `… with inverse (a = new.b) with column tags (unit = 'm')` and is stable on reparse. A repeat of either clause is a parse error naming it.
- **The precedence split.** `create view v as select 1 as a with column tags (unit = 'm') with tags (purpose = 'test')` puts `{unit:'m'}` on the column and `{purpose:'test'}` on the view. The existing `create view v as select 1 as a with tags (p = 't')` still puts the tags on the view — the whole `view-mv-ddl-persistence.spec.ts` suite is the regression net for that and is untouched.
- **Rename propagation.** `create view v as select a with column tags (unit = 'm') from t` then `alter table t rename column a to b` re-renders the stored body as `select b with column tags (unit = 'm') from t`. Note that the stored `sql` is the authored `create view …` text until the first rename re-renders it from the AST — assert after the rename, not before.
- **Star rejection.** `select * with column tags (u = 'm') from t` and the `t.*` form both fail with "WITH COLUMN TAGS cannot apply to a '*' result column."
- **Reserved-key mis-site.** `select a with column tags ("quereus.id" = 'x') from t` fails at plan time: `result column 'a': Reserved tag 'quereus.id' is not allowed on a select result column; it is valid only on: …`. A free-form key on the same shape runs and returns rows.
- **Empty list.** `select a with column tags () from t` parses, renders as `select a from t`, and the round-trip comparator already treats an empty tag record as absent.
- **`column` is still an ordinary identifier.** `create table column_t …`, `select column from t`, `select a column from t` (implicit alias) and `with column_cte as (…) …` all parse as before — the three-token check can only match at the clause position.

# Known gaps — please weigh these rather than assume they were missed

- **A `returning` list's tags are never validated.** `insert into t values (1) returning a with column tags ("quereus.id" = 'x')` parses and is silently inert, because `analyzeSelectColumns` (the only caller of the new validation) is reached from `buildSelectStmt` alone. This matches the existing treatment of `with inverse` on `returning`, which is equally unvalidated, so extending one without the other would be its own inconsistency. Stated plainly in `docs/schema-rename-detection.md`. If the reserved-namespace invariant should reach `returning`, that is a ticket covering both clauses, not a patch here.
- **The wrong spelling gives a poor diagnostic.** `select a as b with tags (u = 'm') from t` reports `Expected ')' after CTE column list. …` — the bare `WITH` must be left for a possible DDL owner, so the select spine cannot claim it. Parked as a `NOTE:` at `parseResultColumnClauses` with the revisit condition (users reporting confusion) and the cost of fixing it (threading a "this body may take trailing tags" flag from five DDL body sites through the select spine). The implement ticket's guess at the current message text was wrong; the `NOTE:` records what it actually says.
- **Tags do not reach column metadata.** `schema()` / `column_info` / `view_info` do not report them; they live only in the body AST and its rendering. Out of scope by design — `backlog/feat-view-column-tags-reach-column-metadata` owns it.
- **A tag edit is a body change,** so it changes a view's rendered body and a materialized view's `bodyHash`, and the declarative differ recreates/rebuilds. Recorded as an accepted-tradeoff `NOTE:` in `docs/sql-select.md`'s new section with its revisit condition. Not a defect to re-file.
- **`cloneTags` may read as more than the ticket asked for.** The ticket said `tags: rc.tags`; the code shallow-copies instead, because `cloneResultColumn`'s own doc comment states the invariant that a cloned column shares nothing mutable with the source AST. Nothing rewrites a tag in place today, so this is cheap insurance, not a fix. Cut it if you disagree — but then weaken that comment.

# Tests added, and what each pins

- `test/emit-roundtrip-property.spec.ts` — `columnTagsArb` (1–2 keys over the `SqlValue` shapes `parseTagValue` accepts) feeds the existing `selectWithInverseArb`, so alias × inverse × tags is probed structurally across 1–3 result columns at 200 runs. This is the general net against a stealth field-drop in `resultColumnToString`. The comparator needed no change (it already compares a field named `tags` order-insensitively and treats an empty record as absent).
- `test/emit-roundtrip.spec.ts` — one named case asserting that on `create view v as select a as b with inverse (…) with column tags (unit = 'm') from t with defaults (c = 1) with tags (k = 'x')` the view keeps `{k:'x'}` and the column keeps `{unit:'m'}`. Pins the one grammar decision this ticket makes.
- `test/logic/41.3-alter-rename-propagation.sqllogic` section 68 — a view whose body carries a result-column tag keeps it after `alter table … rename column`, read back from `schema().sql`. The walkers mutate the column object in place today; this fails if a future rewrite rebuilds it field-by-field.
- `test/visitor.spec.ts` — the `ResultColumnExpr` field ledger classifies `tags` with the shared `tags` treatment (`noExpression: 'literal metadata values'`), the same entry `InsertStmt.tags` uses. Not a behaviour test: the ledger does not compile until a new field is classified, which is the point.

No test was added for the AST field, the render call, the `result-column` registry entry, or the two carry-through lines — each is covered by the property test or by a type, with no branching of its own.

# Validation run

From `C:\Projects\quereus` (uppercase drive letter, per AGENTS.md):

- `yarn build` — clean.
- `yarn lint` — clean (eslint plus the test-file `tsc` pass in `packages/quereus`).
- `yarn test` — exit 0 across every workspace (13m36s).
- `yarn workspace @quereus/quereus run test:all` — 11410 passing, 23 pending, 0 failing.
- `test/logic.spec.ts` alone — 407 sqllogic files passing, including the new section 68.

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

`yarn test:store` was not run (store-specific leg; per AGENTS.md not the agent default). Nothing here touches the store path — the change is parse/render/plan-build plus two AST rebuilds — but a reviewer wanting belt-and-braces on the `41.3` rename suite under LevelDB can run it.

# Review focus, in the order I would look

- **The grammar decision.** Is `with column tags` the right call, and is the reasoning in `docs/sql-select.md` honest about what it buys and costs? The declined alternatives live in the implement ticket's history, not in the code; if you would re-argue one, the persisted-DDL point is the one to attack.
- **The clause loop.** `parseResultColumnClauses` is a `for(;;)` with two `continue`s. Check that a trailing `with schema` / `with defaults` / `with tags` / `with context` still escapes it in every position (the loop relies on `parseInverseClause` rewinding a bare `WITH` and `checkWithColumnTags` consuming nothing), and that the duplicate guards cannot be reached with a half-consumed clause.
- **`checkIdentifierLexemeAt`.** A new two-line helper. It requires `TokenType.IDENTIFIER`, so if `column` or `tags` were ever added to the lexer's `KEYWORDS` map the clause would stop parsing — loudly, not silently-wrong. Is that the failure mode you want, or should it match the reserved token type too?
- **The validation seam.** Validating in `analyzeSelectColumns` means a view body is checked at first plan, not at `create view`. That mirrors the documented `view-ddl` laziness, but it is a real difference from `create table … with tags`, which is eager.
- **The `never` narrowing in `siteLabel`.** It returns `String(unlabelled)` rather than throwing, to keep `reserved-tags.ts` free of a throw. Confirm that reads as deliberate and not as a swallowed error.
