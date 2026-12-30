import type { PlanningContext } from '../planning-context.js';
import type { TableSchema, ForeignKeyConstraintSchema, RowConstraintSchema } from '../../schema/table.js';
import { RowOpFlag, type RowOpMask, resolveReferencedColumnsForEnforcement, foreignKeyMissingParentReason } from '../../schema/table.js';
import type { Database } from '../../core/database.js';
import { ConflictResolution } from '../../common/constants.js';
import type { Attribute, ScalarPlanNode } from '../nodes/plan-node.js';
import type { ConstraintCheck, SelfReference } from '../nodes/constraint-check-node.js';
import { RegisteredScope } from '../scopes/registered.js';
import { buildExpression } from './expression.js';
import { ColumnReferenceNode } from '../nodes/reference.js';
import { columnSchemaToScalarType, tableColumnReadType } from '../type-utils.js';
import { foreignKeyColumnComparison } from '../analysis/comparison-collation.js';
import { basisFksOverriddenByDivergentLensFk } from '../../schema/lens-fk-discovery.js';
import * as AST from '../../parser/ast.js';
import { createLogger } from '../../common/logger.js';
import { mutationContextVarNames, registerMutationContextSymbols, type MutationContextAttribute } from './mutation-context.js';

const log = createLogger('planner:fk-builder');

/**
 * Builds a SELECT 1 FROM [<schema>.]<table> WHERE <col pairs joined by AND>
 * subquery AST. Shared by both EXISTS and NOT EXISTS FK checks. `fromSchema`
 * qualifies the FROM relation so it resolves regardless of the surrounding
 * search path — the lens FK collector passes the logical schema so the parent
 * resolves to the registered logical view even though the routed constraint is
 * built under the basis schema path.
 */
function synthesizeFKSubquery(
	fromTableName: string,
	columnPairs: readonly FKColumnPair[],
	fromSchema?: string,
): AST.SelectStmt {
	return {
		type: 'select',
		columns: [{ type: 'column', expr: { type: 'literal', value: 1 } as AST.LiteralExpr }],
		from: [{
			type: 'table',
			table: { type: 'identifier', name: fromTableName, schema: fromSchema },
		} as AST.TableSource],
		where: andChain(columnPairs.map(columnPairEquality)),
	};
}

interface FKColumnPair {
	leftTable: string;
	leftCol: string;
	rightTable: string;
	rightCol: string;
}

function columnPairEquality({ leftTable, leftCol, rightTable, rightCol }: FKColumnPair): AST.Expression {
	return {
		type: 'binary',
		operator: '=',
		left: { type: 'column', name: leftCol, table: leftTable } as AST.ColumnExpr,
		right: { type: 'column', name: rightCol, table: rightTable } as AST.ColumnExpr,
	} as AST.BinaryExpr;
}

function andChain(conditions: readonly AST.Expression[]): AST.Expression {
	return conditions.reduce((acc, cond) => ({ type: 'binary', operator: 'AND', left: acc, right: cond } as AST.BinaryExpr));
}

/**
 * Assembles the MATCH SIMPLE-guarded child-side FK existence expression:
 *
 *   ( <q>.<child1> IS NULL OR … OR
 *     EXISTS(SELECT 1 FROM [<schema>.]<parent> WHERE <parent>.<ref_i> = <q>.<child_i> …) )
 *
 * The child column names are taken verbatim — the physical builder passes the
 * child table's own column names; the lens collector passes basis-rewritten
 * names. The parent column names are the referenced-column names (logical names
 * for the lens, which resolve against the logical view named by `fromSchema`).
 * Shared by the physical child-side FK check and the lens FK collector so the
 * synthesis lives in exactly one place.
 *
 * `admitOwnParent` puts {@link ownParentExpr} before the EXISTS, for a self-referencing
 * FK judged before its row is written.
 */
export function synthesizeFKExistsExpr(
	parentTableName: string,
	parentColumns: readonly string[],
	childColumns: readonly string[],
	qualifier: 'NEW' | 'OLD',
	fromSchema?: string,
	admitOwnParent = false,
): AST.Expression {
	const pairs = childColumns.map((childCol, i) => ({
		leftTable: parentTableName,
		leftCol: parentColumns[i],
		rightTable: qualifier,
		rightCol: childCol,
	}));

	const existsExpr: AST.ExistsExpr = {
		type: 'exists',
		subquery: synthesizeFKSubquery(parentTableName, pairs, fromSchema),
	};

	// MATCH SIMPLE (SQL default): FK is satisfied when any referencing column is NULL.
	// Wrap EXISTS with OR-chained IS NULL guards to skip the subquery in that case.
	const parentFound: AST.Expression = admitOwnParent
		? { type: 'binary', operator: 'OR', left: ownParentExpr(parentColumns, childColumns, qualifier), right: existsExpr } as AST.BinaryExpr
		: existsExpr;
	return orChainNullGuards(childColumns, qualifier, parentFound);
}

/**
 * The row is its own parent: `<q>.<ref_i> IS NOT NULL AND … AND <q>.<ref_i> = <q>.<child_i> …`.
 *
 * Each equality has the operands of the EXISTS lookup's, so the two agree on collation and
 * type. The IS NOT NULL terms keep the result two-valued: a referenced UNIQUE column may be
 * NULL, and a check that evaluates to NULL passes, which would admit a row with no parent.
 */
function ownParentExpr(parentColumns: readonly string[], childColumns: readonly string[], qualifier: 'NEW' | 'OLD'): AST.Expression {
	const present = parentColumns.map((parentCol): AST.Expression => ({
		type: 'unary',
		operator: 'IS NOT NULL',
		expr: { type: 'column', name: parentCol, table: qualifier } as AST.ColumnExpr,
	} as AST.UnaryExpr));
	const equal = childColumns.map((childCol, i) => columnPairEquality({
		leftTable: qualifier,
		leftCol: parentColumns[i],
		rightTable: qualifier,
		rightCol: childCol,
	}));
	return andChain([...present, ...equal]);
}

/** `<q>.<c1> IS NULL OR … OR <q>.<cn> IS NULL OR <terminal>` — the MATCH SIMPLE guard chain. */
function orChainNullGuards(childColumns: readonly string[], qualifier: 'NEW' | 'OLD', terminal: AST.Expression): AST.Expression {
	const nullGuards: AST.UnaryExpr[] = childColumns.map((childCol) => ({
		type: 'unary',
		operator: 'IS NULL',
		expr: { type: 'column', name: childCol, table: qualifier } as AST.ColumnExpr,
	}));
	return nullGuards.reduceRight<AST.Expression>(
		(acc, guard) => ({ type: 'binary', operator: 'OR', left: guard, right: acc } as AST.BinaryExpr),
		terminal,
	);
}

/**
 * The child-side check for a FK whose parent table does not exist:
 *
 *   NEW.<child1> IS NULL OR … OR NEW.<childn> IS NULL OR 0
 *
 * MATCH SIMPLE still admits a row with any NULL FK column; every other row has no
 * parent to match and fails. Pair it with {@link fkAbsentParentViolationMessage} —
 * the expression is engine-synthesized, so quoting it back names nothing the user
 * wrote. Shared by the physical builder and the lens FK collector (which passes
 * basis-rewritten child column names).
 */
export function synthesizeFKAbsentParentExpr(childColumns: readonly string[]): AST.Expression {
	return orChainNullGuards(childColumns, 'NEW', { type: 'literal', value: 0 } as AST.LiteralExpr);
}

/** The failure text for {@link synthesizeFKAbsentParentExpr}: names the missing table, schema-qualified. */
export function fkAbsentParentViolationMessage(constraintName: string, parentQualified: string): string {
	return `CHECK constraint failed: ${constraintName} — ${foreignKeyMissingParentReason(parentQualified)}`;
}

/**
 * Assembles the parent-side FK non-existence expression:
 *
 *   not exists (select 1 from [<schema>.]<child> where <child>.<childCol_i> = <q>.<parentCol_i> …)
 *
 * The dual of {@link synthesizeFKExistsExpr}: the physical parent-side RESTRICT
 * check passes the child table's own column names and the parent's referenced
 * column names off the `TableSchema`s (no `fromSchema`); the lens parent-side
 * collector passes the logical child column names, the parent's referenced
 * columns rewritten to basis terms, and the logical child schema as `fromSchema`
 * so the child relation resolves to the registered logical view regardless of the
 * basis search path the routed constraint is built under. Shared so the
 * `NOT EXISTS` synthesis lives in exactly one place.
 */
export function synthesizeFKNotExistsExpr(
	childTableName: string,
	childColumns: readonly string[],
	parentColumns: readonly string[],
	qualifier: 'NEW' | 'OLD',
	fromSchema?: string,
): AST.UnaryExpr {
	const pairs = childColumns.map((childCol, i) => ({
		leftTable: childTableName,
		leftCol: childCol,
		rightTable: qualifier,
		rightCol: parentColumns[i],
	}));

	return {
		type: 'unary',
		operator: 'NOT',
		expr: {
			type: 'exists',
			subquery: synthesizeFKSubquery(childTableName, pairs, fromSchema),
		} as AST.ExistsExpr,
	};
}

/**
 * Synthesizes an EXISTS(...) AST expression that checks whether a matching row
 * exists in the parent table for the given FK columns.
 *
 * Generates: EXISTS(SELECT 1 FROM parent WHERE parent.col1 = NEW.fk1 AND parent.col2 = NEW.fk2)
 */
function synthesizeExistsCheck(
	fk: ForeignKeyConstraintSchema,
	childTable: TableSchema,
	parentTable: TableSchema,
	parentColIndices: number[],
	qualifier: 'new' | 'old',
	admitOwnParent: boolean,
): AST.Expression {
	const parentColumns = parentColIndices.map(i => parentTable.columns[i].name);
	const childColumns = fk.columns.map(childColIdx => childTable.columns[childColIdx].name);
	// Thread the parent's own schema so the synthesized `from <parent>` resolves to
	// the correct table even when the parent lives in a different schema than the
	// child (a no-op for the same-schema case — the search path already resolves it).
	return synthesizeFKExistsExpr(
		parentTable.name,
		parentColumns,
		childColumns,
		qualifier.toUpperCase() as 'NEW' | 'OLD',
		parentTable.schemaName,
		admitOwnParent,
	);
}

function isSameTable(a: TableSchema, b: TableSchema): boolean {
	return a.schemaName.toLowerCase() === b.schemaName.toLowerCase()
		&& a.name.toLowerCase() === b.name.toLowerCase();
}

/**
 * When a self-referencing FK is judged under the INSERT's OR clause; undefined for the
 * ordinary deferral of ABORT. See {@link SelfReference}.
 */
function selfReferenceTiming(onConflict: ConflictResolution | undefined): SelfReference['judged'] | undefined {
	switch (onConflict) {
		case ConflictResolution.REPLACE:
			return 'commit';
		case ConflictResolution.IGNORE:
		case ConflictResolution.FAIL:
		case ConflictResolution.ROLLBACK:
			return 'retry';
		default:
			return undefined;
	}
}

/**
 * Synthesizes a NOT EXISTS(...) AST expression that checks no child rows
 * reference the old parent values.
 *
 * Generates: NOT EXISTS(SELECT 1 FROM child WHERE child.fk1 = OLD.pk1 AND ...)
 */
function synthesizeNotExistsCheck(
	fk: ForeignKeyConstraintSchema,
	childTable: TableSchema,
	parentTable: TableSchema,
	parentColIndices: number[],
): AST.UnaryExpr {
	const childColumns = fk.columns.map(childColIdx => childTable.columns[childColIdx].name);
	const parentColumns = parentColIndices.map(idx => parentTable.columns[idx].name);
	// Physical path: child/parent names off the `TableSchema`s. Thread the child's
	// own schema as `fromSchema` so the synthesized `from <child>` resolves correctly
	// when the child lives in a different schema than the parent (a no-op same-schema).
	return synthesizeFKNotExistsExpr(childTable.name, childColumns, parentColumns, 'OLD', childTable.schemaName);
}

/**
 * Builds child-side FK constraint checks (for INSERT/UPDATE on the referencing table).
 * For each FK, generates an EXISTS check ensuring the parent row exists.
 *
 * `assignedColumns`, given for an UPDATE, skips a FK none of whose columns the statement
 * assigns: its values are the ones last written, already checked (or queued) then, and
 * the parent side's actions cover the parent going away (docs/sql-constraints.md § 7.6).
 *
 * `onConflict` is an INSERT's OR clause, which decides when a FK of the table to itself is
 * judged ({@link ConstraintCheck.selfReference}).
 */
export function buildChildSideFKChecks(
	ctx: PlanningContext,
	tableSchema: TableSchema,
	operation: RowOpFlag,
	oldAttributes: Attribute[],
	newAttributes: Attribute[],
	contextAttributes: ReadonlyArray<MutationContextAttribute> = [],
	assignedColumns?: ReadonlySet<number>,
	onConflict?: ConflictResolution,
): ConstraintCheck[] {
	if (!tableSchema.foreignKeys || tableSchema.foreignKeys.length === 0) return [];
	// Child-side only applies to INSERT and UPDATE
	if (operation !== RowOpFlag.INSERT && operation !== RowOpFlag.UPDATE) return [];

	const checks: ConstraintCheck[] = [];

	// Bare column names a mutation context variable claims — the unqualified form is
	// left to the context variable (WITH CONTEXT precedence, as in buildConstraintChecks).
	const shadowedByContext = mutationContextVarNames(contextAttributes);

	for (const fk of tableSchema.foreignKeys) {
		if (assignedColumns && !fk.columns.some(column => assignedColumns.has(column))) continue;
		// Resolve parent table. If absent, MATCH SIMPLE still allows the row when any
		// FK column is NULL — but otherwise no parent row can match, so the check must
		// fail. Build a null-guard chain terminated by a falsy literal in that case.
		const parentSchema = ctx.schemaManager.findTable(
			fk.referencedTable,
			fk.referencedSchema,
		);

		const constraintName = fk.name ?? `_fk_${tableSchema.name}`;
		let selfReference: SelfReference | undefined;

		let existsExpr: AST.Expression;
		// Set only for the absent-parent fallback: the null-guard chain is engine-
		// synthesized, so quoting it back as the failure hint tells the user nothing
		// about WHY the row was rejected. Name the table that is missing instead.
		let violationMessage: string | undefined;
		if (!parentSchema) {
			const parentQualified = `${fk.referencedSchema ?? tableSchema.schemaName}.${fk.referencedTable}`;
			log(`FK '${fk.name}': parent table '${parentQualified}' not found; emitting null-guards-only check`);
			existsExpr = synthesizeFKAbsentParentExpr(fk.columns.map(childColIdx => tableSchema.columns[childColIdx].name));
			// An unqualified parent name binds to the CHILD's own schema
			// (docs/sql-constraints.md §7.6), so naming the schema is what makes a cross-schema mistake
			// visible: the fix is to qualify the parent.
			violationMessage = fkAbsentParentViolationMessage(constraintName, parentQualified);
		} else {
			// A count mismatch means the FK cannot be checked at all — raise rather
			// than skip, so an unenforceable constraint never looks enforced.
			const parentColIndices = resolveReferencedColumnsForEnforcement(fk, parentSchema, tableSchema);
			const judged = isSameTable(parentSchema, tableSchema) ? selfReferenceTiming(onConflict) : undefined;
			if (judged) selfReference = { judged, childColumns: fk.columns, parentColumns: parentColIndices };

			// Synthesize EXISTS(SELECT 1 FROM parent WHERE parent.ref = NEW.fk). Only a check
			// judged before its row is written admits the row as its own parent: at commit the
			// lookup finds the row, and the queued values may be stale (a later UPDATE of the key).
			existsExpr = synthesizeExistsCheck(fk, tableSchema, parentSchema, parentColIndices, 'new', judged === 'retry');
		}

		// Build as a RowConstraintSchema so it integrates with existing infrastructure
		const syntheticConstraint: RowConstraintSchema = {
			name: constraintName,
			expr: existsExpr,
			operations: (RowOpFlag.INSERT | RowOpFlag.UPDATE) as RowOpMask,
			deferrable: true,
			initiallyDeferred: true,
		};

		// Build the expression using a scope with OLD/NEW column access
		const constraintScope = new RegisteredScope(ctx.scope);

		// Register mutation context variables FIRST (so they shadow column names)
		registerMutationContextSymbols(constraintScope, contextAttributes);

		// Register column symbols
		tableSchema.columns.forEach((tableColumn, tableColIndex) => {
			const colNameLower = tableColumn.name.toLowerCase();

			const newAttr = newAttributes[tableColIndex];
			if (newAttr) {
				// Carry the column's declared collation so a FK comparison over a
				// collated child column resolves the same collation a read-path
				// query would (mirrors the CHECK constraint scope).
				const newColumnType = columnSchemaToScalarType(tableColumn);

				constraintScope.registerSymbol(`new.${colNameLower}`, (exp, s) =>
					new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttr.id, tableColIndex));

				if ((operation === RowOpFlag.INSERT || operation === RowOpFlag.UPDATE) && !shadowedByContext.has(colNameLower)) {
					constraintScope.registerSymbol(colNameLower, (exp, s) =>
						new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttr.id, tableColIndex));
				}
			}

			const oldAttr = oldAttributes[tableColIndex];
			if (oldAttr) {
				const oldColumnType = columnSchemaToScalarType(tableColumn, { nullable: true });

				constraintScope.registerSymbol(`old.${colNameLower}`, (exp, s) =>
					new ColumnReferenceNode(s, exp as AST.ColumnExpr, oldColumnType, oldAttr.id, tableColIndex));
			}
		});

		const originalCurrentSchema = ctx.schemaManager.getCurrentSchemaName();
		const needsSchemaSwitch = tableSchema.schemaName !== originalCurrentSchema;
		if (needsSchemaSwitch) ctx.schemaManager.setCurrentSchema(tableSchema.schemaName);

		try {
			// Search path already narrowed to the table's own schema by
			// `schemaAuthoredContext` — see the note in `buildConstraintChecks`.
			const constraintCtx = { ...ctx, scope: constraintScope };

			const expression = buildExpression(constraintCtx, existsExpr) as ScalarPlanNode;

			checks.push({
				constraint: syntheticConstraint,
				expression,
				deferrable: true,
				initiallyDeferred: true,
				needsDeferred: true,
				kind: 'fk-child',
				violationMessage,
				selfReference,
			});
		} finally {
			if (needsSchemaSwitch) ctx.schemaManager.setCurrentSchema(originalCurrentSchema);
		}
	}

	return checks;
}

/**
 * Builds parent-side FK constraint checks (for DELETE/UPDATE on the referenced table).
 * For each FK that references this table, generates a NOT EXISTS check for RESTRICT/NO ACTION.
 */
export function buildParentSideFKChecks(
	ctx: PlanningContext,
	tableSchema: TableSchema,
	operation: RowOpFlag,
	oldAttributes: Attribute[],
	newAttributes: Attribute[],
	contextAttributes: ReadonlyArray<MutationContextAttribute> = [],
): ConstraintCheck[] {
	// Parent-side only applies to DELETE and UPDATE
	if (operation !== RowOpFlag.DELETE && operation !== RowOpFlag.UPDATE) return [];

	const checks: ConstraintCheck[] = [];

	// Bare column names a mutation context variable claims (see buildChildSideFKChecks).
	const shadowedByContext = mutationContextVarNames(contextAttributes);

	// Basis RESTRICT FKs a divergent non-RESTRICT logical FK overrides — their immediate
	// plan-time NOT EXISTS is suppressed so the parent write a logical cascade must
	// complete is not rejected. Cheap-empty when no lens slot is backed by `tableSchema`.
	const suppressed = basisFksOverriddenByDivergentLensFk(
		tableSchema,
		operation === RowOpFlag.DELETE ? 'delete' : 'update',
		ctx.schemaManager,
	);

	// The reverse FK index is keyed on the referenced schema.table, so the two discovery
	// filters (referencedTable / targetSchema match) are satisfied by the lookup and drop
	// out; only RESTRICT FKs generate a parent-side check (the per-FK body is unchanged).
	for (const { childTable, fk } of ctx.schemaManager.getReferencingForeignKeys(tableSchema.schemaName, tableSchema.name)) {
		const action = operation === RowOpFlag.DELETE ? fk.onDelete : fk.onUpdate;

		// Only RESTRICT generates parent-side checks. CASCADE, SET NULL,
		// and SET DEFAULT are handled by cascading actions in
		// runtime/foreign-key-actions.
		if (action !== 'restrict') continue;

		// Suppressed: a divergent non-RESTRICT logical FK over the same columns
		// replaces this basis RESTRICT (the logical cascade must complete, not be
		// rejected by the immediate plan-time NOT EXISTS).
		if (suppressed.has(fk)) continue;

		// A count mismatch means this inbound FK cannot be checked — raise rather
		// than skip, so RESTRICT never silently stops rejecting.
		const parentColIndices = resolveReferencedColumnsForEnforcement(fk, tableSchema, childTable);

		// For UPDATE, the runtime skips this check when none of `parentColIndices`
		// changed to a different key for the FK (see runtime/row-constraints.ts —
		// a NOCASE-equal re-key is unchanged; `referencedKeyColumns` below).

		// Synthesize NOT EXISTS(SELECT 1 FROM child WHERE child.fk = OLD.pk)
		const notExistsExpr = synthesizeNotExistsCheck(fk, childTable, tableSchema, parentColIndices);

		const isRestrict = action === 'restrict';
		const syntheticConstraint: RowConstraintSchema = {
			name: fk.name ?? `_fk_parent_${childTable.name}_${tableSchema.name}`,
			expr: notExistsExpr,
			operations: (RowOpFlag.DELETE | RowOpFlag.UPDATE) as RowOpMask,
			deferrable: !isRestrict, // RESTRICT is immediate
			initiallyDeferred: !isRestrict,
		};

		// Build scope with OLD/NEW column access
		const constraintScope = new RegisteredScope(ctx.scope);

		// Register mutation context variables FIRST (so they shadow column names)
		registerMutationContextSymbols(constraintScope, contextAttributes);

		tableSchema.columns.forEach((tableColumn, tableColIndex) => {
			const colNameLower = tableColumn.name.toLowerCase();

			const oldAttr = oldAttributes[tableColIndex];
			if (oldAttr) {
				// OLD is a stored parent row, typed as a read of it (an unverified NOT NULL may hold NULL).
				const oldColumnType = tableColumnReadType(tableSchema, tableColIndex);

				constraintScope.registerSymbol(`old.${colNameLower}`, (exp, s) =>
					new ColumnReferenceNode(s, exp as AST.ColumnExpr, oldColumnType, oldAttr.id, tableColIndex));

				// For DELETE, unqualified defaults to OLD
				if (operation === RowOpFlag.DELETE && !shadowedByContext.has(colNameLower)) {
					constraintScope.registerSymbol(colNameLower, (exp, s) =>
						new ColumnReferenceNode(s, exp as AST.ColumnExpr, oldColumnType, oldAttr.id, tableColIndex));
				}
			}

			const newAttr = newAttributes[tableColIndex];
			if (newAttr) {
				const newColumnType = columnSchemaToScalarType(tableColumn, { nullable: true });

				constraintScope.registerSymbol(`new.${colNameLower}`, (exp, s) =>
					new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttr.id, tableColIndex));

				if (operation === RowOpFlag.UPDATE && !shadowedByContext.has(colNameLower)) {
					constraintScope.registerSymbol(colNameLower, (exp, s) =>
						new ColumnReferenceNode(s, exp as AST.ColumnExpr, newColumnType, newAttr.id, tableColIndex));
				}
			}
		});

		const originalCurrentSchema = ctx.schemaManager.getCurrentSchemaName();
		const needsSchemaSwitch = tableSchema.schemaName !== originalCurrentSchema;
		if (needsSchemaSwitch) ctx.schemaManager.setCurrentSchema(tableSchema.schemaName);

		try {
			// Search path already narrowed to the table's own schema by
			// `schemaAuthoredContext` — see the note in `buildConstraintChecks`.
			const constraintCtx = { ...ctx, scope: constraintScope };

			const expression = buildExpression(constraintCtx, notExistsExpr) as ScalarPlanNode;

			checks.push({
				constraint: syntheticConstraint,
				expression,
				deferrable: !isRestrict,
				initiallyDeferred: !isRestrict,
				needsDeferred: !isRestrict, // RESTRICT must be immediate, not deferred
				kind: 'fk-parent',
				referencedKeyColumns: parentColIndices.map((index, i) => ({
					index,
					keyEquality: foreignKeyColumnComparison(childTable.columns[fk.columns[i]], tableSchema.columns[index]).keyEquality,
				})),
			});
		} finally {
			if (needsSchemaSwitch) ctx.schemaManager.setCurrentSchema(originalCurrentSchema);
		}
	}

	return checks;
}

/**
 * One inbound RESTRICT FK eligible for statement-end batched enforcement —
 * discovery output of {@link getBatchableRestrictFks}, consumed by the runtime
 * batch machinery (`runtime/fk-statement-batch.ts`).
 */
export interface BatchableRestrictFk {
	readonly childTable: TableSchema;
	readonly fk: ForeignKeyConstraintSchema;
	/** Referenced-column indices into the PARENT table's row, aligned with `fk.columns`. */
	readonly parentColIndices: number[];
}

/**
 * Whether a statement under `onConflict` may move parent-side foreign-key work to the end
 * of the statement. Default/ABORT and ROLLBACK undo every row on any failure, so work done
 * once at the end reaches the same outcome as work done per row. FAIL and IGNORE have
 * per-row keep/skip semantics an end-of-statement step cannot honor, and REPLACE resolves
 * per row. Shared by the RESTRICT gate below and the action gate
 * (`getBatchableFkActions`, runtime/fk-statement-batch.ts).
 */
export function conflictAdmitsStatementEndFkWork(onConflict: ConflictResolution | undefined): boolean {
	return onConflict === undefined
		|| onConflict === ConflictResolution.ABORT
		|| onConflict === ConflictResolution.ROLLBACK;
}

/**
 * Batchability gate for parent-side RESTRICT enforcement on a DELETE/UPDATE
 * against `tableSchema`. When the statement shape is provably equivalent under
 * statement-end checking, the per-row parent-side `NOT EXISTS` plan checks AND
 * the per-row runtime RESTRICT pre-walk are both replaced by ONE batched probe
 * per inbound FK at end of statement (see `flushParentRestrictBatch`). Shared
 * by the plan builders (delete.ts / update.ts) and the runtime DML executor so
 * the two sides cannot disagree on the route.
 *
 * Returns the inbound RESTRICT FKs to batch (possibly empty — nothing
 * references this table), or `undefined` when the statement must keep the
 * existing per-row machinery:
 *
 * - lens-routed write: logical FK duals / divergent-FK suppression are per-row;
 * - statement conflict resolution other than default/ABORT/ROLLBACK: FAIL and
 *   IGNORE have per-row keep/skip semantics a statement-end check cannot honor,
 *   REPLACE resolves per row;
 * - any inbound FK whose op-appropriate action is not `'restrict'`: the per-row
 *   transitive pre-walk must interleave with cascade execution, and a cascade
 *   could delete a RESTRICT child's rows mid-statement;
 * - any self-referential inbound FK (child table === parent table): its check
 *   outcome depends on which rows the same statement has already deleted.
 *
 * An inbound FK whose referenced-column resolution is malformed (column-count
 * mismatch) RAISES here, matching the per-row builders — the batch replaces
 * both per-row probes, so skipping it would leave the FK unenforced on this
 * route only. That raise is why the `foreign_keys` pragma is checked HERE rather
 * than left to callers: with enforcement off nothing is checked on either route,
 * so a malformed inbound FK must not fail the statement either. Taking `db`
 * (not a bare `SchemaManager`) is what makes that unforgettable — the runtime
 * DML executor calls this gate on every DELETE/UPDATE and has no other pragma
 * check before it.
 *
 * NOTE: the trust-the-origin RESTRICT suppression (`db._isFkRestrictSuppressed()`,
 * re-checked in `flushParentRestrictBatch`) is deliberately NOT part of the gate —
 * suppression means the origin already enforced this FK, and a malformed FK is a
 * malformed declaration on both ends. If an apply-path write ever needs to survive
 * a receiver-only malformed FK, this is the site to widen.
 */
export function getBatchableRestrictFks(
	db: Database,
	tableSchema: TableSchema,
	operation: 'delete' | 'update',
	onConflict: ConflictResolution | undefined,
	lensRouted: boolean,
): BatchableRestrictFk[] | undefined {
	if (!db.options.getBooleanOption('foreign_keys')) return undefined;
	if (lensRouted) return undefined;
	if (!conflictAdmitsStatementEndFkWork(onConflict)) return undefined;

	const batchable: BatchableRestrictFk[] = [];
	for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys(tableSchema.schemaName, tableSchema.name)) {
		const action = operation === 'delete' ? fk.onDelete : fk.onUpdate;
		if (action !== 'restrict') return undefined;
		if (isSameTable(childTable, tableSchema)) return undefined;
		// Raises on a column-count mismatch, exactly as the per-row builders do —
		// the batch is the ONLY enforcement on this route (the per-row parent-side
		// checks are not built when batching applies), so it must not skip.
		const parentColIndices = resolveReferencedColumnsForEnforcement(fk, tableSchema, childTable);
		batchable.push({ childTable, fk, parentColIndices });
	}
	return batchable;
}
