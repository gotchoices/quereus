description: A column default, check constraint or generated column whose expression contains an insert, update or delete is accepted today and runs that write every time a row is inserted or checked. Refuse it when the table is declared or altered, whatever the nondeterministic_schema option says, the way views and assertions already refuse it.
architecture: docs/determinism.md#the-nondeterministic_schema-option
files: packages/quereus/src/planner/building/reject-stored-body-writes.ts, packages/quereus/src/schema/declaration-calls.ts, packages/quereus/src/schema/manager.ts, packages/quereus/src/planner/building/alter-table.ts, packages/quereus/src/planner/building/insert.ts, packages/quereus/src/planner/building/constraint-builder.ts, packages/quereus/src/planner/building/generated-column-scope.ts, packages/quereus/src/planner/building/view-mutation-builder.ts, packages/quereus/test/logic/01.9-query-expr-dml-gates.sqllogic, packages/quereus/test/view-mv-ddl-persistence.spec.ts, docs/determinism.md
----

Reported from SiteCAD (their ticket `drop-sitecads-stored-write-refusal-once-quereus-refuses-dml-in-column-bodies` waits on this). Decided by Nate on 2026-12-03: Quereus refuses DML in these bodies whatever `nondeterministic_schema` says. SiteCAD turns the option on for every database and keeps its own duplicate refusal until a release carries this.

# Column defaults, checks and generated columns refuse nested writes

## The rule

A *column body* is a `default`, a `check` constraint (column-level or table-level), or a `generated always as` expression. A column body may not contain an `insert`, `update` or `delete` at any depth: as a scalar subquery, a `from` source inside a subquery (`(select count(*) from (delete from e where id = 12 returning id) x)`), an `in` / `exists` operand, a data-modifying CTE, or a write through a view. It is refused when declared, by every authoring statement:

- `create table` (defaults, checks, generated columns);
- `alter table … add column` (its default, generated expression and inline checks);
- `alter table … add constraint … check`;
- `alter table … alter column … set default`;
- `apply schema` (it executes the statements above, so it is covered by them — no separate code).

`nondeterministic_schema` relaxes whether these expressions must be deterministic; it does not relax this rule. A call to a function registered with side effects is not a nested write and stays governed by the determinism rule alone, as it is for views.

The nested-write check runs **before** the determinism check, so with the option off the refusal names the write rather than reporting a generic non-deterministic expression.

## Measured on the current build (2026-12-07, `dist` of HEAD 54b0151d7)

Table `e` holds rows 11, 12, 13; each body deletes row 12.

| Body | Option off | Option on |
|---|---|---|
| `create table` default | refused at create (non-deterministic) | accepted; first insert deletes 12 |
| `create table` check | refused at first insert (non-deterministic) | accepted; first insert deletes 12 |
| `create table` generated | refused at first insert (non-deterministic) | accepted; first insert deletes 12 |
| `add constraint … check` on a table with rows | **accepted; deletes 12 during the existing-row scan** | same |
| `add column … default 0 check (…)` on a table with rows | **accepted; deletes 12 during the post-backfill check scan** | same |

The last two rows are worse than the original report: the existing-row check scan evaluates the body, so the write runs at `alter` time even in strict mode (determinism is not checked on that path — see the comment in `runtime/emit/add-constraint.ts` `runAddCheckEngineSide`). The declaration-time refusal must therefore run at plan-build, before any scan.

## Design

Two layers, sharing one error message.

### 1. Declaration time: an AST walk

CHECK and GENERATED bodies cannot be planned at `create table` — they name the table's own columns, whose scope does not exist yet (that is why `findNonDeterministicCall` and `findUnbuildableCall` already walk the AST). A DEFAULT that embeds a subquery may forward-reference the table being created, so its DDL-time build is allowed to fail and defer (`validateOneDefault`). So the declaration-time check walks the syntax tree, not the plan.

Add `findNestedWrite(expr: AST.AstNode): AST.InsertStmt | AST.UpdateStmt | AST.DeleteStmt | undefined` to `schema/declaration-calls.ts` (beside `isQueryBoundary`, which already names these three node types), using `traverseAst`. `traverseAst` descends every expression-bearing field of every node kind, guarded by an exhaustive switch and the per-field ledger in `test/visitor.spec.ts` (see the comment above `traverseAst` in `parser/visitor.ts`), so a nesting position added later is covered without touching this walk. Every syntactic way to write DML — including a write through a view or a data-modifying CTE — produces one of those three node types.

Call it from:

- `SchemaManager.validateOneDefault` (covers `create table` defaults, `add column` default via `validateAddColumnDefault`, and `set default` via `validateAlterColumnDefault`) — before the bind-parameter pre-walk is fine, but it must run before the build/defer branch and before `if (allowNonDeterministic) return`.
- `SchemaManager.validateCheckConstraintDeterminism` and `validateGeneratedColumnDeterminism` — before the `if (allowNonDeterministic) continue`.
- `planner/building/alter-table.ts`, `addConstraint` case, when `constraint.type === 'check'` — before the `AddConstraintNode` is built, so the existing-row scan never runs.
- `planner/building/alter-table.ts`, `addColumn` case — every inline `check` and the `generated` expression of the new column, before `buildAddColumnBackfill` (the default is already covered through `validateAddColumnDefault`). Put this beside the existing `validateAddColumnDefault` call.

The schema manager's three validators keep running on the authoring statement only, never on catalog reload — unchanged. Layer 2 covers reload.

### 2. Write time: the existing plan walk

A catalog saved before this change (or imported via `importCatalog`, which skips the declaration gates) can still hold such a body. Same treatment as the view read path in `select.ts`: where a column body is built for a write, run `findPlanWrite` on the built scalar and throw, unconditionally (not gated by the option). Sites:

- `planner/building/insert.ts` — the expression-default projection (beside `validateDeterministicDefault`, ~line 231).
- `planner/building/constraint-builder.ts` — the CHECK build (~line 196).
- `planner/building/generated-column-scope.ts` — `buildGeneratedColumnExpr` (~line 138). This is also the `add column … generated` build, so that path gets a plan-level refusal at plan-build even if the AST arm above were missed.
- `planner/building/view-mutation-builder.ts` — the envelope row checks (~line 893) and the shared-key default (~line 1394); both build table-authored bodies for a view write.

Each is one call placed before the `nondeterministic_schema` gate at that site.

### Shared message

Extend `planner/building/reject-stored-body-writes.ts` rather than adding a second module. Factor the message out of `throwStoredBodyWrite` so both the plan walk (verb from `DmlExecutorNode.operation` / `nodeType`, table from `node.table.tableSchema.name`) and the AST walk (verb from `node.type`, table from the statement's target identifier) produce it. Use the subject strings the schema manager already uses for these sites:

- `DEFAULT for column 'x' in table 't' contains a DELETE on 'e' — a default is evaluated for every row it fills, which would re-drive the write. Move the mutation into the statement that writes the row, or call a function registered with side effects if the write is intended.`
- `CHECK constraint 'c' on table 't' contains …` — "a check is evaluated for every row written".
- `GENERATED ALWAYS AS for column 'x' in table 't' contains …` — "a generated column is recomputed for every row written".

Exact wording is the implementer's; keep it parallel to the view/assertion messages and keep the `<subject> contains a(n) <VERB> on '<table>'` prefix stable so tests can match it. The AST walk reports the named target (a view's name for a write through a view); the plan walk reports the base table. Both are accurate; the existing view refusal has the same split.

A suggested shape (adjust freely):

```ts
export type ColumnBodySite =
	| { kind: 'default'; column: string; table: string }
	| { kind: 'check'; constraint: string; table: string }
	| { kind: 'generated'; column: string; table: string };

/** Write-time: refuses a built column body whose plan contains a base-table write. */
export function rejectColumnBodyWrites(plan: PlanNode, site: ColumnBodySite): void;
/** Declaration-time: refuses a column body whose syntax contains insert/update/delete. */
export function rejectDeclaredColumnBodyWrites(expr: AST.AstNode, site: ColumnBodySite): void;
```

## Edge cases & interactions

- **Option on and off** — the refusal must fire in both; with the option off it must be the nested-write message, not the determinism one (order of checks). Verified by the sqllogic tests below.
- **Populated table, `add constraint … check` / `add column … check`** — the existing-row scan must never run the body. Verified by test (the target row survives).
- **DEFAULT that forward-references the table being created** (`default ((select max(id) from t) + 1)`, legal allocator recipe) — unaffected: no DML, and the AST walk does not need the build to succeed. Covered by existing tests in `03.4-defaults.sqllogic`; run them.
- **DEFAULT with a mutation context / `new.<col>`** — the build is deferred; the AST walk still runs first. By inspection.
- **DML only in a function argument** (`default (f((delete … returning id)))`) — still a nested write; the AST walk reaches function args. By inspection.
- **Write through a view** (`delete from v_e …` inside the body) — AST reports `v_e`; write-time plan walk reports the base table. By inspection.
- **Side-effecting registered function** in a body — not refused by this check (option on: accepted; option off: refused as non-deterministic, unchanged). By inspection.
- **Catalog reload** — declaration gates do not run on `importCatalog` / rehydrate (unchanged); the table opens, and the first write that builds the body is refused before executing. Verified by one spec.
- **`apply schema`** — executes `create table` / `alter table` through `db._execAstWithinTransaction`, so the same gates fire; the failure surfaces wrapped as `Failed to execute DDL: …`. Verified by one sqllogic case (match a substring of the inner message).
- **Declarative differ emitting `alter column set default`** — covered through `validateAlterColumnDefault`. By inspection.
- **Maintained tables / `create table … maintained as`** — their column declarations go through `createTable`; no special handling. By inspection.
- **Error location** — the existing gates attach `loc` where they have it (`rejectUnbuildableCalls`); attach the DML node's `loc.start` line/column in the AST arm if convenient. Not tested.

## Tests

Add to `test/logic/01.9-query-expr-dml-gates.sqllogic` (the file holding the view/assertion cases; reuse its `e` table setup style). Each case asserts the error prefix and that `select id from e` is unchanged afterwards:

- Option **on**: `create table` with a default, a check, and a generated column each holding a delete — three cases (today all accepted and deleting).
- Option **off**: `alter table … add constraint … check` on a table with a row, and `alter table … add column … default 0 check (…)` on a table with a row — two cases (today both delete in strict mode).
- Option **on**: `alter table … add column … generated always as (…delete…)` and `alter table … alter column … set default (…delete…)` — two cases.
- Option **on**: one `declare schema` + `apply schema` case with a check holding a delete.

Reset the option at the end of the block so later files are not affected.

Add one spec to `test/view-mv-ddl-persistence.spec.ts` (or a nearby spec that already uses `importCatalog`): import `create table t (id integer primary key, x integer default ((select count(*) from (delete from e where id = 1 returning id) q)))` through `db.schemaManager.importCatalog`, then `insert into t (id) values (1)` is refused with the DEFAULT message and `e` keeps its row. One spec covers the write-time guard; the check and generated sites are the same one-line call and are verified by inspection.

Do not write the full 3 × 2 × 3 matrix the original report listed: the option-off `create table` cases are already refused today (by the determinism check), and the remaining cells exercise the same validator call through a different statement.

## Docs

`docs/determinism.md`:

- § *Strict-mode behaviour*: the bullet "DML in expression position … rejected by the determinism enforcer" is now wrong. Replace it with a short statement that DML in a CHECK / DEFAULT / GENERATED body is refused at declaration in both modes by the nested-write check (not the determinism check), with a pointer to the new rule.
- § *The `nondeterministic_schema` option*: one sentence that the option does not admit a nested insert/update/delete in a column body.
- § *Validation Timing*: add the nested-write walk to the list of checks that stay active in both modes, and note the write-time refusal for bodies loaded from a catalog.

If `docs/sql-views.md` describes the stored-body refusal as covering only views/MVs/assertions, add a one-line cross-reference to column bodies.

## TODO

- Add `findNestedWrite` to `schema/declaration-calls.ts`.
- Factor the message in `reject-stored-body-writes.ts`; add the column-body site type and the AST and plan entry points.
- Call the AST check from `validateOneDefault`, `validateCheckConstraintDeterminism`, `validateGeneratedColumnDeterminism` (before the option gate in each).
- Call the AST check in `alter-table.ts` `addConstraint` (check) and `addColumn` (inline checks + generated).
- Call the plan check at the write-time build sites in `insert.ts`, `constraint-builder.ts`, `generated-column-scope.ts`, and the two `view-mutation-builder.ts` sites.
- Add the sqllogic cases and the reload spec.
- Update `docs/determinism.md` (and `docs/sql-views.md` if needed).
- `yarn build`, `yarn lint`, `yarn test` (quereus). Run `yarn test:store` once if time allows — the ADD CONSTRAINT / ADD COLUMN check scans have store-specific arms (`delegatesAddCheckValidation`), though the refusal happens at plan-build before either arm.
