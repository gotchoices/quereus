import type { PlanningContext } from '../planning-context.js';
import type { TableSchema, RowConstraintSchema, ConstraintCheckCommitOnly } from '../../schema/table.js';
import { ConflictResolution, resolveConflictAction } from '../../common/constants.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';
import { RowOpFlag, writeRowRelationCorrelation } from '../../schema/table.js';
import type { Attribute, RowDescriptor } from '../nodes/plan-node.js';
import type { ConstraintCheck, NotNullDefaultPlan } from '../nodes/constraint-check-node.js';
import { RegisteredScope } from '../scopes/registered.js';
import type { ReferenceCallback, Scope } from '../scopes/scope.js';
import { buildExpression } from './expression.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import type { PlanNode, ScalarPlanNode } from '../nodes/plan-node.js';
import { hasRelationalDescendant } from '../analysis/scalar-subqueries.js';
import { TableReferenceNode } from '../nodes/reference.js';
import * as AST from '../../parser/ast.js';
import { validateDeterministicConstraint } from '../validation/determinism-validator.js';
import { rejectColumnBodyWrites } from './reject-stored-body-writes.js';
import { columnSchemaToScalarType } from '../type-utils.js';
import { OWN_ROW_QUALIFIER, stripSelfQualifierInSchemaExpression } from '../../schema/rename-rewriter.js';
import { cloneExpr } from '../mutation/scope-transform.js';
import { mutationContextVarNames, registerMutationContextSymbols, type MutationContextAttribute } from './mutation-context.js';

/**
 * Determines if a constraint should be checked for the given operation
 */
function shouldCheckConstraint(constraint: RowConstraintSchema, operation: RowOpFlag): boolean {
  // Check if the current operation is in the constraint's operations bitmask
  return (constraint.operations & operation) !== 0;
}

/**
 * Builds constraint check expressions at plan time.
 * This allows the optimizer to see and optimize constraint expressions.
 */
export function buildConstraintChecks(
  ctx: PlanningContext,
  tableSchema: TableSchema,
  operation: RowOpFlag,
  oldAttributes: Attribute[],
  newAttributes: Attribute[],
  _flatRowDescriptor: RowDescriptor,
  contextAttributes: ReadonlyArray<MutationContextAttribute> = [],
  /**
   * Extra CHECK constraints to enforce alongside the table's own — already
   * resolved in this table's column space. The lens layer threads its logical
   * `enforced-row-local` checks (rewritten from logical→basis terms) through here
   * so they fire on a write through the lens (see `planner/mutation/lens-enforcement.ts`).
   */
  additionalConstraints: ReadonlyArray<RowConstraintSchema> = []
): ConstraintCheck[] {
  // Build attribute ID mappings for column registration
  const newAttrIdByCol: Record<string, number> = {};
  const oldAttrIdByCol: Record<string, number> = {};

  newAttributes.forEach((attr, columnIndex) => {
    if (columnIndex < tableSchema.columns.length) {
      const column = tableSchema.columns[columnIndex];
      newAttrIdByCol[column.name.toLowerCase()] = attr.id;
    }
  });

  oldAttributes.forEach((attr, columnIndex) => {
    if (columnIndex < tableSchema.columns.length) {
      const column = tableSchema.columns[columnIndex];
      oldAttrIdByCol[column.name.toLowerCase()] = attr.id;
    }
  });

  // Filter constraints by operation (the table's own plus any threaded extras)
  const applicableConstraints = [...tableSchema.checkConstraints, ...additionalConstraints]
    .filter(constraint => shouldCheckConstraint(constraint, operation));

  // A column whose name a mutation context variable claims leaves the bare name to the
  // variable (the documented WITH CONTEXT precedence); it stays reachable as
  // `new.<col>` / `old.<col>`, and as `<table>.<col>`, which the strip below folds to the
  // `OWN_ROW_QUALIFIER` key every column is registered under.
  const contextVariables = mutationContextVarNames(contextAttributes);
  const ownRowNames = {
    columns: new Set(tableSchema.columns.map(column => column.name.toLowerCase())),
    contextVariables,
  };

  // Build expression nodes for each constraint
  return applicableConstraints.map(constraint => {
    // Create scope with OLD/NEW column access for constraint evaluation
    const constraintScope = new RegisteredScope(ctx.scope);

    // Register mutation context variables FIRST (so they shadow column names if conflicts exist)
    registerMutationContextSymbols(constraintScope, contextAttributes);

    // The per-relation write-row correlation for THIS op's target relation — the
    // decomposition analogue of `NEW`. A lens row-local CHECK rewritten over a multi-member
    // decomposition qualifies its write-row terms with `writeRowRelationCorrelation(owning
    // member)` instead of bare `NEW`, so two members spelling their value column the same
    // name (`w_id.val` / `w_name.val`) stay distinct. Registering `<corr>.<col>` against the
    // op's OWN target relation lets a CHECK whose terms all live on this member resolve here,
    // while a sibling-member term fails to resolve (a loud `Column not found`, not a silent
    // wrong answer) — fail-safe, matching the per-op gate's relation-identity routing. The
    // synthetic `__lens_new__…` name is not a reserved keyword but is vanishingly implausible
    // as a user-written FROM alias, so it does not collide with a real source in practice;
    // additive and inert for a non-lens / single-source write (whose rewrites stay on `NEW`
    // and never reference it).
    const writeRowCorr = writeRowRelationCorrelation(tableSchema.schemaName, tableSchema.name);

    // Register column symbols (similar to current emitConstraintCheck logic)
    tableSchema.columns.forEach((tableColumn, tableColIndex) => {
      const colNameLower = tableColumn.name.toLowerCase();
      // Which row image the operation judges is decided by this registration alone.
      const registerOwnRow = (reference: ReferenceCallback): void => {
        constraintScope.registerSymbol(`${OWN_ROW_QUALIFIER}.${colNameLower}`, reference);
        if (!contextVariables.has(colNameLower)) constraintScope.registerSymbol(colNameLower, reference);
      };

      // Register NEW.col and unqualified col (defaults to NEW for INSERT/UPDATE, OLD for DELETE)
      const newAttrId = newAttrIdByCol[colNameLower];
      if (newAttrId !== undefined) {
        // Write-time CHECK comparisons must resolve the column's declared
        // collation, matching read-path queries, ALTER backfill validation,
        // and assertion enforcement (all compile plain SQL over the schema).
        // Nullability is honest only where a real row passed NOT NULL. For INSERT and
        // UPDATE these checks read the row after `evaluateRowConstraints`, so `is null`
        // over a NOT NULL column may fold. On DELETE there is no new row at all — the
        // NEW section of the expanded 2N row is all NULL (see
        // test/logic/43.2-deferred-check-new-on-delete.sqllogic) — so the declared
        // nullability would be a lie and `new.<not null col> is null` would fold to
        // false, refusing deletes a `new.<pk> is null` guard was written to allow (and
        // the `is not null` form accepting ones it was written to refuse).
        const newColumnType = columnSchemaToScalarType(
          tableColumn,
          operation === RowOpFlag.DELETE ? { nullable: true } : undefined,
        );

        // NEW.column
        constraintScope.registerSymbol(`new.${colNameLower}`, (exp, s) =>
          new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttrId, tableColIndex));

        // Relation-qualified write-row correlation (lens decomposition rewrite) — the
        // `<corr>.<col>` analogue of `new.<col>` for this member relation.
        constraintScope.registerSymbol(`${writeRowCorr}.${colNameLower}`, (exp, s) =>
          new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttrId, tableColIndex));

        // For INSERT/UPDATE, unqualified column defaults to NEW.
        if (operation === RowOpFlag.INSERT || operation === RowOpFlag.UPDATE) {
          registerOwnRow((exp, s) =>
            new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttrId, tableColIndex));
        }
      }

      // Register OLD.col
      const oldAttrId = oldAttrIdByCol[colNameLower];
      if (oldAttrId !== undefined) {
        // OLD values can be NULL (especially for INSERT)
        const oldColumnType = columnSchemaToScalarType(tableColumn, { nullable: true });

        // OLD.column
        constraintScope.registerSymbol(`old.${colNameLower}`, (exp, s) =>
          new ColumnReferenceNode(s, exp as AST.ColumnExpr, oldColumnType, oldAttrId, tableColIndex));

        // For DELETE, unqualified column defaults to OLD.
        if (operation === RowOpFlag.DELETE) {
          registerOwnRow((exp, s) =>
            new ColumnReferenceNode(s, exp as AST.ColumnExpr, oldColumnType, oldAttrId, tableColIndex));
        }
      }
    });

    // Build the constraint expression using the specialized scope
    // Temporarily set the current schema to match the table's schema
    // This ensures unqualified table references in CHECK constraints resolve correctly
    const originalCurrentSchema = ctx.schemaManager.getCurrentSchemaName();
    const needsSchemaSwitch = tableSchema.schemaName !== originalCurrentSchema;

    if (needsSchemaSwitch) {
      ctx.schemaManager.setCurrentSchema(tableSchema.schemaName);
    }

    try {
      // The search path is already narrowed to the table's own schema by
      // `schemaAuthoredContext` (building/schema-authored-context.ts) — the ONE place that
      // decides it for every schema-authored expression kind. Every caller reaches here
      // through a context derived from it (`core/derived-row-validator.ts` included), so
      // do not re-narrow: a second copy is how the CHECK and the column DEFAULT on one
      // table drifted apart in the first place.
      const constraintCtx = { ...ctx, scope: constraintScope };

      // Fold table-qualified self-references (`check (t.qty > 0)`) to the
      // `OWN_ROW_QUALIFIER` key registered above. Done as an AST rewrite on a
      // clone (never the stored constraint) rather than by seeding `<table>.<col>`
      // scope keys: this scope is an ancestor of every subquery planned inside
      // the CHECK, and those keys would shadow inner relations through join
      // peers' parent-chain fallback.
      let constraintExpr = constraint.expr;
      const stripped = cloneExpr(constraint.expr);
      if (stripSelfQualifierInSchemaExpression(stripped, tableSchema.name, tableSchema.schemaName, ownRowNames)) {
        constraintExpr = stripped;
      }

      const expression = buildExpression(
        constraintCtx,
        constraintExpr
      ) as ScalarPlanNode;

      const constraintName = constraint.name ?? `_check_${tableSchema.name}`;
      rejectColumnBodyWrites(expression, { kind: 'check', constraint: constraintName, table: tableSchema.name });

      // Validate that the constraint expression is deterministic — skip when
      // `nondeterministic_schema` is on; per-row resolution + replay-at-module
      // boundary keeps the capture safe even with non-det inside CHECKs.
      if (!ctx.db.options.getBooleanOption('nondeterministic_schema')) {
        validateDeterministicConstraint(expression, constraintName, tableSchema.name);
      }

      // Auto-defer when the expression reads a relation — a subquery of any shape
      // means the check cannot be decided from the mutating row alone — or when it
      // references committed.* state (which necessarily implies a subquery, but
      // this defensive check ensures committed-ref constraints are always deferred
      // even if subquery detection logic changes).
      const needsDeferred = hasRelationalDescendant(expression) || containsCommittedRef(expression);

      return {
        constraint,
        expression,
        deferrable: needsDeferred,
        initiallyDeferred: needsDeferred,
        needsDeferred,
        kind: 'check',
        violationMessage: constraint.violationMessage,
        messageValued: constraint.messageValued,
        commitOnly: constraint.commitOnly ?? selfReadingCheckCommitOnly(expression, tableSchema, constraint),
      } satisfies ConstraintCheck;
    } finally {
      // Restore original schema context
      if (needsSchemaSwitch) {
        ctx.schemaManager.setCurrentSchema(originalCurrentSchema);
      }
    }
  });
}

/**
 * Pre-builds DEFAULT-value evaluators for the NOT NULL columns whose DEFAULT the writing
 * statement could substitute (see `stmtOnConflict`). The returned plans are consumed by
 * the constraint-check runtime when REPLACE substitutes a default for an explicitly-NULL
 * value (per SQLite OR REPLACE semantics on NOT NULL).
 *
 * Defaults are evaluated against the same scope used for CHECK constraints:
 * every column resolves as `new.<col>` (and unqualified, unless shadowed by a
 * mutation-context variable), so a NOT NULL default may read a sibling via
 * `new.<column>` just like the row-expansion path. Note the timing difference:
 * this substitution fires when REPLACE swaps in a default for an explicit NULL,
 * by which point the row is fully materialised — so `new.<col>` here sees the
 * final row value of *any* column, whereas the row-expansion path exposes only
 * the columns the INSERT actually supplied (omitted siblings are unresolved
 * there to avoid a default-evaluation-order race).
 *
 * Error attribution for a NOT NULL violation is NOT decided here: it happens at
 * check time in `checkNotNullConstraints` by column index (the first NOT-NULL
 * column with a NULL effective value), so don't look for it in this builder.
 */
export function buildNotNullDefaults(
  ctx: PlanningContext,
  tableSchema: TableSchema,
  newAttributes: Attribute[],
  /**
   * The writing statement's OR clause (`insert or replace`), or `undefined` for a statement
   * that carries none. With the column's own declared `on conflict` action it decides, per
   * column, whether this default could ever be substituted; the statement's action reaches the
   * runtime verbatim on the `ConstraintCheckNode` / `DmlExecutorNode`, so the gate and the
   * runtime read one value. Required, not defaulted: omitting it would silently narrow to the
   * column-declared case and turn a legitimate `insert or replace` into a NOT NULL error.
   */
  stmtOnConflict: ConflictResolution | undefined,
  contextAttributes: ReadonlyArray<MutationContextAttribute> = [],
  /**
   * Parent scope for `new.<col>` resolution, threaded by a synthetic decomposition /
   * multi-source member insert (see {@link buildInsertStmt}'s `defaultRowContextScope`).
   * It exposes the **produced logical row's** supplied columns as `new.<col>`, so a NOT
   * NULL column's default can correlate on a sibling logical column the member's own base
   * table does not carry (e.g. an anchor key-column default
   * `default (select … where parent.key = new.<fk>)`). The member's own NEW columns are
   * registered below and shadow it. `undefined` (⇒ `ctx.scope`) for an ordinary insert.
   */
  defaultRowContextScope?: Scope,
): NotNullDefaultPlan[] {
  const result: NotNullDefaultPlan[] = [];

  // Bare column names a mutation context variable claims (see buildConstraintChecks).
  const reservedKeys = mutationContextVarNames(contextAttributes);

  for (let columnIndex = 0; columnIndex < tableSchema.columns.length; columnIndex++) {
    const column = tableSchema.columns[columnIndex];
    if (!column.notNull) continue;
    const defaultExpr = column.defaultValue;
    if (!defaultExpr || typeof defaultExpr !== 'object' || !('type' in defaultExpr)) continue;
    // Only REPLACE substitutes a DEFAULT for a supplied NULL (`checkNotNullConstraints`); every
    // other action throws or skips without reading the list, and this is the same precedence call
    // the runtime makes, so a default skipped here could not have been reached. Building the rest
    // cost nothing until a default was authored in a vocabulary this base table does not carry — a
    // decomposition anchor's surrogate key default, spelled in the LOGICAL row's column names — at
    // which point the build threw `new.<col> isn't a column` and took the statement with it. The
    // gate narrows that class but does not close it: a statement the gate admits (`insert or
    // replace`, or a column declaring `on conflict replace`) still builds in the base vocabulary
    // and still throws — `bug-surrogate-key-default-still-built-in-the-wrong-vocabulary`.
    if (resolveConflictAction(stmtOnConflict, column.defaultConflict) !== ConflictResolution.REPLACE) continue;

    const scope = new RegisteredScope(defaultRowContextScope ?? ctx.scope);

    // Mutation context variables first so they shadow column names if conflicts exist
    // (matches createRowExpansionProjection's resolution order).
    registerMutationContextSymbols(scope, contextAttributes);

    // Register NEW columns (DEFAULT can reference siblings as in row-expansion).
    // Skip the unqualified form when shadowed by a mutation context variable; the
    // qualified `new.<col>` form remains available.
    tableSchema.columns.forEach((col, idx) => {
      const attr = newAttributes[idx];
      if (!attr) return;
      // Nullable whatever the declaration: the substitution runs while NOT NULL is being
      // enforced, so a sibling NOT NULL column may still hold the NULL it was given.
      const colType = columnSchemaToScalarType(col, { nullable: true });
      const colKey = col.name.toLowerCase();
      if (!reservedKeys.has(colKey)) {
        scope.registerSymbol(colKey, (exp, s) =>
          new ColumnReferenceNode(s, exp as AST.ColumnExpr, colType, attr.id, idx)
        );
      }
      scope.registerSymbol(`new.${colKey}`, (exp, s) =>
        new ColumnReferenceNode(s, exp as AST.ColumnExpr, colType, attr.id, idx)
      );
    });

    const planningCtx = { ...ctx, scope };
    const defaultNode = buildExpression(planningCtx, defaultExpr as AST.Expression) as ScalarPlanNode;
    // NOTE: accepted tradeoff — this write-time backstop now runs only for a default the gate
    // above built, so a catalog-loaded NOT NULL default holding a write no longer refuses every
    // INSERT / UPDATE of the table. Nothing becomes runnable (a default that is not built is never
    // evaluated, and the declaration-time gate and the row-expansion build in `buildInsertStmt` are
    // unchanged) — only the loudness narrows, which was chosen over keeping a louder refusal that
    // made a decomposition anchor's surrogate key default unwritable by any direct INSERT or
    // UPDATE. Revisit if a stored body-write must be refused at write time under a non-REPLACE
    // statement too.
    rejectColumnBodyWrites(defaultNode, { kind: 'default', column: column.name, table: tableSchema.name });
    result.push({ columnIndex, defaultExpr: defaultExpr as AST.Expression, defaultNode });
  }

  return result;
}

/**
 * Refuse an INSERT whose statement OR clause cannot be honoured by a commit-only check
 * among `checks` (see {@link ConstraintCheckCommitOnly}). IGNORE / REPLACE / FAIL /
 * ROLLBACK resolve a violation per row, while the row is in hand — but a commit-only
 * check decided then reads its relation before the row is written and passes a
 * violating one, and deferred to commit it can only ABORT. Refusing beats both silent
 * outcomes. INSERT is the only statement carrying an OR clause, so `buildInsertStmt` is
 * the one caller; a constraint-level `on conflict` action on such a check is not refused
 * (it would reject every insert into the table) — the runtime keeps the check deferred,
 * so it acts as ABORT.
 */
export function rejectConflictClauseForCommitOnlyChecks(
  checks: readonly ConstraintCheck[],
  onConflict: ConflictResolution | undefined,
  loc: AST.AstNode['loc'],
): void {
  if (onConflict === undefined || onConflict === ConflictResolution.ABORT) return;
  const rule = checks.find(check => check.commitOnly !== undefined)?.commitOnly;
  if (!rule) return;
  const clause = `or ${ConflictResolution[onConflict].toLowerCase()}`;
  const remedy = rule.remedy ? `, or ${rule.remedy}` : '';
  throw new QuereusError(
    `cannot insert with '${clause}': ${rule.description} is checked only at commit, once the statement's rows are written, `
      + `but a conflict clause other than ABORT needs each row's verdict before that row is written, when the check cannot yet see it. `
      + `Use a plain insert or 'insert or abort' (a violation then aborts at commit)${remedy}.`,
    StatusCode.ERROR,
    undefined,
    loc?.start.line,
    loc?.start.column,
  );
}

/**
 * The commit-only marker for a user CHECK that reads its own table outside `committed.*`
 * — e.g. `check ((select count(*) from t as o where o.x = new.x) <= 1)`. Its answer
 * depends on the row being written already being visible, so it can only be decided at
 * commit. A `committed.<t>` read sees pre-statement state by design and does not need the
 * write; another table already holds its final state at row time.
 */
function selfReadingCheckCommitOnly(
  expression: ScalarPlanNode,
  tableSchema: TableSchema,
  constraint: RowConstraintSchema,
): ConstraintCheckCommitOnly | undefined {
  const schemaName = tableSchema.schemaName.toLowerCase();
  const tableName = tableSchema.name.toLowerCase();
  const readsOwnTable = someTableReference(expression, ref =>
    !ref.readCommitted
    && ref.tableSchema.schemaName.toLowerCase() === schemaName
    && ref.tableSchema.name.toLowerCase() === tableName);
  if (!readsOwnTable) return undefined;
  const named = constraint.name ? ` '${constraint.name}'` : '';
  return { description: `the CHECK constraint${named} of table '${tableSchema.schemaName}.${tableSchema.name}' (it reads its own table)` };
}

/**
 * This is a defensive check: committed.* refs necessarily contain subqueries,
 * but this ensures they are always deferred even if subquery detection changes.
 */
function containsCommittedRef(expr: ScalarPlanNode): boolean {
  return someTableReference(expr, ref => ref.readCommitted);
}

/** Walks the full expression tree, descending into subquery plan children, for a matching table reference. */
function someTableReference(expr: ScalarPlanNode, matches: (ref: TableReferenceNode) => boolean): boolean {
  const stack: PlanNode[] = [expr];
  while (stack.length) {
    const n = stack.pop()!;
    if (n instanceof TableReferenceNode && matches(n)) {
      return true;
    }
    for (const c of n.getChildren()) {
      stack.push(c);
    }
  }
  return false;
}
