import type { ConstraintCheck, ReferencedKeyColumn, SelfReferenceTiming } from '../planner/nodes/constraint-check-node.js';
import type { RuntimeContext } from './types.js';
import type { Row, SqlValue, OutputValue } from '../common/types.js';
import { ConstraintError, constraintErrorForAction } from '../common/errors.js';
import type { RowConstraintSchema, TableSchema } from '../schema/table.js';
import type { RowDescriptor } from '../planner/nodes/plan-node.js';
import { RowOpFlag } from '../schema/table.js';
import { ConflictResolution, resolveConflictAction } from '../common/constants.js';
import { expressionToString } from '../emit/ast-stringify.js';
import { isTruthy } from '../util/comparison.js';
import { referencedKeyValueChanged } from './fk-column-match.js';
import { newSectionRowIdentity, type DeferredRowIdentity } from './deferred-constraint-queue.js';

/**
 * Row validation shared by every site that must enforce a table's CHECK / NOT NULL /
 * synthesized FK-existence constraints against one flat OLD|NEW row.
 *
 * Two callers today:
 * - `emit/constraint-check.ts` — the `ConstraintCheckNode` in a DML plan, which is
 *   where ordinary INSERT / UPDATE / DELETE rows are validated;
 * - `emit/dml-executor.ts` — the `on conflict … do update` arm, which composes the
 *   row it writes *inside* the executor and so can never reach that node.
 *
 * Nothing here knows about plan nodes: the two row-shape facts the algorithm needs
 * are passed as a {@link RowConstraintScope}.
 */

/** The row-shape facts the evaluator needs, independent of which plan node supplied them. */
export interface RowConstraintScope {
	operation: RowOpFlag;
	/** True when the flat row carries a NEW section (false for a DELETE-shaped set). */
	hasNewSection: boolean;
}

export interface ConstraintMetadataEntry {
	schema: RowConstraintSchema;
	flatRowDescriptor: RowDescriptor;
	evaluator: (ctx: RuntimeContext) => OutputValue;
	constraintName: string;
	constraintExpr: string; // Stringified constraint expression
	shouldDefer: boolean;
	baseTable: string;
	contextDescriptor?: RowDescriptor; // Mutation context row descriptor
	kind: 'check' | 'fk-child' | 'fk-parent';
	/** For 'fk-parent' UPDATE checks: the parent-table columns the FK references. */
	referencedKeyColumns?: ReadonlyArray<ReferencedKeyColumn>;
	/** Verbatim violation text carried from a synthesized {@link ConstraintCheck}
	 *  (see {@link constraintViolationMessage}). */
	violationMessage?: string;
	/** Carried from {@link ConstraintCheck.messageValued}: the expression yields NULL when
	 *  satisfied and the violation message when violated (see {@link constraintFailed}). */
	messageValued?: boolean;
	/** Carried from {@link ConstraintCheck.commitOnly}: deferred under every conflict action. */
	commitOnly: boolean;
	/** Carried from {@link ConstraintCheck.selfReference}. */
	selfReference?: SelfReferenceTiming;
}

export interface NotNullDefaultRuntime {
	columnIndex: number;
	evaluator: (ctx: RuntimeContext) => OutputValue;
	/**
	 * Converts the substituted value before it is written into the (already-converted)
	 * NEW section — the substitution injects a value AFTER the DML emitters' conversion
	 * pass, so it takes that pass's decision from the same helper
	 * ({@link import('../types/validation.js').buildCellCoercion}): convert unless the
	 * DEFAULT expression's static type IS the column's type AND the value already
	 * inhabits it. Unset only when there is provably nothing to do.
	 */
	coerce?: (value: SqlValue) => SqlValue;
}

/**
 * Result of evaluating constraints for a single row.
 *
 * - skip=true → caller should drop this row (IGNORE resolution)
 * - hold=true → the row's only failures are parents missing from its own table; a later
 *   row may supply them, so the caller should judge it again. Only given when asked for
 *   (`mayHold` of {@link evaluateRowConstraints}).
 * - replacedRow → caller should use this row instead of the input (REPLACE
 *   substituted a DEFAULT for a NOT NULL violation)
 */
export interface RowConstraintResult {
	skip: boolean;
	hold?: boolean;
	replacedRow?: Row;
}

/**
 * The violation message for a failing constraint — single source of truth for the
 * immediate (row-time) and deferred (commit-time) paths, which must report a row
 * identically no matter when the check happened to run.
 *
 * Engine-level CHECK and synthesized FK existence checks share the
 * "CHECK constraint failed" prefix for backward compatibility with existing
 * assertions; downstream consumers identify FK by name. The expression text is
 * appended as a hint only when short enough to stay readable.
 *
 * A synthesized check may override the whole text via `violationMessage` — the
 * expression hint is engine-authored there, so quoting it back at the user
 * explains nothing (see the absent-parent branch of `buildChildSideFKChecks`).
 * Overrides keep the shared prefix themselves.
 *
 * A **message-valued** constraint (see {@link ConstraintMetadataEntry.messageValued})
 * computed its own message as its evaluation result — `value` is that result,
 * reported verbatim. The synthesizer bakes the per-rule text (each carrying the
 * appropriate class prefix) into the expression, so nothing is derived here.
 */
function constraintViolationMessage(metadata: ConstraintMetadataEntry, value?: SqlValue): string {
	if (metadata.messageValued && value !== null && value !== undefined) return String(value);
	if (metadata.violationMessage) return metadata.violationMessage;
	const exprHint = metadata.constraintExpr.length <= 60 ? ` (${metadata.constraintExpr})` : '';
	return `CHECK constraint failed: ${metadata.constraintName}${exprHint}`;
}

/**
 * Whether an evaluated constraint value is a violation. An ordinary CHECK
 * passes if truthy or NULL (shared isTruthy semantics); a message-valued
 * constraint inverts the test — it evaluates to NULL when satisfied and to the
 * (non-NULL) violation message when violated.
 */
function constraintFailed(metadata: ConstraintMetadataEntry, result: SqlValue): boolean {
	return metadata.messageValued
		? result !== null && result !== undefined
		: result !== null && !isTruthy(result);
}

/**
 * Violation label for a CHECK stored with no name. Every engine path names an unnamed CHECK
 * (`_check_<col>`, or `_check_<n>` from its list position — the same spelling this produces),
 * so this is reached only for a `TableSchema` a module built by hand.
 */
function generateDefaultConstraintName(tableSchema: TableSchema, constraint: RowConstraintSchema): string {
	// Find the index of this constraint in the original array to get the correct constraint number
	const originalIndex = tableSchema.checkConstraints.findIndex((c: RowConstraintSchema) => c === constraint);
	return `_check_${originalIndex >= 0 ? originalIndex : 'unknown'}`;
}

/**
 * Build the per-check metadata the evaluator reads, once at emit time.
 *
 * `evaluators` are the emitted instructions' own `run` functions, index-aligned
 * with `checks`; they are the fallback the evaluator uses when the scheduler did
 * not supply a resolved function for that position.
 */
export function buildConstraintMetadata(
	checks: readonly ConstraintCheck[],
	tableSchema: TableSchema,
	flatRowDescriptor: RowDescriptor,
	contextDescriptor: RowDescriptor | undefined,
	evaluators: ReadonlyArray<(ctx: RuntimeContext) => OutputValue>,
): ConstraintMetadataEntry[] {
	return checks.map((check, idx) => ({
		schema: check.constraint,
		flatRowDescriptor,
		evaluator: evaluators[idx],
		constraintName: check.constraint.name ?? generateDefaultConstraintName(tableSchema, check.constraint),
		constraintExpr: expressionToString(check.constraint.expr),
		shouldDefer: Boolean(check.deferrable || check.initiallyDeferred || check.needsDeferred),
		baseTable: `${tableSchema.schemaName}.${tableSchema.name}`,
		contextDescriptor,
		kind: check.kind ?? 'check',
		referencedKeyColumns: check.referencedKeyColumns,
		violationMessage: check.violationMessage,
		messageValued: check.messageValued,
		commitOnly: check.commitOnly !== undefined,
		selfReference: check.selfReference,
	}));
}

/**
 * Validate one flat OLD|NEW row against the table's NOT NULL columns and the
 * pre-built CHECK / FK-existence checks.
 *
 * The caller must already have bound the row (composed with the mutation-context
 * row when present) into the runtime context — the check expressions resolve
 * their column references through it.
 *
 * `showRow` is invoked with the row as finally substituted, so a caller whose
 * binding is a lazy getter can swap what the CHECK / FK expressions read after a
 * REPLACE NOT NULL DEFAULT substitution.
 *
 * `mayHold` lets a row whose parent is missing from its own table come back as `hold`
 * instead of being skipped or raised (see {@link ConstraintCheck.selfReference}).
 */
export async function evaluateRowConstraints(
	rctx: RuntimeContext,
	scope: RowConstraintScope,
	tableSchema: TableSchema,
	flatRow: Row,
	metadata: ConstraintMetadataEntry[],
	evaluators: Array<(ctx: RuntimeContext) => OutputValue>,
	stmtOR: ConflictResolution | undefined,
	notNullDefaults: NotNullDefaultRuntime[],
	contextRow: Row | undefined,
	showRow: (row: Row) => void,
	mayHold = false,
): Promise<RowConstraintResult> {
	// The row arrives with its NEW section already converted to declared column
	// types (the DML emitters convert up front, driven by static types), so both
	// passes read declared-form values. NOT NULL runs first: under OR REPLACE it
	// may substitute a column's DEFAULT (converting that one injected value —
	// see NotNullDefaultRuntime.coerceColumn), and CHECK / FK then read the row
	// AS FINALLY SUBSTITUTED, which is also what flows on downstream.
	let row = flatRow;
	const nnResult = await checkNotNullConstraints(rctx, scope, tableSchema, row, stmtOR, notNullDefaults);
	if (nnResult.skip) return { skip: true };
	if (nnResult.replacedRow) row = nnResult.replacedRow;

	showRow(row);

	// CHECK constraints (and synthetic FK existence checks built as RowConstraintSchema).
	const ckResult = await checkCheckConstraints(rctx, scope, tableSchema, metadata, evaluators, stmtOR, row, contextRow, mayHold);
	if (ckResult.skip || ckResult.hold) return ckResult;

	return { skip: false, replacedRow: nnResult.replacedRow };
}

async function checkNotNullConstraints(
	rctx: RuntimeContext,
	scope: RowConstraintScope,
	tableSchema: TableSchema,
	flatRow: Row,
	stmtOR: ConflictResolution | undefined,
	notNullDefaults: NotNullDefaultRuntime[],
): Promise<RowConstraintResult> {
	if (scope.operation === RowOpFlag.DELETE) {
		return { skip: false };
	}

	if (!scope.hasNewSection) {
		return { skip: false };
	}

	const numCols = tableSchema.columns.length;
	let mutableRow: Row | undefined;

	// NOT NULL attribution: report the FIRST NOT-NULL column (in declaration
	// order) whose effective NEW value is NULL, naming that column itself —
	// independent of which column any DEFAULT references. A NULL sibling named by
	// another column's `new.<col>` DEFAULT violates its OWN NOT NULL and is
	// reported on its own merits, never threaded into the defaulted column's
	// message. (See test/logic/03.4-defaults.sqllogic, the NOT NULL default section.)
	for (let i = 0; i < numCols; i++) {
		const column = tableSchema.columns[i];
		if (!column.notNull) continue;

		const newValueIndex = numCols + i; // NEW section: n..2n-1
		const value = (mutableRow ?? flatRow)[newValueIndex];
		if (value !== null && value !== undefined) continue;

		const action = resolveConflictAction(stmtOR, column.defaultConflict);
		const message = `NOT NULL constraint failed: ${tableSchema.name}.${column.name}`;

		if (action === ConflictResolution.IGNORE) {
			return { skip: true };
		}

		if (action === ConflictResolution.REPLACE) {
			// Try to substitute the column's DEFAULT.
			const defaultEntry = notNullDefaults.find(d => d.columnIndex === i);
			if (!defaultEntry) {
				// No DEFAULT available — REPLACE cannot recover.
				throw new ConstraintError(message);
			}
			let defaultValue = await defaultEntry.evaluator(rctx) as SqlValue;
			if (defaultValue === null || defaultValue === undefined) {
				// DEFAULT itself is NULL — substitution does not satisfy NOT NULL.
				throw new ConstraintError(message);
			}
			if (defaultEntry.coerce) {
				// The substituted value is injected AFTER the emitters' conversion
				// pass, so convert it here by the same rule. Conversion itself can
				// produce NULL (JSON's text 'null'), which still violates NOT NULL.
				defaultValue = defaultEntry.coerce(defaultValue);
				if (defaultValue === null) {
					throw new ConstraintError(message);
				}
			}
			if (!mutableRow) mutableRow = [...flatRow] as Row;
			mutableRow[newValueIndex] = defaultValue;
			continue;
		}

		// ABORT / FAIL / ROLLBACK
		throw constraintErrorForAction(action, message);
	}

	return { skip: false, replacedRow: mutableRow };
}

/**
 * True when an UPDATE moves at least one of a parent-side FK check's referenced
 * columns to a different key for that FK. Both halves of the flat row are in stored
 * (declared) form — OLD from the scan, NEW converted by the DML emitter.
 */
function fkParentKeyChanged(
	rctx: RuntimeContext,
	referencedKeyColumns: ReadonlyArray<ReferencedKeyColumn>,
	numCols: number,
	flatRow: Row,
): boolean {
	const resolveCollation = rctx.db.getCollationResolver();
	return referencedKeyColumns.some(({ index, keyEquality }) => referencedKeyValueChanged(
		flatRow[index] as SqlValue,           // OLD section: 0..n-1
		flatRow[numCols + index] as SqlValue, // NEW section: n..2n-1
		keyEquality,
		resolveCollation,
	));
}

/**
 * The row an INSERT or UPDATE writes, so commit can judge its deferred checks against
 * that row as it then stands. Undefined for a DELETE: a DELETE-time check is about the
 * delete itself and always runs (docs/sql-constraints.md § 7.4.1).
 */
function writtenRowIdentity(scope: RowConstraintScope, tableSchema: TableSchema, baseTable: string, flatRow: Row): DeferredRowIdentity | undefined {
	if (scope.operation !== RowOpFlag.INSERT && scope.operation !== RowOpFlag.UPDATE) return undefined;
	const primaryKeyIndices = tableSchema.primaryKeyDefinition.map(column => column.index);
	return newSectionRowIdentity(baseTable, flatRow, tableSchema.columns.length, primaryKeyIndices);
}

async function checkCheckConstraints(
	rctx: RuntimeContext,
	scope: RowConstraintScope,
	tableSchema: TableSchema,
	constraintMetadata: ConstraintMetadataEntry[],
	evaluatorFunctions: Array<(ctx: RuntimeContext) => OutputValue>,
	stmtOR: ConflictResolution | undefined,
	flatRow: Row,
	contextRow: Row | undefined,
	mayHold: boolean,
): Promise<RowConstraintResult> {
	const queue = rctx.db.getDeferredConstraints();
	const queuedBefore = queue.lastQueuedSeq();
	let hold = false;
	// Computed on the first deferral only; most rows defer nothing.
	let rowIdentity: DeferredRowIdentity | undefined;
	for (let i = 0; i < constraintMetadata.length; i++) {
		const metadata = constraintMetadata[i];
		const evaluator = evaluatorFunctions[i] ?? metadata.evaluator;

		// Trust-the-origin apply path: the synthesized parent-side FK RESTRICT (NOT EXISTS)
		// check is the plan-time dual of the runtime RESTRICT pre-checks. While applying
		// external row changes the receiver skips it (the origin already enforced RESTRICT at
		// its own commit) - otherwise a cascade DML re-entering this executor under the apply
		// flag would throw here, wedging the sync stream. Only 'fk-parent' checks are gated;
		// user CHECKs and child-side FK existence checks are untouched.
		// (See database-external-changes.ts and runtime/foreign-key-actions.ts for the runtime dual.)
		if (metadata.kind === 'fk-parent' && rctx.db._isFkRestrictSuppressed()) continue;

		// Parent-side FK UPDATE: skip the NOT EXISTS subquery when none of the
		// referenced parent columns changed to a different key for the FK — the
		// same test the runtime RESTRICT / cascade sites apply.
		if (
			scope.operation === RowOpFlag.UPDATE &&
			metadata.kind === 'fk-parent' &&
			metadata.referencedKeyColumns &&
			!fkParentKeyChanged(rctx, metadata.referencedKeyColumns, tableSchema.columns.length, flatRow)
		) {
			continue;
		}

		// Resolve effective action up front; non-default actions (IGNORE/REPLACE/FAIL/ROLLBACK)
		// must be applied at row time, so they pull a deferrable check forward — right for a
		// check reading OTHER relations, which already hold their final state. A commit-only
		// check reads the relation this write lands in: at row time it cannot see the row
		// and would pass a violation, so it stays deferred whatever the action. So does a
		// foreign key to this same table under OR REPLACE.
		const effectiveAction = resolveConflictAction(stmtOR, metadata.schema.defaultConflict);
		const mustEvaluateNow = effectiveAction !== ConflictResolution.ABORT;

		if (metadata.shouldDefer && (metadata.commitOnly || metadata.selfReference === 'commit' || !mustEvaluateNow)) {
			const activeConnectionId = rctx.activeConnection?.connectionId;
			// Wrap so the deferred queue's evaluation at COMMIT throws the same
			// attributed message as the immediate path below, instead of the queue's
			// generic name-only fallback — matches the pattern derived-row-validator.ts
			// already uses for maintained tables. The wrapper always throws before
			// returning a failing value, so the queue's own generic message never fires
			// here (a message-valued pass IS NULL, which the queue treats as a pass).
			// Throwing is the whole of the deferred failure contract — no IGNORE/REPLACE
			// leg: an ABORT action reaches this branch, so does a commit-only check under
			// any action, and so does a self-referencing FK under OR REPLACE, which raises
			// a violation as ABORT does. A statement OR clause other than ABORT never meets
			// a commit-only check here (the INSERT builder refuses that statement —
			// `rejectConflictClauseForCommitOnlyChecks`), so any other non-ABORT action on
			// this path is a constraint-level `on conflict`, which then acts as ABORT.
			// The message is computed at evaluation time: a message-valued constraint's
			// message IS its evaluated value, unknowable before commit.
			const deferredEvaluator = async (dctx: RuntimeContext): Promise<SqlValue> => {
				const rawResult = evaluator(dctx);
				const result = (rawResult instanceof Promise ? await rawResult : rawResult) as SqlValue;
				if (constraintFailed(metadata, result)) {
					throw new ConstraintError(constraintViolationMessage(metadata, result));
				}
				return result ?? null;
			};
			rowIdentity ??= writtenRowIdentity(scope, tableSchema, metadata.baseTable, flatRow);
			rctx.db._queueDeferredConstraintRow(
				metadata.baseTable,
				metadata.constraintName,
				flatRow,
				metadata.flatRowDescriptor,
				deferredEvaluator,
				{ connectionId: activeConnectionId, contextRow, contextDescriptor: metadata.contextDescriptor, rowIdentity },
			);
			continue;
		}

		// Resolve without a per-row microtask hop (see runtime/async-util.ts).
		const rawResult = evaluator(rctx);
		const result = (rawResult instanceof Promise ? await rawResult : rawResult) as SqlValue;

		if (constraintFailed(metadata, result)) {
			// Keep judging: a check that fails for another reason decides the row now.
			if (mayHold && metadata.selfReference === 'retry') {
				hold = true;
				continue;
			}

			const baseMessage = constraintViolationMessage(metadata, result);

			if (effectiveAction === ConflictResolution.IGNORE) {
				// The row is dropped, so the checks deferred above for it go too.
				queue.withdrawRowChecks(metadata.baseTable, queuedBefore);
				return { skip: true };
			}

			// REPLACE raises as ABORT: it does not mask CHECK / FK violations.
			// (SQLite's OR REPLACE only relaxes UNIQUE/PK and NOT-NULL; CHECK still aborts.)
			throw constraintErrorForAction(effectiveAction, baseMessage);
		}
	}
	// Judging the row again queues its deferred checks again.
	if (hold) queue.withdrawRowChecks(constraintMetadata[0].baseTable, queuedBefore);
	return { skip: false, hold };
}
