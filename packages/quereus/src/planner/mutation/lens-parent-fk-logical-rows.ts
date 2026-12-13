import type * as AST from '../../parser/ast.js';
import type { PlanningContext } from '../planning-context.js';
import type { RelationalPlanNode } from '../nodes/plan-node.js';
import { isRelationalNode } from '../nodes/plan-node.js';
import type { LensSlot } from '../../schema/lens.js';
import type { SchemaManager } from '../../schema/manager.js';
import type { MutableViewLike } from './single-source.js';
import type { MutationRequest } from './propagate.js';
import {
	findLogicalParentFkRefs,
	isPropagatingFkAction,
	isRestrictFkAction,
	matchingBasisFksForLensRef,
	raiseUnenforceableLogicalParentFk,
	type LensFkAction,
	type LogicalParentFkRef,
} from '../../schema/lens-fk-discovery.js';
import { resolveSlotBasisRelations } from '../../schema/lens-column-owners.js';
import { resolveSlotBasisSource } from '../../schema/lens-prover.js';
import { buildSelectStmt } from '../building/select.js';
import { containsNonDeterministicCall, deterministicCallProbe } from '../analysis/check-extraction.js';
import { walkAstNodes } from '../analysis/predicate-shape.js';
import { raiseMutationDiagnostic } from './mutation-diagnostic.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';

/**
 * Parent-side logical FK enforcement for a **multi-table parent**, plan-time half
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent).
 *
 * A multi-table parent is a lens-backed logical table whose body reads more than one
 * basis table — a hand-written join body, or a decomposition that names no whole-row
 * relation. Its `OLD.*` is spread over several member writes, so the single-source seams
 * (the deferred `NOT EXISTS` of `collectLensParentSideForeignKeyConstraints`, the
 * per-basis-row runtime hooks in `runtime/foreign-key-actions.ts`) can never see the
 * whole referenced key and all skip it. The key is enforced instead at a statement-level
 * seam on the view mutation: this module discovers the work and builds the pre-write
 * **capture** of the referenced columns of every affected logical row;
 * `runtime/lens-parent-fk-logical-rows.ts` runs the RESTRICT probe over the captured rows
 * before any basis write (phase 2) and propagates the CASCADE / SET NULL / SET DEFAULT
 * actions over the same rows after every basis write (phase 3).
 *
 * The predicate selecting this seam is exactly `resolveSlotBasisSource(slot) ===
 * undefined` — the same question every single-source site asks — so the two seams
 * partition the parent slots and nothing is enforced twice.
 */

/** One enforced parent-side logical FK of a multi-table parent. */
export interface LensParentFkKey {
	/** The referencing logical FK, with its child / parent column names already resolved. */
	readonly ref: LogicalParentFkRef;
	/** The written logical parent's slot — the `FkColumnMatch` source the runtime builds from. */
	readonly parentSlot: LensSlot;
	/**
	 * The key's op-action, which also says which phase owns it: `'restrict'` ⇒ the
	 * pre-write probe, the propagating actions ⇒ the post-write driver.
	 */
	readonly action: 'restrict' | LensFkAction;
	/** Capture-row offsets of this key's OLD referenced values, aligned with `ref.parentLogicalColumns`. */
	readonly oldOffsets: readonly number[];
	/**
	 * Capture-row offsets of the key's NEW image, aligned with `ref.parentLogicalColumns`
	 * — an unassigned column's offset is its OLD offset. Absent means "enforce
	 * unconditionally": a DELETE (nothing to compare), or a RESTRICT UPDATE whose assigned
	 * value is not safely re-evaluable at capture time. A propagating UPDATE key always
	 * carries one — the plan refuses the statement otherwise
	 * ({@link refuseUnsafePropagatingUpdate}).
	 */
	readonly newOffsets?: readonly number[];
}

/** The parent-side logical-FK work a view mutation over a multi-table parent carries. */
export interface LensParentFkWork {
	readonly operation: 'delete' | 'update';
	/**
	 * The pre-write capture: one row per affected logical row, holding the referenced
	 * logical columns of every enforced key (and, for an UPDATE, their NEW images).
	 * Materialized by the emitter before any basis write, and read by BOTH phases — the
	 * post-write actions run over the pre-write image, which is the only place the
	 * about-to-disappear referenced key still exists.
	 */
	readonly source: RelationalPlanNode;
	readonly keys: readonly LensParentFkKey[];
}

/** The FK's action for the written operation. */
function actionFor(ref: LogicalParentFkRef, operation: 'delete' | 'update'): AST.ForeignKeyAction {
	return operation === 'delete' ? ref.fk.onDelete : ref.fk.onUpdate;
}

/**
 * The key's action as the phase that owns it, or `undefined` for an action no phase of this
 * seam handles. Every `ForeignKeyAction` is one or the other today (NO ACTION normalizes to
 * `restrict`); the `undefined` arm is what keeps a future action from being silently
 * swallowed into the RESTRICT phase.
 */
function phaseActionFor(
	ref: LogicalParentFkRef,
	operation: 'delete' | 'update',
): 'restrict' | LensFkAction | undefined {
	const raw = actionFor(ref, operation);
	if (isPropagatingFkAction(raw)) return raw;
	return isRestrictFkAction(raw) ? 'restrict' : undefined;
}

/**
 * Whether re-evaluating `expr` at the capture — ahead of the member writes, over the
 * pre-write logical view — necessarily yields the value the member writes will store.
 *
 * False for a non-deterministic call and for any embedded subquery: the capture would
 * read one value and the member write another, so the NEW image could not be trusted to
 * decide whether the key moved. The `subquery` / `select` / `exists` test is wider than
 * {@link containsNonDeterministicCall}'s own, which does not see a bare `select` hanging
 * off an `in` (`AST.InExpr.subquery`).
 */
function valueSafelyReEvaluable(expr: AST.Expression, schemaManager: SchemaManager): boolean {
	for (const node of walkAstNodes(expr)) {
		if (node.type === 'subquery' || node.type === 'select' || node.type === 'exists') return false;
	}
	return !containsNonDeterministicCall(expr, deterministicCallProbe(schemaManager));
}

/** The statement's assignments by lowercased column name (a later assignment wins). */
function assignedValues(stmt: AST.UpdateStmt): Map<string, AST.Expression> {
	const map = new Map<string, AST.Expression>();
	for (const asg of stmt.assignments) map.set(asg.column.toLowerCase(), asg.value);
	return map;
}

/** One enforced key, before its capture offsets are known. */
interface EnforcedKey {
	readonly ref: LogicalParentFkRef;
	readonly action: 'restrict' | LensFkAction;
	/** Whether the capture carries a NEW image for this key (so the key-move short-circuit applies). */
	readonly newImage: boolean;
}

/**
 * Refuses an UPDATE whose propagating action cannot be realized, because a referenced
 * column is assigned a value the capture cannot re-evaluate to what the member write will
 * store (non-deterministic, or subquery-bearing).
 *
 * Two things the propagating actions need and cannot get from such a key: a CASCADE writes
 * the captured NEW value into the child, so a value that disagrees with the member write's
 * would point the child at a parent key that does not exist; and every propagating action
 * needs the before/after pair to decide whether the key moved at all, so with no NEW image
 * SET NULL / SET DEFAULT would fire on a row whose key never changed and clear a child that
 * still has its parent. A RESTRICT key tolerates the same gap by probing unconditionally
 * (over-rejecting, which is safe); a propagating key cannot — over-acting is a wrong write,
 * not a conservative refusal. So the statement fails loudly, per docs/lens-constraints.md
 * § Foreign key, *A logical FK that cannot be checked is never skipped*.
 *
 * NOTE: the child's own deferred child-side existence check would also catch a CASCADE that
 * wrote a non-existent key, at commit. That is a second line of defence, not the reason this
 * refusal is at plan time: it does not fire for SET NULL / SET DEFAULT (both leave the child
 * referencing something valid), and a commit-time abort cannot say which key or column was
 * unrealizable.
 */
function refuseUnsafePropagatingUpdate(
	ref: LogicalParentFkRef,
	column: string,
	parentSlot: LensSlot,
): never {
	const table = parentSlot.logicalTable;
	raiseMutationDiagnostic({
		reason: 'lens-parent-fk-unrealizable-action',
		table: table.name,
		column,
		message: `cannot update logical table '${table.schemaName}.${table.name}': foreign key '${ref.fk.name ?? '<anonymous>'}' on '${ref.childSlot.logicalTable.name}' references it with a propagating ON UPDATE action, but the assigned value of referenced column '${column}' is non-deterministic or contains a subquery — it cannot be re-evaluated to the value the basis writes will store, so the action cannot be aimed at the referencing rows`,
		suggestion: `Assign '${column}' a deterministic, subquery-free value, or compute the value first and pass it as a literal or parameter.`,
	});
}

/**
 * The keys this statement must act on, after the op-specific short-circuits — RESTRICT for
 * the pre-write probe, CASCADE / SET NULL / SET DEFAULT for the post-write driver.
 *
 * A DELETE enforces every such key. An UPDATE enforces only the keys at least one of
 * whose referenced columns the statement assigns — a key no assignment touches cannot
 * move, which is cheaper to decide here than by comparing values at runtime, and is the
 * common case.
 *
 * A propagating key is dropped when an **agreeing** equivalent basis FK already does the
 * work ({@link basisActionAgrees}); an UPDATE whose propagating action cannot be aimed is
 * refused ({@link refuseUnsafePropagatingUpdate}).
 */
function enforcedKeys(
	refs: readonly LogicalParentFkRef[],
	parentSlot: LensSlot,
	operation: 'delete' | 'update',
	assignments: Map<string, AST.Expression> | undefined,
	schemaManager: SchemaManager,
): EnforcedKey[] {
	const keys: EnforcedKey[] = [];
	for (const ref of refs) {
		const action = phaseActionFor(ref, operation);
		if (action === undefined) continue;
		if (action !== 'restrict' && basisActionAgrees(ref, parentSlot, action, operation, schemaManager)) continue;
		if (operation === 'delete' || !assignments) {
			keys.push({ ref, action, newImage: false });
			continue;
		}
		const assigned = ref.parentLogicalColumns
			.map(column => ({ column, value: assignments.get(column.toLowerCase()) }))
			.filter((e): e is { column: string; value: AST.Expression } => e.value !== undefined);
		if (assigned.length === 0) continue; // the key cannot move ⇒ no work at all
		const unsafe = assigned.find(e => !valueSafelyReEvaluable(e.value, schemaManager));
		if (unsafe && action !== 'restrict') refuseUnsafePropagatingUpdate(ref, unsafe.column, parentSlot);
		// NOTE: on a RESTRICT key an assigned value we cannot safely re-evaluate leaves the
		// key with no NEW image, so the probe runs for every captured row — over-rejecting a
		// rewrite that happened to re-assert the same key. The alternative (trusting a
		// re-evaluation that can disagree with what the member write stored) would let a real
		// orphan through, which the "any uncertainty enforces" bias of
		// docs/lens-constraints.md rules out. A propagating key has already refused above.
		keys.push({ ref, action, newImage: unsafe === undefined });
	}
	return keys;
}

/**
 * Whether an equivalent basis FK on the member relation that owns the whole referenced key
 * already propagates `action` — in which case the logical action is dropped here, because
 * the physical walker fires over that basis write and the logical view reflects it.
 *
 * Read per **owning member relation**: `matchingBasisFksForLensRef` is relation-qualified
 * (`mappedFkBasisPairs` admits a referenced column only from the relation that owns it), so
 * at most one of the parent's relations can answer, and a key spread across members answers
 * nowhere — correctly, since a basis FK references one table and so can never be
 * structurally equivalent to such a key.
 *
 * The condition is the one `executeLensFkActionsForParentSlot` applies per basis row on the
 * single-source spine, and the exact complement of
 * `basisFksOverriddenByDivergentLensFk`'s suppression — see the complement invariant
 * recorded on that function. Both halves reading the one `matchingBasisFksForLensRef` test
 * is what makes them complements on this seam too.
 */
function basisActionAgrees(
	ref: LogicalParentFkRef,
	parentSlot: LensSlot,
	action: LensFkAction,
	operation: 'delete' | 'update',
	schemaManager: SchemaManager,
): boolean {
	for (const rel of resolveSlotBasisRelations(parentSlot, schemaManager)) {
		const basisParent = schemaManager.getSchema(rel.schema)?.getTable(rel.table);
		if (!basisParent) continue;
		const matches = matchingBasisFksForLensRef(ref, parentSlot, basisParent, schemaManager);
		if (matches.length === 0) continue;
		if (matches.every(m => (operation === 'delete' ? m.onDelete : m.onUpdate) === action)) return true;
	}
	return false;
}

/**
 * `cast(<assigned value> as <the parent logical column's declared type>)` — so OLD and
 * NEW are compared in one domain and `set px = '1'` over an integer `px` does not read as
 * a key move. Mirrors the cast `runtime/fk-column-match.ts` puts on a bound parent key.
 */
function castToDeclaredType(value: AST.Expression, slot: LensSlot, logicalColumn: string): AST.Expression {
	const table = slot.logicalTable;
	const index = table.columnIndexMap.get(logicalColumn.toLowerCase());
	const declared = index === undefined ? undefined : table.columns[index]?.logicalType.name;
	if (declared === undefined) return value;
	return { type: 'cast', expr: value, targetType: declared.toLowerCase() } as AST.CastExpr;
}

/** The capture's projection, plus the offset each key column's OLD / NEW image lands at. */
interface CaptureProjection {
	readonly columns: AST.ResultColumn[];
	readonly oldOffsets: Map<string, number>;
	readonly newOffsets: Map<string, number>;
}

/**
 * Projects each distinct referenced **logical** column once (the OLD image), then — for
 * an UPDATE — each distinct assigned referenced column's cast NEW image.
 *
 * Logical columns over the logical view: no logical→basis column mapping is involved,
 * which is exactly what lets a key spread across several member relations work with no
 * extra machinery.
 */
function buildCaptureProjection(
	keys: readonly EnforcedKey[],
	slot: LensSlot,
	assignments: Map<string, AST.Expression> | undefined,
): CaptureProjection {
	const columns: AST.ResultColumn[] = [];
	const oldOffsets = new Map<string, number>();
	const newOffsets = new Map<string, number>();
	for (const { ref } of keys) {
		for (const column of ref.parentLogicalColumns) {
			const lower = column.toLowerCase();
			if (oldOffsets.has(lower)) continue;
			oldOffsets.set(lower, columns.length);
			columns.push({
				type: 'column',
				expr: { type: 'column', name: column } as AST.ColumnExpr,
				alias: `__pfk_old_${columns.length}`,
			});
		}
	}
	if (!assignments) return { columns, oldOffsets, newOffsets };
	for (const { ref, newImage } of keys) {
		if (!newImage) continue;
		for (const column of ref.parentLogicalColumns) {
			const lower = column.toLowerCase();
			const value = assignments.get(lower);
			if (value === undefined || newOffsets.has(lower)) continue;
			newOffsets.set(lower, columns.length);
			columns.push({
				type: 'column',
				expr: castToDeclaredType(value, slot, column),
				alias: `__pfk_new_${columns.length}`,
			});
		}
	}
	return { columns, oldOffsets, newOffsets };
}

/**
 * The capture relation: an ordinary planned `select <key columns> from <logical parent>
 * where <the statement's own where>`.
 *
 * Built off the USER statement (`req.stmt`), not a lowered one — its `where` is in
 * logical terms, and its correlation name and `with schema` path are carried so a
 * predicate written against either resolves exactly as it does in the statement itself.
 * The statement's own `with` clause needs no carrying: its definitions are already on
 * `ctx.cteNodes` (every DML builder threads them before dispatching here), and copying
 * the clause onto this select would build a second plan for each definition.
 */
function buildCaptureSource(
	ctx: PlanningContext,
	view: MutableViewLike,
	stmt: AST.UpdateStmt | AST.DeleteStmt,
	columns: AST.ResultColumn[],
): RelationalPlanNode {
	const from: AST.TableSource = {
		type: 'table',
		table: { type: 'identifier', name: view.name, schema: view.schemaName } as AST.IdentifierExpr,
		alias: stmt.alias,
	};
	const ast: AST.SelectStmt = {
		type: 'select',
		columns,
		from: [from],
		where: stmt.where,
		schemaPath: stmt.schemaPath,
	};
	const planned = buildSelectStmt(ctx, ast);
	if (!isRelationalNode(planned)) {
		throw new QuereusError(
			`internal: the lens parent-side FK capture over '${view.schemaName}.${view.name}' did not plan to a relation`,
			StatusCode.INTERNAL,
		);
	}
	return planned;
}

/**
 * The parent-side logical-FK work for a view mutation over a **multi-table parent**, or
 * `undefined` when this statement carries none.
 *
 * Returns `undefined` for an INSERT (it cannot orphan a child), for a non-lens target,
 * for a single-source parent (the basis-row seams own it), with `foreign_keys` off, and
 * when no referencing RESTRICT or propagating key survives the op-specific
 * short-circuits and the agreeing-basis elision.
 *
 * Raises — never skips — when a referencing key's columns do not line up with the parent
 * key they resolve to (docs/lens-constraints.md § Foreign key, *A logical FK that cannot
 * be checked is never skipped*). Both action filters run, so a mis-arity CASCADE key fails
 * the statement rather than leaving orphans behind an action that never fired, exactly as a
 * mis-arity RESTRICT key fails it rather than letting the write through. Each raise is
 * unconditional on whether any *well-formed* key is left to enforce, so a mis-arity key
 * cannot disappear along with the rest of the work.
 */
export function buildLensParentFkLogicalRowWork(
	ctx: PlanningContext,
	view: MutableViewLike,
	req: MutationRequest,
): LensParentFkWork | undefined {
	if (req.op !== 'delete' && req.op !== 'update') return undefined;
	// An ephemeral target (a CTE-name / inline-subquery body) is never a registered
	// logical table, but its `schemaName`/`name` are the current schema and the
	// correlation name — which CAN collide with a real lens slot. The capture reads the
	// relation it names, so a collision would capture the wrong rows entirely; the
	// collectors sharing this lookup only mis-synthesize a constraint that then fails to
	// resolve, so the guard is needed here and not there.
	if (view.ephemeral) return undefined;
	const sm = ctx.schemaManager;
	const slot = sm.getSchema(view.schemaName)?.getLensSlot(view.name);
	if (!slot) return undefined;
	// `undefined` IS the multi-table-parent predicate: a single-source parent (a
	// decomposition addressed through its whole-row relation included) keeps the
	// basis-row seam, so the two seams never both fire.
	if (resolveSlotBasisSource(slot, sm) !== undefined) return undefined;
	// The same plan-time pragma gate the single-source collector takes, so the lens
	// enforces parent-side keys under exactly the switch the physical path does.
	if (!ctx.db.options.getBooleanOption('foreign_keys')) return undefined;

	const { refs, unenforceable } = findLogicalParentFkRefs(slot, sm);
	raiseUnenforceableLogicalParentFk(unenforceable, req.op, isRestrictFkAction);
	raiseUnenforceableLogicalParentFk(unenforceable, req.op, isPropagatingFkAction);

	const assignments = req.op === 'update' ? assignedValues(req.stmt) : undefined;
	const keys = enforcedKeys(refs, slot, req.op, assignments, sm);
	if (keys.length === 0) return undefined;

	const { columns, oldOffsets, newOffsets } = buildCaptureProjection(keys, slot, assignments);
	const source = buildCaptureSource(ctx, view, req.stmt, columns);
	return {
		operation: req.op,
		source,
		keys: keys.map(({ ref, action, newImage }) => ({
			ref,
			parentSlot: slot,
			action,
			oldOffsets: ref.parentLogicalColumns.map(column => oldOffsets.get(column.toLowerCase())!),
			// An unassigned referenced column cannot have moved, so its NEW image IS its OLD value.
			newOffsets: newImage
				? ref.parentLogicalColumns.map(column =>
					newOffsets.get(column.toLowerCase()) ?? oldOffsets.get(column.toLowerCase())!)
				: undefined,
		})),
	};
}
