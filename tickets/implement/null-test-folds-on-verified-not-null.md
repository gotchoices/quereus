description: When a column is known never to be empty, a test like "this column is empty" inside a join condition or expression is always false, but the optimizer does not simplify it. As a result, a join written to match empty keys as well runs as a slow nested loop even on columns that can never be empty. Simplify those tests so such joins run as ordinary key joins.
architecture: docs/optimizer-const.md
files:
  - packages/quereus/src/planner/analysis/const-pass.ts (constant folding, Pass 0 — `docs/optimizer.md` § Pass 0: Constant Folding); the type-based fold may fit better as a separate scalar simplification run in or right after that pass, since a column reference is not constant
  - packages/quereus/src/planner/nodes/scalar.ts (`UnaryOpNode`, `BinaryOpNode`)
  - packages/quereus/src/planner/analysis/null-rejection.ts (sibling: which predicates prove a column non-NULL)
  - packages/quereus/src/planner/mutation/capture-correlation.ts (`captureKeyEquality` — the NULL-safe form this ticket makes cheap; its `NOTE:` about `default_column_nullability = nullable`)
  - docs/optimizer-const.md, docs/optimizer.md (Pass 0), docs/types-inference.md § Declared and verified nullability
----
Split out of the plan `constraint-trust-retire-module-wide-flags` (point 4). The key-correlation ticket `constraint-trust-key-correlation-reads-column-state` needs it: a decomposition lens's read body is compiled once, at deploy, and cannot know whether a stitch-key column's NOT NULL will be verified when a later query runs. With this fold the body can always carry the NULL-safe form and the planner reduces it to a plain `=` whenever the column is verified at plan time.

## Measured today

On memory tables `a (k integer primary key, v text null)` and `b (k integer primary key, w text null)` (keys declared and verified NOT NULL), 200 rows each, `select op, detail from query_plan(…)`:

- `select a.v, b.w from a left join b on b.k = a.k` → `MERGEJOIN LEFT MERGE JOIN on [..=..]` over two primary-key index scans.
- `select a.v, b.w from a left join b on b.k = a.k or (b.k is null and a.k is null)` → `JOIN LEFT JOIN ON condition` with a `CACHE` over the inner scan: a nested loop with the whole disjunction evaluated per pair. The same holds for an inner join.
- `… on b.k = a.k or false` and `… on b.k = a.k or (1 = 0 and a.k is null)` also stay a nested loop: the boolean identities are not simplified in a join condition.
- `select a.v from a where a.k is null` → `EMPTY RESULT`: the filter-contradiction path already uses the column's non-nullable type.

## What to build

A scalar simplification, applied to every scalar the constant-folding pass visits (filters, projections, join conditions), before the rules that extract equi-join pairs. Constant folding as built evaluates functional sub-trees with the runtime; `x is null` over a column is not constant, so this is a type-driven rewrite beside it, not a new kind of constant:

- `x is null` → false, and `x is not null` → true, when `x`'s type has `nullable: false`. That type is the planner's verified reading: a table column is non-nullable only when `columnNeverNullOnRead` holds, the padded side of an outer join is nullable, and a filter narrows only what it proves. `isnull(x)`-style function spellings are out of scope unless they already lower to the same node.
- Boolean identities with a literal operand, sound in three-valued logic: `p or false` → `p`, `false or p` → `p`, `p and false` → false, `false and p` → false, `p and true` → `p`, `true and p` → `p`, `p or true` → true, `true or p` → true. (`false and NULL` is false and `false or NULL` is NULL, so these hold for every `p`.) If the folding pass already has some of these, extend it rather than adding a second pass.

Acceptance, by measurement: the NULL-safe left join and inner join above produce the same plan as the plain `=` (`MERGEJOIN` on the key pair) when both keys are verified NOT NULL; with one key declared nullable they still produce the plain-`=` plan (the non-nullable side's `is null` folds, killing the disjunct); with both keys nullable the NULL-safe condition is kept unchanged. Record the before/after plans in the review handoff.

## Edge cases & interactions

- A column whose NOT NULL is declared but unverified (`notNullUnverified`, a maintained table's `unverifiedNotNull`) is typed nullable, so nothing folds: the NULL-safe form stays. Verified by the test below.
- Plans are dropped when a table's verification state changes (`table_modified`), so a folded plan never outlives the fact it used. Inspection: no new cache.
- The outer join's padded side: in `a left join b on … where b.k is null` (the anti-join idiom), `b.k` is typed nullable above the join, so the WHERE test does not fold. Inside the ON condition the operand is the scanned column, typed by `columnNeverNullOnRead`. Verify by inspection plus one sqllogic line asserting the anti-join idiom still returns the unmatched rows.
- `is null` over an expression (`(x + 1) is null`) folds only if the expression's type is non-nullable; arithmetic over non-nullable operands may already type non-nullable — that is the same type rule, not a new one.
- `CHECK` and `DEFAULT` expressions, generated columns, and constraint enforcement plans are built from row images whose types come from the declaration (`columnSchemaToScalarType`), not from `columnNeverNullOnRead`. The fold must not fire on a write-side row image of a declared-but-unverified column: confirm those images are typed nullable for such columns (they are built for enforcement, where the declaration holds for the NEW row) or that folding there is sound because the NEW row is enforced NOT NULL. Inspect `planner/building/constraint-builder.ts` and the NOT NULL enforcement path before enabling the fold on those nodes.
- `explain` / `query_plan` output changes for queries that contained such tests. Plan-shape snapshot tests (`test/plan/`) may move; update them only where the new plan is the simplified one.

## Test

One sqllogic file (or an addition to an existing constant-folding one) asserting, through `query_plan`, that `left join … on b.k = a.k or (b.k is null and a.k is null)` over verified NOT NULL keys plans a merge (or hash) join on the key pair, and that the same over keys declared nullable keeps the disjunction; plus the anti-join idiom returning the right rows. Results, not only plans: include one row keyed NULL in the nullable-key case and assert it matches.

## TODO

- Add the `is null` / `is not null` fold on non-nullable operands and the boolean identities to the existing scalar folding pass; make sure it runs on join conditions before equi-pair extraction.
- Check the write-side row images (edge case above) and exclude them if needed.
- Measure and record the plans listed under acceptance.
- Add the test; update the `NOTE:` on `captureKeyEquality` if the fold changes its cost claim; document the fold where constant folding is documented.
- Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
