description: A column default, check constraint or generated column whose expression contains an insert, update or delete is now refused when the table is declared or altered, whatever the nondeterministic_schema option says, the way views and assertions already refuse it.
architecture: docs/determinism.md#nested-writes-in-column-bodies
files: packages/quereus/src/planner/building/reject-stored-body-writes.ts, packages/quereus/src/schema/declaration-calls.ts, packages/quereus/src/schema/manager.ts, packages/quereus/src/schema/lens-compiler.ts, packages/quereus/src/runtime/foreign-key-actions.ts, packages/quereus/src/planner/building/alter-table.ts, packages/quereus/src/planner/building/insert.ts, packages/quereus/src/planner/building/constraint-builder.ts, packages/quereus/src/planner/building/generated-column-scope.ts, packages/quereus/src/planner/building/view-mutation-builder.ts, packages/quereus/test/logic/01.9-query-expr-dml-gates.sqllogic, packages/quereus/test/logic/01.9-query-expr-dml.sqllogic, packages/quereus/test/logic/44-determinism-validation.sqllogic, packages/quereus/test/schema/declaration-determinism-import.spec.ts, docs/determinism.md, docs/sql-views.md, docs/runtime.md
----

Reported from SiteCAD (their ticket `drop-sitecads-stored-write-refusal-once-quereus-refuses-dml-in-column-bodies` waits on this). Decided by Nate on 2026-12-03: Quereus refuses DML in these bodies whatever `nondeterministic_schema` says.

# What shipped

A *column body* is a `default`, a `check` (column- or table-level) or a `generated always as` expression. One holding an `insert` / `update` / `delete` at any depth is refused, in both `nondeterministic_schema` modes, with one message shape: `<subject> contains a(n) <VERB> on '<target>' — <reason>, which would re-drive the write. Move the mutation …`. All of it lives in `planner/building/reject-stored-body-writes.ts`:

- **Declaration arm** — `rejectDeclaredColumnBodyWrites(expr, site)`, an AST walk (`findNestedWrite`, `schema/declaration-calls.ts`). Called from the schema manager's default / check / generated validators (`create table`, `add column` default, `alter column … set default`), `alter-table.ts` `add constraint … check` and `add column` (via `rejectColumnDefBodyWrites`), and — added in review — `validateLogicalDeclaration` for `declare logical schema` tables (via `rejectCreateTableBodyWrites`), and the foreign-key `set default` cascade's statement assembly.
- **Write arm** — `rejectColumnBodyWrites(plan, site)`, a plan walk wherever a column body is built for a write: INSERT default projection, NOT NULL default substitution, CHECK compilation, every generated-column build, view-write envelope checks and shared-key default. Catches catalog-loaded bodies that skipped the declaration gates.

Implementation landed in `ticket(implement): column-bodies-refuse-nested-writes`; the review pass below added the logical-table and FK-cascade sites.

# Review findings

**Read first:** the implement diff, then every touched file plus the sites it should have touched (all `checkDeterministic` / `validateDeterministic*` callers, every `defaultValue` consumer in `src/`, the lens compiler, the FK action runtime). Probed behaviour with scratch scripts against the built `dist` (not committed).

**Probed and found correct:** a refusal for each of `create table` default/check/generated, `add constraint … check` on a populated table (existing-row scan never runs), `add column` check/generated, `alter column set default`, `declare` + `apply schema`, a maintained table's declared CHECK (`create table … maintained as`), a write through a view (names the view), the UPDATE verb, a data-modifying CTE, a write nested in a function argument. Both option modes. Partial-index predicates and expression indexes refuse any subquery already, so they cannot carry a nested write; mutation-context variables take no default expression.

**Defect fixed — FK `set default` cascade ran a catalog-loaded default's write.** `fkChildWriteHead` (`runtime/foreign-key-actions.ts`) inlines the child column's default as `update child set fk = (<default>)`, which no column-body build sees. Reproduced: a DEFAULT holding `delete from e …` reloaded through `importCatalog`, then `delete from parent` → the cascade deleted from `e`. Now the assembly applies the AST arm to the default (covers per-row and batched cascades, which share the function). Regression spec added to `test/schema/declaration-determinism-import.spec.ts`; the two specs there now share an `expectRefusedLeavingE` helper.

**Gap fixed — logical-schema tables were accepted at `apply schema`.** The implementer flagged this as unverified. `declare logical schema` tables never reach `createTable`'s validators; a default / generated / check holding a write deployed fine. No write path ran it (a logical default/generated without basis backing is refused, a logical CHECK with DML is refused at write by the lens, the lens `set default` cascade refuses data-modifying assigned values), so this was an acceptance inconsistency rather than a live write. Now `validateLogicalDeclaration` calls `rejectCreateTableBodyWrites`. One sqllogic case added (logical DEFAULT, last section of `01.9-query-expr-dml-gates.sqllogic`).

**DRY:** the implementer's private `rejectAddColumnBodyWrites` became the shared `rejectColumnDefBodyWrites` (now also walking the DEFAULT; a no-op re-walk on `add column`, where the validator already refused it), reused by the new `rejectCreateTableBodyWrites`.

**Deviations the implementer asked to weigh:**
- `add column` AST check after the backfill / check compiles — agreed: compiling evaluates nothing, and it keeps the generated-column cycle error first, matching `create table`.
- Unnamed `add constraint` / inline check wording (`CHECK constraint on table 'p'`) — fine.
- The two changed expectations (`01.9-query-expr-dml.sqllogic` § 10, `44-determinism-validation.sqllogic` Test 8) pinned the behaviour this ticket replaces — correct to change. `traverseAst`'s reach into DML `returning` lists stays pinned by `test/visitor.spec.ts`.

**Tripwire parked:** `buildNotNullDefaults` builds every NOT NULL column's default for each INSERT/UPDATE, so a catalog-loaded NOT NULL default holding a write refuses all writes to that table, not only ones that omit the column. Verified by reading the loop (unconditional per NOT NULL defaulted column). `NOTE:` at the guard in `constraint-builder.ts`.

**Considered, no change:**
- The envelope row-check guard in `view-mutation-builder.ts` is likely unreachable (subquery-bearing checks route to the deferred path through `constraint-builder.ts`); one line, mirrors the determinism gate beside it — kept.
- The AST arm reports `write.table.name` without its schema qualifier, as the plan arm reports `tableSchema.name`. Consistent; cosmetic.
- Implementer's tests: the gates section (10 cases) pins each authoring surface once plus check order; the import spec covers the write arm. None restate the implementation; none cut.
- Performance: one extra AST walk per declaration and one plan walk per built body at plan time, beside the determinism walk that already does the same. Not measured; no concern at this size.
- Error handling / resource cleanup / type safety: refusals throw before any node exists or any statement runs; `ColumnBodySite` is a discriminated union, no `any`.

**Docs:** `docs/determinism.md` § Nested writes in column bodies now names the logical-table declaration site and the FK cascade site. `docs/sql-views.md` and `docs/runtime.md` cross-references checked and accurate.

**Validation:** `yarn lint` (quereus) clean; `yarn test` (quereus) 11263 passing, 23 pending, 0 failing; `yarn test --store --grep 01.9-query-expr-dml` 2 passing. Full `yarn test:store` not run.
