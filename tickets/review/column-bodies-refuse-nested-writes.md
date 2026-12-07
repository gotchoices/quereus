description: A column default, check constraint or generated column whose expression contains an insert, update or delete is now refused when the table is declared or altered, whatever the nondeterministic_schema option says, the way views and assertions already refuse it. Review the implementation.
architecture: docs/determinism.md#nested-writes-in-column-bodies
files: packages/quereus/src/planner/building/reject-stored-body-writes.ts, packages/quereus/src/schema/declaration-calls.ts, packages/quereus/src/schema/manager.ts, packages/quereus/src/planner/building/alter-table.ts, packages/quereus/src/planner/building/insert.ts, packages/quereus/src/planner/building/constraint-builder.ts, packages/quereus/src/planner/building/generated-column-scope.ts, packages/quereus/src/planner/building/view-mutation-builder.ts, packages/quereus/test/logic/01.9-query-expr-dml-gates.sqllogic, packages/quereus/test/logic/01.9-query-expr-dml.sqllogic, packages/quereus/test/logic/44-determinism-validation.sqllogic, packages/quereus/test/schema/declaration-determinism-import.spec.ts, docs/determinism.md, docs/sql-views.md, docs/runtime.md
----

Reported from SiteCAD (their ticket `drop-sitecads-stored-write-refusal-once-quereus-refuses-dml-in-column-bodies` waits on this). Decided by Nate on 2026-12-03: Quereus refuses DML in these bodies whatever `nondeterministic_schema` says.

# What was built

A *column body* is a `default`, a `check` (column- or table-level) or a `generated always as` expression. One holding an `insert` / `update` / `delete` at any depth is now refused. The refusal has two arms in `planner/building/reject-stored-body-writes.ts`, sharing one message: `<subject> contains a(n) <VERB> on '<target>' — <reason>, which would re-drive the write. Move the mutation …`. Subjects match the schema manager's existing wording (`DEFAULT for column 'x' in table 't'`, `CHECK constraint 'c' on table 't'`, `GENERATED ALWAYS AS for column 'x' in table 't'`). The view/assertion message is unchanged; its pieces were factored so both share `describeWrite`.

- **Declaration arm** — `rejectDeclaredColumnBodyWrites(expr, site)`, an AST walk via the new `findNestedWrite` in `schema/declaration-calls.ts` (uses `traverseAst`). Attaches the DML node's line/column. Called from:
  - `SchemaManager.validateOneDefault` (first thing) — covers `create table` defaults, `add column` default, `alter column … set default`;
  - `validateCheckConstraintDeterminism` / `validateGeneratedColumnDeterminism` (first in each loop, before the option gate);
  - `alter-table.ts` `addConstraint` (check), before the `AddConstraintNode` is built;
  - `alter-table.ts` `addColumn` — new helper `rejectAddColumnBodyWrites` for inline checks and the generated body.
- **Write arm** — `rejectColumnBodyWrites(plan, site)`, a `findPlanWrite` walk on the built scalar, unconditional, placed before each site's determinism gate: `insert.ts` default projection, `constraint-builder.ts` CHECK build, `generated-column-scope.ts` `buildGeneratedColumnExpr`, `view-mutation-builder.ts` envelope row checks and shared-key default, and **also `constraint-builder.ts` `buildNotNullDefaults`** (not in the original list: it builds a NOT NULL column's default for the substitution path, so a reloaded catalog could otherwise reach the write through it).

## Deviations from the plan — please weigh

- **`add column` ordering.** The plan said to run the AST check before `buildAddColumnBackfill`. Doing so broke `41-generated-column-errors.sqllogic` § 6, which pins that a generated body naming its own column inside a nested DML is reported as `Cyclic dependency in generated columns`. `create table` reports that cycle first too (its schema build runs before the validators — verified by a scratch run), so I moved the `add column` AST check to **after** the backfill / check compiles and just before the `AlterTableNode` is returned. Compiling evaluates nothing; the backfill and check scan run only at execution, so the body still never runs. Side effect: for the generated arm the write-arm check inside `buildGeneratedColumnExpr` fires first (same message; names the base table rather than the written target, which only differs for a write through a view).
- **Unnamed `add constraint … check`**: its name is minted at runtime, so `ColumnBodySite.check.constraint` is `string | undefined`, and the subject reads `CHECK constraint on table 'p'`. Same for an unnamed inline check on `add column`.
- **Two existing tests changed expectation** (both pinned the old behaviour this ticket replaces):
  - `01.9-query-expr-dml.sqllogic` § 10 — a CHECK with DML used to be accepted at create and refused as non-deterministic at first insert; now refused at `create table` with the nested-write message, and `src_d` stays empty.
  - `44-determinism-validation.sqllogic` Test 8 — a generated body with `random()` in a nested insert's `returning` list now gets the nested-write message (nested-write runs first). The determinism walk's reach into DML `returning` lists is no longer observable from column bodies; `traverseAst`'s reach is still pinned by `test/visitor.spec.ts`.

# Tests added

- `test/logic/01.9-query-expr-dml-gates.sqllogic`, new last section (table `e` rows 11–13, each body deletes 12; the section ends by asserting `e` and `p` unchanged):
  - option off, `create table` default → nested-write message, not the determinism one (pins check order);
  - option off, `add constraint … check` on a populated table → refused at plan-build, existing-row scan never runs;
  - option off, `add column … default 0 check (…)` on a populated table → refused (unnamed-check wording);
  - option on, `create table` default / check / generated → three cases;
  - option on, `add column … generated always as (…)` and `alter column … set default (…)`;
  - option on, `declare schema` + `apply schema` with a check holding a delete (needs a `-- run` separator: the runner prepares only the block's last statement, so `declare … }` + `apply` in one block silently skipped the apply).
- `test/schema/declaration-determinism-import.spec.ts` — one spec: re-import a table whose DEFAULT holds a delete through `importCatalog` (table first created with a plain default so the memory module can connect, the file's existing pattern), then `insert into t (id)` is refused with the DEFAULT message and `e` keeps its row. Covers the write arm. (The plan suggested `view-mv-ddl-persistence.spec.ts`; memory tables can't be imported there without pre-existing storage.)

# Validation run

- `yarn lint` (quereus) — clean.
- `yarn build` (repo) — clean.
- `yarn test` (quereus) — 11262 passing, 23 pending, 0 failing.
- `yarn test --store --grep "01.9-query-expr-dml|41-generated-column-errors|44-determinism-validation"` — 4 passing. Full `yarn test:store` not run.

# Known gaps / for the reviewer

- **Logical-schema (lens) table checks** declared via `declare logical schema` were not verified at declaration. A scratch probe failed earlier for an unrelated reason (`logical table has no basis backing`). Their write-time build goes through `constraint-builder.ts` / the envelope checks, so the write arm should catch them; the declaration arm may not.
- **`buildNotNullDefaults` guard breadth** (by inspection): if that builder runs for every insert/update on a table with a NOT NULL defaulted column, then a *reloaded* table whose NOT NULL default holds DML refuses every write, not just one that omits the column. That table can no longer be authored, so this only affects pre-existing catalogs; refusing loudly seemed better than a write path that runs the DML.
- **Envelope row-check guard** is probably unreachable: envelope checks holding a subquery are routed to the deferred path (`astContainsSubquery`), which builds through `constraint-builder.ts`. Kept because it is one line and matches the determinism gate beside it.
- The message is not tested on `update`/`insert` verbs or on a write through a view (AST arm reports the view name, plan arm the base table) — by inspection, same code as the view refusal.
