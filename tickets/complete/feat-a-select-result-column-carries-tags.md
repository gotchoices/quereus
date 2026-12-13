description: A column of a select can now carry metadata tags written beside it, the way a table's column already can, so a view can say in its own SQL what a computed column holds (its unit, for example).
architecture: docs/sql-select.md
files:
  - packages/quereus/src/parser/ast.ts   # ResultColumnExpr.tags
  - packages/quereus/src/parser/parser.ts   # parseResultColumnClauses, rejectResultColumnClausesOnStar, checkWithColumnTags, peekKeywordAt
  - packages/quereus/src/emit/ast-stringify.ts   # resultColumnToString
  - packages/quereus/src/schema/reserved-tags.ts   # TagSite 'result-column'; siteLabel exhaustiveness
  - packages/quereus/src/planner/building/select-projections.ts   # validateResultColumnTags
  - packages/quereus/src/planner/mutation/cte-flatten.ts   # cloneTags
  - packages/quereus/src/schema/lens-compiler.ts   # coverage map carries tags
  - packages/quereus/test/emit-roundtrip-property.spec.ts, emit-roundtrip.spec.ts, visitor.spec.ts
  - packages/quereus/test/logic/41.3-alter-rename-propagation.sqllogic   # section 68
  - packages/quereus/test/logic/53-reserved-tags.sqllogic   # section 8 (added in review)
  - docs/sql-select.md, docs/sql-views.md, docs/sql-alter-rename.md, docs/schema-rename-detection.md, docs/vu-inverses.md
----

# What shipped

A select result column may carry `with column tags (key = literal, …)` — informational metadata on that one output column, same shape and meaning as a table column's `with tags (…)`. It parses wherever a select parses, round-trips through the emitter, survives schema renames under both `rename to` and `rename column`, and the engine never reads it.

`ResultColumnExpr` gained `tags?: Record<string, SqlValue>`. The parse site in `columnList()` runs `parseResultColumnClauses`, which accepts `with inverse` and `with column tags` in either order, each at most once, erroring by name on a repeat, and leaves any other `WITH` for the outer parser. The emitter renders them in one canonical order (`with inverse` then `with column tags`) and omits an empty tag set. Reserved `quereus.*` keys validate at a new `result-column` tag site where no reserved key is legal, so every such key is a loud mis-site error and a free-form key passes untouched.

The spelling is `with column tags`, not the bare `with tags`: on a `from`-less body the result-column position *is* the view's own trailing-clause position, the column list is parsed first, and a view's tags persist as rendered DDL that is reparsed on reopen — so a bare result-column clause would silently relocate the stored view tags of existing databases on their next open. Settled in `ticket(implement): feat-a-select-result-column-carries-tags`; this review re-attacked the persisted-DDL argument and it holds.

Implementation also closed a type-level hole it found along the way: `siteLabel()` in `reserved-tags.ts` is a `switch` with no default and `noImplicitReturns` is off repo-wide, so adding a `TagSite` without a label rendered the literal string `undefined` into the user-facing message. Fixed with a label plus a `const unlabelled: never = site` narrowing, so the next site added without one is a compile error.

# Review findings

Read the implement-stage diff before the handoff summary, then probed the built tree by hand: 29 parse cases and roughly 30 runtime statements. Nothing in the handoff turned out to be overstated except one documented behaviour, below.

## Checked — no finding

- **Grammar.** Both clause orders on one column; a duplicate of either, erroring by name at the right token position; `*` and `t.*` rejection for both clauses; the empty list `with column tags ()` rendering as absent; the trailing-clause escapes (`with tags` / `with defaults` / `with schema` after the body, each still reaching its own owner, in a bare select and in `create view`); `column` and `tags` as ordinary identifiers in a column definition, a select item, an implicit alias (`select a column from t`) and a CTE name; a quoted `"column"` (rejected — `lexeme` keeps the quotes, so the clause cannot be spelled that way, matching `checkWithDefaults`); CTE bodies, `from`-subqueries, compound legs and grouped queries; the two truncated forms `with column` and `with column tags` with no paren, both loud.
- **Duplicate guards cannot be reached half-consumed.** The tags guard runs off a non-consuming lookahead; the inverse guard runs after `parseInverseClause` has fully consumed or fully rewound. The loop's two `continue`s cannot spin: each either consumes a whole clause or falls through to `return`.
- **Carry-through sites.** Every place that rebuilds a `ResultColumnExpr`: `cte-flatten`'s `composeColumns` and `cloneResultColumn`, `scope-transform`'s two clone arms (both spread `...rc`, so `tags` rides without an explicit line), and `lens-compiler`'s coverage map. `TagSite` has no exhaustive consumer other than `siteLabel`, so the `never` narrowing closes that class rather than one instance. `TokenType.COLUMN` is genuinely unused, and neither `column` nor `tags` is in the lexer's `KEYWORDS` map.
- **Runtime behaviour.** Reserved-key mis-site and free-form pass on a bare select; the unaliased-expression case naming `a + 1` in the message; a view body at create and at first read; `declare schema` + `apply schema` with a following `diff schema` returning empty (no perpetual drift); a materialized view's body persisting and re-rendering across `rename column`; an updatable view carrying both clauses on one column, writing through correctly; `column_info` not reporting tags, as documented.
- **The validation seam's placement.** `analyzeSelectColumns` rather than statement build is right: it is the one entry every select column list passes, and the check is position-independent there.
- **The accepted-tradeoff `NOTE:` on body edits.** Verified rather than assumed: redeclaring a view with one tag value changed yields `DROP VIEW IF EXISTS` + `create view` from `diff schema`. The NOTE is accurate and keeps its revisit condition; not re-filed.
- **The `NOTE:` tripwire on the wrong-spelling diagnostic.** `select a as b with tags (u = 'm') from t` reports `Expected ')' after CTE column list. …`, exactly as the NOTE records. The revisit condition (users reporting confusion) and the stated cost of fixing it both stand.
- **`siteLabel`'s `String(unlabelled)`.** Reads as deliberate — the module's no-throw guarantee is intentional and the branch is unreachable by construction. No change.
- **Tests under review.** Kept all four additions. The property-test generator extends an existing arbitrary and is the general net against a field drop in `resultColumnToString`; the named round-trip case pins the one grammar decision this ticket makes; sqllogic section 68 pins rename propagation against a future field-by-field column rebuild; the visitor ledger entry does not compile until a new AST field is classified. None restates the implementation or verifies a mock, so none was cut.

## Found and fixed in this pass

- **The documented laziness was false.** Three sites claimed the reserved-key check fires "when the body is first planned, not at `create view` — the same laziness the `view-ddl` site has". It is eager at `create view`: `buildCreateViewStmt` plans the body for the arity check and the DML rejection, so the projection builder — and this check with it — runs there. Measured both ways: `create view bad as select nosuchcol from t` already fails at create, and `create view v as select a with column tags ("quereus.id" = 'x') from t` fails at create with the view not registered. Corrected `docs/sql-select.md`, `docs/schema-rename-detection.md` and the `validateResultColumnTags` doc comment, and recorded the one genuine create-time gap — a schema unwind, which deliberately recreates a pre-apply view without planning its body, on a body that was validated when first created.
- **The new lookahead matched only `TokenType.IDENTIFIER`**, which the handoff flagged as an open question: should it match a reserved token type too? Yes — the parser already had that idiom in `peekKeyword`, which tries the word's own TokenType *and* the IDENTIFIER-lexeme fallback. Replaced `checkIdentifierLexemeAt` with `peekKeywordAt(offset, keyword)`, made `peekKeyword` delegate to it, and rewrote both `checkWithColumnTags` and `checkWithDefaults` on top. No behaviour change today (`TokenType.TAGS` and `TokenType.DEFAULTS` do not exist and `TokenType.COLUMN` is never produced), and it removes the failure mode where promoting `column` or `tags` into `KEYWORDS` would silently stop recognizing the clause. Deletes the third copy of the same lexeme comparison; parser.ts went from 5,024 to 5,009 lines.

## Found and filed

- **`returning` is the one leak in the "every tag-authoring surface validates the reserved namespace" invariant** that `docs/schema-rename-detection.md` states. Verified: `insert into t values (1) returning a with column tags ("quereus.id" = 'x')` is accepted and inert, and so is `with inverse` there, while both are checked in a `select` list. The handoff called this out and declined to patch it — correctly, because the root cause is structural, not a missing call: `insert.ts`, `update.ts` and `delete.ts` each build a `returning` column list with their own loop, and the alias-inference block is byte-identical across all three, so there is no seam for the check to hang off. Climbed to rung 3 and filed `backlog/debt-one-seam-builds-a-returning-column-list` for the extraction with both checks at the new seam, rather than a third copy of the check. Recorded the exception in `docs/schema-rename-detection.md` and user-facing in `docs/sql-select.md`.
- **parser.ts at 5,009 lines** (`wc -l`; largest non-test source file in the repo, ahead of `schema-differ.ts` at 4,686) was never listed on `backlog/debt-oversized-source-files`. Appended as an arm with the measurement and the natural seams. This diff reduced the file rather than grew it, so it is evidence on the existing theme, not a new ticket.

## Test added

- `test/logic/53-reserved-tags.sqllogic` section 8 — the `result-column` site end to end: a free-form key carried untouched with the rows unchanged, a reserved key rejected naming both the output column and the site label, an unknown reserved key rejected, and a view body's mis-site refused by `create view` itself with the view not registered. This pins a named piece of the specification on real branching, and pins the site *label* specifically: a `TagSite` with no `siteLabel` entry renders the literal word "undefined" into that message, which is the bug implementation caught by probing. Confirmed the section executes by flipping one expectation and watching it fail, then restoring it.

## Checked and deliberately left alone

- **`cloneTags` in `cte-flatten`** shallow-copies where the plan said `tags: rc.tags`. Kept: `cloneResultColumn`'s own doc comment states that a clone shares nothing mutable with the source AST, and weakening that comment to save one spread is the worse trade.
- **`scope-transform`'s two clone arms share the tag record by reference** (via `...rc`) while `cte-flatten` copies it — an asymmetry, not a defect: tag values are `SqlValue` primitives and nothing rewrites a tag in place. Harmonizing would be churn.
- **`composeColumns`'s star arm drops tags when flattening a `select *` through a CTE** (`innerColumns.map(...)` builds from name + expr only). Pre-existing and identical for `inverse`, and unobservable: a flattened body is planner-internal and is never re-rendered as stored DDL. Not recorded as a tripwire either, since it is the same shape the `inverse` clause has lived with.

## Empty categories

No conditional concern surfaced that needed a new tripwire — the two belonging to this change were already parked by implementation (the wrong-spelling diagnostic at `parseResultColumnClauses`, the body-edit rebuild cost in `docs/sql-select.md`) and both were verified rather than taken on trust. No accepted-tradeoff `NOTE:` at any site touched had a revisit condition that has tripped, so nothing was re-filed. No performance finding: the change is parse-time lookahead plus one pass over an already-iterated column list.

# Validation

From `C:\Projects\quereus`:

- `yarn build` — clean.
- `yarn lint` — clean (eslint plus the test-file `tsc` pass in `packages/quereus`).
- `yarn test` — exit 0 across every workspace, 13m 4s.
- `packages/quereus` leg alone — 11410 passing, 23 pending, 0 failing.
- `53-reserved-tags.sqllogic` alone via mocha `--grep` — passing, and shown to fail on an injected wrong expectation.

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written. `yarn test:store` was not run (not the agent default per AGENTS.md, and `tickets/.pre-existing-known.md` records the store-mode hook history); nothing here touches the store path — the change is parse/render/plan-build plus two AST rebuilds.

# Known gaps, carried forward

- **A `returning` list's clauses are never validated** — tracked by `backlog/debt-one-seam-builds-a-returning-column-list` and documented in both places.
- **Tags do not reach column metadata.** `schema()` / `column_info` / `view_info` do not report them; they live only in the body AST and its rendering. Out of scope by design — `backlog/feat-view-column-tags-reach-column-metadata` owns it.
- **A tag edit is a body change,** so it changes a view's rendered body and a materialized view's `bodyHash`, and the declarative differ recreates/rebuilds. Verified, and recorded as an accepted-tradeoff `NOTE:` in `docs/sql-select.md` with its revisit condition. Not a defect to re-file.
