/**
 * Residual key-filter injection.
 *
 * Shared machinery for delta-driven consumers (assertions, materialized views)
 * that compile a *residual* plan: the original body with a key-equality filter
 * injected onto one `TableReferenceNode` (or, for a join of two tables on their shared
 * key, onto both — {@link injectKeyFilterVariantsOnAll}), parameterized by `pk0..`/`gk0..`. The
 * consumer then binds one changed binding tuple per run and executes the residual
 * to evaluate/maintain only the affected slice.
 *
 * The filter is built in two forms ({@link injectKeyFilterVariants}): a **seek**
 * form (`col = :p_i` on every key column, which a module can turn into an index
 * seek) and, when a key column reads nullable, a **null-key** form that also
 * matches NULL key components but cannot be pushed to any module. A consumer
 * compiles both and picks one per bound tuple ({@link selectResidualVariant}).
 *
 * Shared by assertions and MVs so the two cannot drift. See
 * `database-assertions.ts` and `database-materialized-views-plan-builders.ts`.
 */

import type * as AST from '../../parser/ast.js';
import type { ScalarType } from '../../common/datatype.js';
import type { SqlValue } from '../../common/types.js';
import { BlockNode } from '../nodes/block.js';
import { PlanNode, type RelationalPlanNode, type ScalarPlanNode } from '../nodes/plan-node.js';
import { FilterNode } from '../nodes/filter.js';
import { BinaryOpNode, UnaryOpNode } from '../nodes/scalar.js';
import { ParameterReferenceNode, ColumnReferenceNode, TableReferenceNode } from '../nodes/reference.js';
import { collectTableReferences, relationKeyOf } from './relation-key.js';

/**
 * A key-filtered residual in each form a bound key tuple may need. `seek` binds tuples
 * with no NULL component; `nullKey` (present iff a key column reads nullable) binds the
 * rest. `T` is the plan (`BlockNode`) at injection and the compiled scheduler after.
 */
export interface KeyedResidual<T> {
	/** Plain `col = :p_i` on every key column — pushable as an index seek. */
	readonly seek: T;
	/** NULL-safe `(col is null and :p_i is null) or col = :p_i` on each nullable key
	 *  column — matches NULL key components, but no module can push it. */
	readonly nullKey?: T;
}

/** One table read a key filter is injected on: its relation key and the source columns
 *  bound, in order, to `${paramPrefix}0…`. */
export interface KeyFilterTarget {
	readonly relationKey: string;
	readonly keyColumns: readonly number[];
}

/** Which predicate {@link injectKeyFilter} builds on each target's key columns. */
interface KeyFilterSpec {
	readonly targets: readonly KeyFilterTarget[];
	readonly paramPrefix: 'pk' | 'gk';
	/** `true`: NULL-safe form on nullable key columns; `false`: plain equality on all. */
	readonly nullSafe: boolean;
}

/**
 * Inject the key filter onto the `TableReferenceNode` matching `targetRelationKey` in
 * both forms. Used for both `'row'` (PK columns + `'pk'` prefix) and `'group'`
 * (group-key columns + `'gk'` prefix) bindings. Returns `null` when the target
 * reference was not found (or `keyColumns` is empty) — the caller treats that as
 * "no residual available".
 */
export function injectKeyFilterVariants(
	block: BlockNode,
	targetRelationKey: string,
	keyColumns: readonly number[],
	paramPrefix: 'pk' | 'gk',
): KeyedResidual<BlockNode> | null {
	return injectKeyFilterVariantsOnAll(block, [{ relationKey: targetRelationKey, keyColumns }], paramPrefix);
}

/**
 * Inject one key filter on EVERY target in both forms: the i-th key column of every
 * target binds the same `${paramPrefix}{i}`, so one bound tuple pins each target to the
 * same key value. The null-key form exists iff any target's key reads nullable, and
 * applies the NULL-safe predicate on every target. Returns `null` when any target was not
 * found (or has no key columns).
 */
export function injectKeyFilterVariantsOnAll(
	block: BlockNode,
	targets: readonly KeyFilterTarget[],
	paramPrefix: 'pk' | 'gk',
): KeyedResidual<BlockNode> | null {
	if (targets.length === 0) return null;
	const seek = injectKeyFilter(block, { targets, paramPrefix, nullSafe: false });
	if (!seek) return null;
	// All key columns NOT NULL ⇒ the NULL-safe form is the seek form; don't build it twice.
	if (!targets.some(t => keyReadsNullable(block, t.relationKey, t.keyColumns))) return { seek };
	return { seek, nullKey: injectKeyFilter(block, { targets, paramPrefix, nullSafe: true })! };
}

/**
 * The residual form a key tuple binds to: the seek form unless a component is NULL
 * (where `col = :p_i` is UNKNOWN and would silently match nothing) and a null-key form
 * exists. A NULL in a column whose NOT NULL is declared matches no row under either form.
 */
export function selectResidualVariant<T>(residual: KeyedResidual<T>, keyTuple: readonly SqlValue[]): T {
	// NOTE: a tuple with a NULL component runs the non-seekable NULL-safe form (a source
	// scan); if NULL-group maintenance shows up slow, compile per-null-pattern variants
	// (`col is null` for the NULL components, `col = :p_i` for the rest) instead.
	if (residual.nullKey !== undefined && keyTuple.some(v => v === null)) return residual.nullKey;
	return residual.seek;
}

function columnReadsNullable(attr: { type: ScalarType }): boolean {
	return attr.type.nullable === true;
}

function keyReadsNullable(block: BlockNode, targetRelationKey: string, keyColumns: readonly number[]): boolean {
	const attributes = collectTableReferences(block).get(targetRelationKey)?.node.getAttributes();
	return attributes !== undefined && keyColumns.some(c => columnReadsNullable(attributes[c]));
}

/** Rewritten block, or `null` when some target reference was not found (or wrapped nothing). */
function injectKeyFilter(block: BlockNode, spec: KeyFilterSpec): BlockNode | null {
	const wrapped = new Set<string>();
	const newStatements = block.getChildren().map(stmt => rewriteForKeyFilter(stmt, spec, wrapped));
	if (!spec.targets.every(t => wrapped.has(t.relationKey))) return null;
	return new BlockNode(block.scope, newStatements, block.parameters);
}

function rewriteForKeyFilter(node: PlanNode, spec: KeyFilterSpec, wrapped: Set<string>): PlanNode {
	const maybe = tryWrapTableReference(node, spec, wrapped);
	if (maybe) return maybe;

	const originalChildren = node.getChildren();
	if (!originalChildren || originalChildren.length === 0) return node;

	const rewrittenChildren = originalChildren.map(child => rewriteForKeyFilter(child, spec, wrapped));
	const changed = rewrittenChildren.some((c, i) => c !== originalChildren[i]);
	return changed ? node.withChildren(rewrittenChildren) : node;
}

function tryWrapTableReference(node: PlanNode, spec: KeyFilterSpec, wrapped: Set<string>): PlanNode | null {
	if (!(node instanceof TableReferenceNode)) return null;

	const tableSchema = node.tableSchema;
	const schemaName = tableSchema.schemaName;
	const tableName = tableSchema.name;

	const relationKey = relationKeyOf(node);
	const target = spec.targets.find(t => t.relationKey === relationKey);
	if (!target) return null;

	const relational = node as RelationalPlanNode;
	const scope = relational.scope;
	const attributes = relational.getAttributes();

	const makeColumnRef = (colIndex: number): ScalarPlanNode => {
		const attr = attributes[colIndex];
		const expr: AST.ColumnExpr = { type: 'column', name: attr.name, table: tableName, schema: schemaName };
		return new ColumnReferenceNode(scope, expr, attr.type, attr.id, colIndex);
	};

	const makeParamRef = (i: number, type: ScalarType): ScalarPlanNode => {
		const name = `${spec.paramPrefix}${i}`;
		const pexpr: AST.ParameterExpr = { type: 'parameter', name };
		return new ParameterReferenceNode(scope, pexpr, name, type);
	};

	// Per-column NULL safety (null-safe form only): `col = :param` evaluates UNKNOWN
	// when either side is NULL, so plain equality silently skips a key tuple whose
	// component is NULL and misses real rows. For each nullable key column emit
	//   (col IS NULL AND :prefix_i IS NULL) OR col = :prefix_i
	// NOT NULL columns keep `col = :prefix_i` in both forms. The disjunction never
	// pushes to a module (the `:prefix_i IS NULL` branch names no column), which is why
	// the seek form exists for tuples without a NULL.
	let predicate: ScalarPlanNode | null = null;
	for (let i = 0; i < target.keyColumns.length; i++) {
		const colIdx = target.keyColumns[i];
		const left = makeColumnRef(colIdx);
		const right = makeParamRef(i, attributes[colIdx].type);
		const eqAst: AST.BinaryExpr = { type: 'binary', operator: '=', left: left.expression, right: right.expression };
		const eqNode = new BinaryOpNode(scope, eqAst, left, right);
		let conjunct: ScalarPlanNode = eqNode;
		if (spec.nullSafe && columnReadsNullable(attributes[colIdx])) {
			const leftForNullCheck = makeColumnRef(colIdx);
			const rightForNullCheck = makeParamRef(i, attributes[colIdx].type);
			const leftIsNullAst: AST.UnaryExpr = { type: 'unary', operator: 'IS NULL', expr: leftForNullCheck.expression };
			const rightIsNullAst: AST.UnaryExpr = { type: 'unary', operator: 'IS NULL', expr: rightForNullCheck.expression };
			const leftIsNull = new UnaryOpNode(scope, leftIsNullAst, leftForNullCheck);
			const rightIsNull = new UnaryOpNode(scope, rightIsNullAst, rightForNullCheck);
			const bothNullAst: AST.BinaryExpr = { type: 'binary', operator: 'AND', left: leftIsNull.expression, right: rightIsNull.expression };
			const bothNull = new BinaryOpNode(scope, bothNullAst, leftIsNull, rightIsNull);
			const orAst: AST.BinaryExpr = { type: 'binary', operator: 'OR', left: bothNull.expression, right: eqNode.expression };
			conjunct = new BinaryOpNode(scope, orAst, bothNull, eqNode);
		}
		predicate = predicate
			? new BinaryOpNode(
				scope,
				{ type: 'binary', operator: 'AND', left: predicate.expression, right: conjunct.expression },
				predicate,
				conjunct
			)
			: conjunct;
	}

	// No predicate built ⇒ `keyColumns` was empty (a ≤1-row 'row' binding).
	// Leave the TableReferenceNode unwrapped: scanning the ≤1-row table whole
	// is exactly the seek. (The delta executor also demotes such bindings to a
	// global re-evaluation, so this residual is normally never dispatched.)
	if (!predicate) return null;

	wrapped.add(relationKey);
	return new FilterNode(scope, relational, predicate);
}
