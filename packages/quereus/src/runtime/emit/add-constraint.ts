import type { AddConstraintNode } from '../../planner/nodes/add-constraint-node.js';
import type { Database } from '../../core/database.js';
import type { Instruction, RuntimeContext } from '../types.js';
import { asRun } from '../types.js';
import type { EmissionContext } from '../emission-context.js';
import { QuereusError } from '../../common/errors.js';
import { SqlValue, StatusCode } from '../../common/types.js';
import { createLogger } from '../../common/logger.js';
import type { RowConstraintSchema, TableSchema } from '../../schema/table.js';
import type { Schema } from '../../schema/schema.js';
import { assertConstraintNameFree, collectTableConstraintNames, requireVtabModule, resolveReferencedColumnsForEnforcement } from '../../schema/table.js';
import { buildCheckConstraintSchema, buildForeignKeyConstraintSchema, nameAddedTableConstraint, validateRowInvariantChecksOverExistingRows, validateForeignKeyCollations } from '../../schema/constraint-builder.js';
import { assertUniqueConstraintIndexNameFree, assertUniqueConstraintNotDuplicated } from '../../schema/catalog.js';
import { assertDdlTransactionPolicy } from './ddl-transaction-policy.js';
import { describeAddCheck } from '../../vtab/rollback-states.js';
import { emitAlterSchemaEvent } from './alter-schema-event.js';
import { withStatementScopedSchemaEvents } from './ddl-event-scope.js';
import { carryOntoAlterResult, unscannedAddedConstraint, withEngineGeneratedColumnGraph } from './alter-table.js';
import { carryConstraintVerification } from '../../schema/constraint-verification.js';
import type { SchemaChangeInfo } from '../../vtab/module.js';

const log = createLogger('runtime:emit:add-constraint');

export function emitAddConstraint(plan: AddConstraintNode, _ctx: EmissionContext): Instruction {
	const tableSchema = plan.table.tableSchema;

	async function run(rctx: RuntimeContext): Promise<SqlValue> {
		// Strict-policy gate (see ddl-transaction-policy.ts). ALTER TABLE ADD CONSTRAINT
		// is its own node but is a module-dispatching ALTER arm all the same, so gate it
		// before any dispatch or catalog mutation.
		assertDdlTransactionPolicy(
			rctx.db, requireVtabModule(tableSchema), tableSchema.vtabModuleName,
			`ALTER TABLE ${tableSchema.name} ADD CONSTRAINT`,
		);

		// Ensure we're in a transaction before DDL (lazy/JIT transaction start).
		await rctx.db._ensureTransaction();

		const declared = plan.constraint;
		const schemaManager = rctx.db.schemaManager;
		const schema = schemaManager.getSchemaOrFail(tableSchema.schemaName);

		// Within-table constraint-name uniqueness (see `assertConstraintNameFree` for why it
		// precedes both the module dispatch and the index-name guard). Placed above the
		// engine-side / module-routed branch below so one guard covers both arms. An unnamed
		// constraint has no user-supplied identity to collide.
		//
		// NOTE: when the same-named existing constraint is a UNIQUE synthesized from
		// `CREATE UNIQUE INDEX` (`derivedFromIndex` set), this says a constraint with that
		// name exists rather than naming the index. That is still true, and it is what the
		// rename path already reports for the same shape.
		if (declared.name) assertConstraintNameFree(tableSchema, declared.name);

		// An unnamed constraint is stored under a reserved auto-name so DROP CONSTRAINT can
		// reach it. Named HERE, once, after the user-name check above (which must see only
		// the name the user typed) and before either arm, so every guard, scan and module
		// below sees the one name the catalog will carry. User-facing statement text keeps
		// the user-written name (`declared.name`).
		const constraint = nameAddedTableConstraint(declared, tableSchema);

		// A CHECK on a module without an `alterTable` hook stays engine-side (catalog
		// only — DROP/RENAME CONSTRAINT are unsupported on such a module anyway, so
		// there is no second copy to keep in sync). Every other case — including CHECK
		// on a module that DOES support `alterTable` — routes through the module so its
		// cached schema stays in lock-step with the catalog. Routing CHECK engine-side
		// while DROP/RENAME route through the module is exactly what stranded an
		// ALTER-added CHECK: the module never learned of it, so `resolveNamedConstraintClass`
		// against the module's stale schema reported it missing (and a later module-routed
		// ALTER returned a schema that silently dropped it from the catalog).
		if (constraint.type === 'check' && !tableSchema.vtabModule?.alterTable) {
			return runAddCheckEngineSide(rctx, tableSchema, schema, constraint, declared.name, plan.sql);
		}

		// Same statement-scoped schema-event scope every `ALTER TABLE` arm runs in: the module
		// announces from inside its own `alterTable`, so anything that throws after that call
		// must retract the announcement. The engine-side branch above needs no scope — the
		// backend it exists for ships no emitter, and its own emit is already at the tail.
		return withStatementScopedSchemaEvents(rctx, () =>
			runAddConstraintViaModule(rctx, tableSchema, schema, constraint, declared.name, plan.sql));
	}

	return {
		params: [],
		run: asRun(run),
		note: `addConstraint(${plan.table.tableSchema.name}, ${plan.constraint.name || 'unnamed'})`
	};
}

/**
 * Engine-side CHECK append for modules that do not implement `alterTable` (so the
 * CHECK can't route through the module). Mutates only the catalog's
 * `checkConstraints`. Modules that DO support `alterTable` take the module-routed
 * path instead (see {@link runAddConstraintViaModule}), keeping the module-cached
 * schema and the catalog consistent.
 *
 * `constraint` arrives already named ({@link nameAddedTableConstraint});
 * `declaredName` is the name the user wrote, if any, for statement text.
 */
async function runAddCheckEngineSide(
	rctx: RuntimeContext,
	tableSchema: TableSchema,
	schema: Schema,
	constraint: AddConstraintNode['constraint'],
	declaredName: string | undefined,
	sql: string,
): Promise<SqlValue> {
	// Through the shared builder, which raises the same expression-less error the
	// module-routed backends do.
	//
	// Note: We don't validate determinism here because constraints may reference NEW/OLD
	// which require special scoping. Determinism is validated at INSERT/UPDATE plan time
	// in constraint-builder.ts when the constraint is actually checked.
	const constraintSchema: RowConstraintSchema = buildCheckConstraintSchema(
		constraint,
		tableSchema.checkConstraints.length,
		collectTableConstraintNames(tableSchema),
	);

	// Existing rows must already satisfy the CHECK — BEFORE `schema.addTable` below, for
	// the reason spelled out on `rejectCheckViolatedByExistingRows`.
	const judged = await rejectCheckViolatedByExistingRows(rctx.db, tableSchema, constraintSchema, describeAddCheck(declaredName));

	const updatedConstraints = [...tableSchema.checkConstraints, constraintSchema];
	// Built from the registered record, so the state of every other constraint is already
	// here; the carry only adds the mark for a CHECK installed with its rows unjudged — put
	// back by an unwind, or delegated by a module that has no `alterTable` to judge them.
	const updatedTableSchema = carryConstraintVerification(tableSchema, {
		...tableSchema,
		checkConstraints: Object.freeze(updatedConstraints),
	}, undefined, unscannedAddedConstraint(rctx.db, 'check', constraintSchema.name, !judged));

	const registeredSchema = schema.addTable(updatedTableSchema);

	rctx.db.schemaManager.getChangeNotifier().notifyChange({
		type: 'table_modified',
		schemaName: tableSchema.schemaName,
		objectName: tableSchema.name,
		oldObject: tableSchema,
		newObject: registeredSchema
	});

	// A module with no `alterTable` hook is exactly the backend this fallback exists for, so
	// this path reports too — same `alter`/`table` shape as the module-routed one below.
	emitAlterSchemaEvent(rctx, tableSchema, {
		type: 'alter', objectType: 'table',
		objectName: tableSchema.name,
		ddl: sql,
	});

	log('Added CHECK constraint %s to table %s.%s', constraintSchema.name, tableSchema.schemaName, tableSchema.name);

	return null;
}

/**
 * The module-routed ADD CONSTRAINT arm. Its caller runs it inside the statement-scoped
 * schema-event scope every `ALTER TABLE` arm runs in (see
 * {@link withStatementScopedSchemaEvents}): the module announces from inside its own
 * `alterTable`, so anything that throws after that call must retract the announcement. The
 * window is narrow today — the module call is this arm's last real work — but leaving one
 * ALTER statement path unscoped is how the ADD COLUMN leak comes back.
 *
 * `constraint` arrives already named ({@link nameAddedTableConstraint});
 * `declaredName` is the name the user wrote, if any, for statement text.
 */
async function runAddConstraintViaModule(
	rctx: RuntimeContext,
	tableSchema: TableSchema,
	schema: Schema,
	constraint: AddConstraintNode['constraint'],
	declaredName: string | undefined,
	sql: string,
): Promise<SqlValue> {
	const module = requireVtabModule(tableSchema);
	if (!module.alterTable) {
		throw new QuereusError(
			`Module for table '${tableSchema.name}' does not support ADD CONSTRAINT`,
			StatusCode.UNSUPPORTED,
		);
	}

	// Reject a newly-added FK whose child/parent column collations declare a same-rank
	// conflict BEFORE calling module.alterTable, so a rejected ALTER never reaches the
	// module's persistence side effects (the store backend updateSchema's + saveTableDDL's
	// inside alterTable; a post-call throw would leave the conflicting FK on disk, only to
	// rehydrate on the next reopen). The FK's child columns already exist on the prior
	// `tableSchema`, so resolution against it is well-defined — and we build the FK via the
	// same `buildForeignKeyConstraintSchema` + `columnIndexMap` the module uses, over the
	// already-named constraint, so the pre-built FK's name and column indices are identical
	// to the module-returned FK's. Only FK ADD CONSTRAINT has a collation pairing (UNIQUE
	// has none), so gate on the type. The
	// module-side `validateAddedForeignKeyOverExistingRows` stays where it is — it needs a row
	// scan, this is a pure schema check. (The `foreign_keys` pragma does NOT gate this:
	// a conflicting-collation declaration is malformed regardless of enforcement.)
	//
	// Both checks in this block stand down during an unwind, which is putting back a foreign
	// key the table already had (docs/schema-undo-plan.md § Guards during an unwind).
	if (constraint.type === 'foreignKey' && !rctx.db._isSchemaUnwinding()) {
		const fk = buildForeignKeyConstraintSchema(
			constraint,
			tableSchema.columnIndexMap,
			tableSchema.name,
			tableSchema.schemaName,
		);
		validateForeignKeyCollations(rctx.db, tableSchema, fk);

		// Same pre-dispatch reasoning, second malformed-declaration class: a FK whose child
		// column count does not match the resolved parent key cannot be enforced at all.
		// ADD CONSTRAINT is an ENFORCEMENT seam (it scans the existing rows), so the arity
		// must be decided here rather than skipped — see
		// `resolveReferencedColumnsForEnforcement`, which owns the wording every other
		// enforcement site reports (test/logic/41.16-fk-unenforceable.sqllogic case B6).
		//
		// The memory backend reaches the identical throw slightly later, from the same
		// helper, via `MemoryTableManager.addForeignKeyConstraint` →
		// `validateAddedForeignKeyOverExistingRows`; hoisting it here changes nothing for that
		// backend and gives every other module the same diagnosis instead of whatever its
		// own probe happens to say. `runAddColumn` re-drives inline column-level constraints
		// through this arm, so `alter table t add column p integer references <parent>` with
		// a mismatched parent PK is refused too — again matching the memory backend.
		//
		// Two gates, both load-bearing:
		//   - `foreign_keys` pragma: off means off on BOTH sides (corpus case B4), and it is
		//     how `validateAddedForeignKeyOverExistingRows` already behaves, so gating keeps the
		//     memory backend byte-identical. (Unlike the collation check above, which is a
		//     conflict in the declaration itself and is rejected regardless of enforcement.)
		//   - parent present: forward references are legal (docs/sql-ddl.md § Order
		//     Independence, corpus case A5) and an absent parent has no knowable arity.
		//
		// NOT at CREATE TABLE: corpus B1 requires `create table c (..., x integer null
		// references p)` against a 2-column-PK parent to SUCCEED. The mismatch is caught at
		// enforcement seams only.
		if (rctx.db.options.getBooleanOption('foreign_keys')) {
			const parentSchemaName = fk.referencedSchema ?? tableSchema.schemaName;
			const parentTable = rctx.db.schemaManager.findTable(fk.referencedTable, parentSchemaName);
			if (parentTable) {
				resolveReferencedColumnsForEnforcement(fk, parentTable, tableSchema);
			}
		}
	}

	// Two UNIQUE guards, both pre-dispatch for the same reason the FK check above is: the
	// store's `alterTable` persists, so a later throw would leave the damage on disk (for
	// the name collision, a dropped `CREATE INDEX` line in the catalog entry).
	//
	// Order is load-bearing. The duplicate-constraint test runs FIRST because it compares
	// the constraint itself (its column set), which both backends carry, while the
	// index-name test compares a backing structure only the memory backend materializes —
	// letting the latter rule first made the two backends disagree on a plain duplicate
	// and reported it as a collision with an index the user never created.
	//
	// Both take the stored (possibly minted) name: the duplicate test reads a `_uc_` mint
	// as unnamed, and the index-name test must judge the name the structure will take.
	if (constraint.type === 'unique') {
		const columnNames = (constraint.columns ?? []).map(c => c.name);
		const operation = `add ${declaredName ? `constraint '${declaredName}'` : 'UNIQUE constraint'} to table '${tableSchema.name}'`;
		assertUniqueConstraintNotDuplicated(tableSchema, constraint.name, columnNames, operation);
		assertUniqueConstraintIndexNameFree(tableSchema, constraint.name, columnNames, operation);
	}

	// A CHECK is validated against the existing rows HERE, engine-side and pre-dispatch,
	// rather than by each module: the UNIQUE and FOREIGN KEY arms of the memory and store
	// modules each scan, but their CHECK arms were schema-only — two modules, one omission
	// each, and any third-party module inherits the same trap. Same pre-dispatch reasoning
	// as the FK and UNIQUE guards above (nothing is mutated yet, so a rejection needs no
	// unwind and persists nothing), plus one more that is load-bearing — see
	// `rejectCheckViolatedByExistingRows`. When the module delegates the scan
	// (`delegatesAddCheckValidation`), its answer carries the CHECK's state, so whether the
	// rows were judged here is not needed below.
	if (constraint.type === 'check') {
		await rejectCheckViolatedByExistingRows(
			rctx.db,
			tableSchema,
			buildCheckConstraintSchema(constraint, tableSchema.checkConstraints.length, collectTableConstraintNames(tableSchema)),
			describeAddCheck(declaredName),
		);
	}

	// `ddl` marks this call as the statement's own action — unlike the per-inline-constraint
	// installs `runAddColumn` makes through the same arm, which pass none and stay silent.
	const restoring = rctx.db._isSchemaUnwinding();
	const change: SchemaChangeInfo = { type: 'addConstraint', constraint, ddl: sql, ...(restoring ? { restoring: true as const } : {}) };
	const updatedTableSchema = await module.alterTable(rctx.db, tableSchema.schemaName, tableSchema.name, change);

	// What the module's scan did not judge — a foreign key with `foreign_keys` off, anything an
	// unwind restores — is registered unverified.
	const registeredSchema = schema.addTable(withEngineGeneratedColumnGraph(rctx.db, carryOntoAlterResult(
		rctx.db, tableSchema, updatedTableSchema, change, unscannedAddedConstraint(rctx.db, constraint.type, constraint.name, restoring))));

	rctx.db.schemaManager.getChangeNotifier().notifyChange({
		type: 'table_modified',
		schemaName: tableSchema.schemaName,
		objectName: tableSchema.name,
		oldObject: tableSchema,
		newObject: registeredSchema,
	});

	emitAlterSchemaEvent(rctx, tableSchema, {
		type: 'alter', objectType: 'table',
		objectName: tableSchema.name,
		ddl: sql,
	});

	log('Added %s constraint %s to table %s.%s',
		constraint.type, constraint.name || 'unnamed', tableSchema.schemaName, tableSchema.name);

	return null;
}

/**
 * Rejects `ADD CONSTRAINT … CHECK` when a row already in the table violates it — with
 * `CONSTRAINT`, leaving the catalog, the module's cached schema and any persistence
 * exactly as they were. Shared by both arms above. When only a row a rollback could
 * restore violates it (a committed row the transaction deleted, or one an open
 * savepoint still holds), the refusal is `BUSY` instead: DDL survives that rollback,
 * the row comes back, and the lift below would hide it. `ddl` names the statement for
 * that refusal (`describeAddCheck`).
 *
 * MUST run before the constraint is declared anywhere the planner can see it — ahead of
 * `module.alterTable` (which updates the module's cached schema) and of `schema.addTable`
 * (the catalog swap). The optimizer trusts a declared CHECK as a proven fact about every
 * stored row and lifts it into domain constraints, so `ruleFilterContradiction` would fold
 * the validation scan's own `where not (<expr>)` to nothing and the scan would pass
 * vacuously — trusting the very thing it is testing. That lift is also WHY the validation
 * exists: without it a violating row does not merely sit there contradicting the schema,
 * it disappears from every query that asks for it (`select … where n <= 0` folds to
 * empty under a lifted `check (n > 0)`). `runAddColumn` documents the identical discipline
 * for its inline CHECKs (`alter-table.ts`, the column-only schema registration).
 *
 * A module declaring `delegatesAddCheckValidation` takes this judgement over — same shape
 * as `delegatesNotNullBackfill` gating `validateNotNullBackfill`. The scan is skipped, and
 * the state of the one CHECK records that the engine established nothing: the module's
 * answer carries it on the module-routed arm, and the engine marks it unverified where no
 * module judged the rows (the engine-side arm, `apply schema`'s re-check). Returns whether
 * the rows were judged ({@link engineJudgesAddedCheck}), so each caller knows when it owes
 * that mark. The scan itself (`new.` resolution, `old.` conjunct screen) is the one every
 * existing-row CHECK path shares; the row-invariant (operation-mask) gate in front of
 * it is the ALTER paths' — see `validateRowInvariantChecksOverExistingRows`.
 *
 * Also stands down during a failed `apply schema`'s unwind (`Database._setSchemaUnwinding`):
 * the CHECK is one the table already had, and the target is the pre-apply state whether or
 * not its rows, or the tables it reads, would pass a fresh check.
 *
 * `apply schema` also calls this, after a plan that recreated what a CHECK reads
 * (`runStepsWithUndoJournal`), and there the CHECK is already declared. The "before it is
 * declared" rule above does not bind that caller, because the fold it prevents needs the scan's
 * predicate proved false from the declared facts. Such a CHECK reads a subquery, which is never
 * lifted (`planner/analysis/check-extraction.ts`), so the conjunct reading it stays unproved.
 */
export async function rejectCheckViolatedByExistingRows(
	db: Database,
	tableSchema: TableSchema,
	check: RowConstraintSchema,
	ddl: string,
): Promise<boolean> {
	if (!engineJudgesAddedCheck(db, tableSchema)) return false;
	await validateRowInvariantChecksOverExistingRows(db, tableSchema, [check], ddl);
	return true;
}

/**
 * Whether the engine scans `tableSchema`'s stored rows for a CHECK being installed over them:
 * not during a failed `apply schema`'s unwind, and not for a module declaring
 * `delegatesAddCheckValidation`. The one decision behind every caller of
 * {@link rejectCheckViolatedByExistingRows}, so the scan and the state each caller registers
 * cannot disagree.
 */
function engineJudgesAddedCheck(db: Database, tableSchema: TableSchema): boolean {
	if (db._isSchemaUnwinding()) return false;
	return requireVtabModule(tableSchema).getCapabilities?.().delegatesAddCheckValidation !== true;
}
