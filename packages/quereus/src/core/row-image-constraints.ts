/**
 * Compiling and evaluating declared constraints over one row image outside any statement: the
 * primitives the maintained-table derived-row validator (`derived-row-validator.ts`) and the
 * ingestion seam's check (`ingested-row-verification.ts`) share. A constraint is built through the
 * DML pipeline's own builders over an INSERT-shaped OLD/NEW attribute pair (OLD all NULL, NEW the
 * image), optimized and emitted once, then evaluated per image through a standalone runtime
 * context whose one row slot holds the flat OLD/NEW row.
 */

import type { Database } from './database.js';
import type { ColumnSchema } from '../schema/column.js';
import { RowOpFlag, type ForeignKeyConstraintSchema, type TableSchema } from '../schema/table.js';
import { buildChildSideFKChecks } from '../planner/building/foreign-key-builder.js';
import type { ConstraintCheck } from '../planner/nodes/constraint-check-node.js';
import { PlanNode, type Attribute, type RowDescriptor, type ScalarPlanNode } from '../planner/nodes/plan-node.js';
import type { ScalarType } from '../common/datatype.js';
import { GlobalScope } from '../planner/scopes/global.js';
import { ParameterScope } from '../planner/scopes/param.js';
import { BuildTimeDependencyTracker, type PlanningContext } from '../planner/planning-context.js';
import { schemaAuthoredContext } from '../planner/building/schema-authored-context.js';
import { columnSchemaToScalarType } from '../planner/type-utils.js';
import { buildOldNewRowDescriptors } from '../util/row-descriptor.js';
import { EmissionContext } from '../runtime/emission-context.js';
import { emitPlanNode } from '../runtime/emitters.js';
import { Scheduler } from '../runtime/scheduler.js';
import { createRowSlot } from '../runtime/context-helpers.js';
import { createStrictRowContextMap, wrapTableContextsStrict } from '../runtime/strict-fork.js';
import type { RuntimeContext } from '../runtime/types.js';
import type { Row, SqlValue } from '../common/types.js';

/** A compiled constraint expression: its value over the row the context's slot holds. */
export type RowImageEvaluator = (rctx: RuntimeContext) => Promise<SqlValue>;

/** The OLD/NEW attribute pair a row-image constraint is built over, and the flat descriptor they resolve against (OLD = `0..n-1`, NEW = `n..2n-1`). */
export interface RowImageAttributes {
	readonly oldAttributes: Attribute[];
	readonly newAttributes: Attribute[];
	readonly flatRowDescriptor: RowDescriptor;
}

/**
 * A planning context for building `schemaName`'s declared constraints outside a statement build
 * (the `explain.ts` standalone-context shape), narrowed as the DML pipeline narrows it: an
 * unqualified relation name inside a CHECK or a foreign-key probe resolves against the owning
 * schema, not the ambient default.
 */
export function constraintBuildContext(db: Database, schemaName: string): PlanningContext {
	return schemaAuthoredContext({
		db,
		schemaManager: db.schemaManager,
		parameters: {},
		scope: new ParameterScope(new GlobalScope(db.schemaManager)),
		cteNodes: new Map(),
		schemaDependencies: new BuildTimeDependencyTracker(),
		schemaCache: new Map(),
		cteDescriptors: new Map(),
		outputScopes: new Map(),
	}, schemaName);
}

/**
 * The INSERT-shaped attribute pair over `table`'s columns: OLD typed nullable (it is always NULL),
 * NEW typed by `newColumnType` — how far the caller may trust the image's declared NOT NULLs.
 */
export function insertShapedRowAttributes(
	table: TableSchema,
	newColumnType: (column: ColumnSchema, index: number) => ScalarType,
): RowImageAttributes {
	const oldAttributes = table.columns.map(column => ({
		id: PlanNode.nextAttrId(),
		name: column.name,
		type: columnSchemaToScalarType(column, { nullable: true }),
		sourceRelation: `OLD.${table.name}`,
	}));
	const newAttributes = table.columns.map((column, i) => ({
		id: PlanNode.nextAttrId(),
		name: column.name,
		type: newColumnType(column, i),
		sourceRelation: `NEW.${table.name}`,
	}));
	const { flatRowDescriptor } = buildOldNewRowDescriptors(oldAttributes, newAttributes);
	return { oldAttributes, newAttributes, flatRowDescriptor };
}

/**
 * The child-side existence checks for `fk` alone, INSERT-shaped over `attributes`, built through
 * the DML builder over a single-FK view of `table` so each check pairs with its declaring key by
 * construction, independent of what the builder does with any one key. Empty when the builder
 * yields none.
 */
export function foreignKeyExistenceChecks(
	ctx: PlanningContext,
	table: TableSchema,
	fk: ForeignKeyConstraintSchema,
	attributes: RowImageAttributes,
): ConstraintCheck[] {
	const single: TableSchema = { ...table, foreignKeys: Object.freeze([fk]) };
	return buildChildSideFKChecks(ctx, single, RowOpFlag.INSERT, attributes.oldAttributes, attributes.newAttributes);
}

/**
 * Optimizes and emits one built constraint expression. Optimization runs the full pass stack so a
 * subquery-bearing expression's relational subtree becomes physical (the DML pipeline gets this
 * for free by optimizing the whole statement plan); a plain scalar passes through unchanged. The
 * evaluator returns the raw value; what a falsy one means is the caller's.
 */
export function compileConstraintEvaluator(db: Database, plan: ConstraintCheck): RowImageEvaluator {
	const optimized = db.optimizer.optimize(plan.expression, db) as ScalarPlanNode;
	const scheduler = new Scheduler(emitPlanNode(optimized, new EmissionContext(db)));
	return async rctx => await scheduler.run(rctx) as SqlValue;
}

/** The flat OLD/NEW row for an INSERT-shaped image: the OLD section all NULL, the NEW section `newRow`. */
export function insertShapedFlatRow(newRow: Row): Row {
	return [...new Array<SqlValue>(newRow.length).fill(null), ...newRow] as Row;
}

/** A standalone runtime context with one row slot over a flat OLD/NEW descriptor; `close` releases the slot. */
export interface RowImageContext {
	readonly rctx: RuntimeContext;
	set(flatRow: Row): void;
	close(): void;
}

export function openRowImageContext(db: Database, flatRowDescriptor: RowDescriptor): RowImageContext {
	const rctx: RuntimeContext = {
		db,
		stmt: undefined,
		params: {},
		context: createStrictRowContextMap(),
		tableContexts: wrapTableContextsStrict(new Map()),
		enableMetrics: false,
	};
	const slot = createRowSlot(rctx, flatRowDescriptor);
	return { rctx, set: flatRow => slot.set(flatRow), close: () => slot.close() };
}
