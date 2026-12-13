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
	raiseUnenforceableLogicalParentFk,
	type LogicalParentFkRef,
} from '../../schema/lens-fk-discovery.js';
import { resolveSlotBasisSource } from '../../schema/lens-prover.js';
import { buildSelectStmt } from '../building/select.js';
import { containsNonDeterministicCall, deterministicCallProbe } from '../analysis/check-extraction.js';
import { walkAstNodes } from '../analysis/predicate-shape.js';
import { QuereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';

/**
 * Parent-side logical FK enforcement for a **multi-table parent**, plan-time half
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent, phases 1-2).
 *
 * A multi-table parent is a lens-backed logical table whose body reads more than one
 * basis table — a hand-written join body, or a decomposition that names no whole-row
 * relation. Its `OLD.*` is spread over several member writes, so the single-source seams
 * (the deferred `NOT EXISTS` of `collectLensParentSideForeignKeyConstraints`, the
 * per-basis-row runtime hooks in `runtime/foreign-key-actions.ts`) can never see the
 * whole referenced key and all skip it. The key is enforced instead at a statement-level
 * seam on the view mutation: this module discovers the work and builds the pre-write
 * **capture** of the referenced columns of every affected logical row;
 * `runtime/lens-parent-fk-logical-rows.ts` runs the RESTRICT probe over the captured
 * rows before any basis write.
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
	/** Capture-row offsets of this key's OLD referenced values, aligned with `ref.parentLogicalColumns`. */
	readonly oldOffsets: readonly number[];
	/**
	 * Capture-row offsets of the key's NEW image, aligned with `ref.parentLogicalColumns`
	 * — an unassigned column's offset is its OLD offset. Absent means "enforce
	 * unconditionally": a DELETE (nothing to compare), or an UPDATE whose assigned value
	 * is not safely re-evaluable at capture time.
	 */
	readonly newOffsets?: readonly number[];
}

/** The parent-side logical-FK work a view mutation over a multi-table parent carries. */
export interface LensParentFkWork {
	readonly operation: 'delete' | 'update';
	/**
	 * The pre-write capture: one row per affected logical row, holding the referenced
	 * logical columns of every enforced key (and, for an UPDATE, their NEW images).
	 * Materialized by the emitter before any basis write.
	 */
	readonly source: RelationalPlanNode;
	readonly keys: readonly LensParentFkKey[];
}

/** NO ACTION normalizes to `restrict` in the catalog, so this one predicate covers both. */
function isRestrictAction(action: AST.ForeignKeyAction): boolean {
	return action === 'restrict';
}

/** The FK's action for the written operation. */
function actionFor(ref: LogicalParentFkRef, operation: 'delete' | 'update'): AST.ForeignKeyAction {
	return operation === 'delete' ? ref.fk.onDelete : ref.fk.onUpdate;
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
	/** Whether the capture carries a NEW image for this key (so the key-move short-circuit applies). */
	readonly newImage: boolean;
}

/**
 * The RESTRICT keys this statement must enforce, after the op-specific short-circuits.
 *
 * A DELETE enforces every RESTRICT key. An UPDATE enforces only the keys at least one of
 * whose referenced columns the statement assigns — a key no assignment touches cannot
 * move, which is cheaper to decide here than by comparing values at runtime, and is the
 * common case.
 */
function enforcedKeys(
	refs: readonly LogicalParentFkRef[],
	operation: 'delete' | 'update',
	assignments: Map<string, AST.Expression> | undefined,
	schemaManager: SchemaManager,
): EnforcedKey[] {
	const restrictRefs = refs.filter(ref => isRestrictAction(actionFor(ref, operation)));
	if (operation === 'delete' || !assignments) {
		return restrictRefs.map(ref => ({ ref, newImage: false }));
	}
	const keys: EnforcedKey[] = [];
	for (const ref of restrictRefs) {
		const assigned = ref.parentLogicalColumns
			.map(column => assignments.get(column.toLowerCase()))
			.filter((value): value is AST.Expression => value !== undefined);
		if (assigned.length === 0) continue; // the key cannot move ⇒ no work at all
		// NOTE: an assigned value we cannot safely re-evaluate leaves the key with no NEW
		// image, so the probe runs for every captured row — over-rejecting a rewrite that
		// happened to re-assert the same key. The alternative (trusting a re-evaluation
		// that can disagree with what the member write stored) would let a real orphan
		// through, which the "any uncertainty enforces" bias of
		// docs/lens-constraints.md rules out.
		keys.push({ ref, newImage: assigned.every(value => valueSafelyReEvaluable(value, schemaManager)) });
	}
	return keys;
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
 * when no referencing RESTRICT key survives the op-specific short-circuits.
 *
 * Raises — never skips — when a referencing RESTRICT key's columns do not line up with
 * the parent key they resolve to (docs/lens-constraints.md § Foreign key, *A logical FK
 * that cannot be checked is never skipped*). The raise is unconditional on whether any
 * *well-formed* key is left to enforce, so a mis-arity key fails the statement instead of
 * disappearing along with the rest of the work.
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
	raiseUnenforceableLogicalParentFk(unenforceable, req.op, isRestrictAction);

	const assignments = req.op === 'update' ? assignedValues(req.stmt) : undefined;
	const keys = enforcedKeys(refs, req.op, assignments, sm);
	if (keys.length === 0) return undefined;

	const { columns, oldOffsets, newOffsets } = buildCaptureProjection(keys, slot, assignments);
	const source = buildCaptureSource(ctx, view, req.stmt, columns);
	return {
		operation: req.op,
		source,
		keys: keys.map(({ ref, newImage }) => ({
			ref,
			parentSlot: slot,
			oldOffsets: ref.parentLogicalColumns.map(column => oldOffsets.get(column.toLowerCase())!),
			// An unassigned referenced column cannot have moved, so its NEW image IS its OLD value.
			newOffsets: newImage
				? ref.parentLogicalColumns.map(column =>
					newOffsets.get(column.toLowerCase()) ?? oldOffsets.get(column.toLowerCase())!)
				: undefined,
		})),
	};
}
