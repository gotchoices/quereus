import type { Database } from '../core/database.js';
import type { TableSchema, ForeignKeyConstraintSchema } from '../schema/table.js';
import { resolveReferencedColumnsForEnforcement } from '../schema/table.js';
import { propagatedOperation, restrictReachable } from '../schema/fk-propagation.js';
import type { Row, SqlValue } from '../common/types.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import { createLogger } from '../common/logger.js';
import { compareSqlValues } from '../util/comparison.js';
import { expressionToString, quoteIdentifier } from '../emit/ast-stringify.js';
import { rejectDeclaredColumnBodyWrites } from '../planner/building/reject-stored-body-writes.js';
import type { LensSlot } from '../schema/lens.js';
import { resolveSlotBasisSource } from '../schema/lens-prover.js';
import {
	findLogicalParentFkRefs,
	isPropagatingFkAction,
	isRestrictFkAction,
	logicalToBasisColumnMap,
	matchingBasisFksForLensRef,
	basisFksOverriddenByDivergentLensFk,
	raiseUnenforceableLogicalParentFk,
	type LensFkAction,
	type LogicalParentFkRef,
} from '../schema/lens-fk-discovery.js';
import {
	type FkColumnMatch,
	fkColumnMatch,
	physicalFkColumnMatches,
	fkMatchWhere,
	anyReferencedColumnChanged,
} from './fk-column-match.js';

const log = createLogger('runtime:fk-actions');

/**
 * {@link fkColumnMatch} for each column of a logical (lens) FK: the logical child
 * column against the logical parent column it references — the pair the lens
 * child-side check compares. A column that does not resolve falls back to the bare
 * logical name and a bare parameter under value identity.
 *
 * Exported for the multi-table-parent logical-row seam
 * (`runtime/lens-parent-fk-logical-rows.ts`), which builds the matches once per key per
 * execution rather than off a basis write row.
 */
export function lensFkColumnMatches(ref: LogicalParentFkRef, parentSlot: LensSlot): FkColumnMatch[] {
	const childTable = ref.childSlot.logicalTable;
	const parentTable = parentSlot.logicalTable;
	return ref.fk.columns.map((childIdx, i) => {
		const childCol = childTable.columns[childIdx];
		const parentIdx = parentTable.columnIndexMap.get(ref.parentLogicalColumns[i].toLowerCase());
		const parentCol = parentIdx === undefined ? undefined : parentTable.columns[parentIdx];
		if (!childCol || !parentCol) {
			return { childOperand: quoteIdentifier(ref.childLogicalColumns[i]), keyParam: '?', keyEquality: undefined, comparesBareChildColumn: true };
		}
		return fkColumnMatch(childCol, parentCol);
	});
}

/**
 * Which inbound foreign keys a parent-side site enforces: RESTRICT keys, the propagating ones
 * (cascade, set null, set default), or every one — a site that gates the whole parent-side pass.
 */
export type ParentSideFkWork = 'restrict' | 'actions' | 'all';

function isRestrictOnDelete(fk: ForeignKeyConstraintSchema): boolean { return fk.onDelete === 'restrict'; }
function isRestrictOnUpdate(fk: ForeignKeyConstraintSchema): boolean { return fk.onUpdate === 'restrict'; }
function propagatesOnDelete(fk: ForeignKeyConstraintSchema): boolean { return fk.onDelete !== 'restrict'; }
function propagatesOnUpdate(fk: ForeignKeyConstraintSchema): boolean { return fk.onUpdate !== 'restrict'; }

/** The inbound keys `work` covers for `operation`; `undefined` covers every one. */
function keysCoveredBy(work: ParentSideFkWork, operation: 'delete' | 'update'): ((fk: ForeignKeyConstraintSchema) => boolean) | undefined {
	switch (work) {
		case 'all': return undefined;
		case 'restrict': return operation === 'delete' ? isRestrictOnDelete : isRestrictOnUpdate;
		case 'actions': return operation === 'delete' ? propagatesOnDelete : propagatesOnUpdate;
	}
}

/**
 * Whether `foreign_keys` is on, for a per-row parent-side site about to skip its `work` when it
 * is not. When it is off, first marks unverified each foreign key referencing `parentTable` that
 * `work` covers for `operation` and that this row can orphan: every one for a DELETE, those whose
 * referenced values differ between `oldRow` and `newRow` for an UPDATE (compared binary, so a
 * collation-equal change still marks). Once those keys are unverified it costs the reverse-index
 * lookup, a scan of its entries and one closure, so per-row sites can call it.
 *
 * A DML statement: with the option off when an execution starts, the executor has already marked
 * every key the statement can break (`DmlExecutorNode.breakableForeignKeys`), so this only matters
 * when the option is switched off between pulls of a statement already running. A maintenance
 * write of a maintained table has no such plan, so its gate (`enforceParentSideReferentialActions`,
 * `work = 'all'`) is what marks.
 *
 * NOTE: the cascade sites run after the row's write, so for a mid-execution toggle the mark lands
 * after the write (still inside the statement's lock hold). If that path ever matters, make the
 * runtime sites read the execution's own value of the option instead of the live one.
 */
export function parentSideForeignKeysEnforced(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	work: ParentSideFkWork,
	oldRow: Row,
	newRow: Row | undefined,
): boolean {
	if (db.options.getBooleanOption('foreign_keys')) return true;
	const covers = keysCoveredBy(work, operation);
	const sm = db.schemaManager;
	const inbound = sm.getReferencingForeignKeys(parentTable.schemaName, parentTable.name);
	sm._markForeignKeysUnverified(inbound, operation === 'delete' || newRow === undefined
		? covers
		: fk => (covers === undefined || covers(fk)) && referencedValuesDiffer(fk, parentTable, oldRow, newRow));
	return false;
}

/** Whether any of `fk`'s parent columns holds a different value (binary) in the two images; a parent column that does not resolve counts as changed. */
function referencedValuesDiffer(fk: ForeignKeyConstraintSchema, parentTable: TableSchema, oldRow: Row, newRow: Row): boolean {
	const names = fk.referencedColumnNames;
	if (!names || names.length === 0) {
		return parentTable.primaryKeyDefinition.some(({ index }) => compareSqlValues(oldRow[index], newRow[index]) !== 0);
	}
	return names.some(name => {
		const index = parentTable.columnIndexMap.get(name.toLowerCase());
		return index === undefined || compareSqlValues(oldRow[index], newRow[index]) !== 0;
	});
}

/**
 * Executes cascading foreign key actions when a parent row is deleted or updated.
 *
 * @param db Database instance
 * @param parentTable Parent table schema being mutated
 * @param operation 'delete' or 'update'
 * @param oldRow The old row values from the parent table
 * @param newRow The new row values (undefined for delete)
 * @param lensRouted Whether this basis write was routed through a lens view. The
 *   divergent-basis-FK suppression (a logical FK overriding the physical basis action)
 *   applies ONLY then; a basis-direct write (`false`) bears its physical basis FK action
 *   unsuppressed — see {@link executeForeignKeyActionsAndLens}.
 * @param visitedTables Set of table names already visited (for cycle detection)
 */
export async function executeForeignKeyActions(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
	lensRouted = false,
	visitedTables?: Set<string>,
): Promise<void> {
	if (!parentSideForeignKeysEnforced(db, parentTable, operation, 'actions', oldRow, newRow)) return;

	const visited = visitedTables ?? new Set<string>();
	const parentKey = `${parentTable.schemaName}.${parentTable.name}`.toLowerCase();

	if (visited.has(parentKey)) {
		throw new QuereusError(
			`Foreign key cascade cycle detected involving table '${parentTable.name}'`,
			StatusCode.CONSTRAINT
		);
	}
	visited.add(parentKey);

	// Basis FKs a divergent non-RESTRICT logical FK overrides — their physical action is
	// suppressed here so the logical action (fired by the lens walker) governs alone.
	// ONLY for a lens-routed write: a basis-direct write bears no logical FK semantics, so
	// its physical basis action must run unsuppressed (else the cascade is dropped entirely
	// once the lens walker is gated off). Cheap-empty otherwise.
	const suppressed = lensRouted
		? basisFksOverriddenByDivergentLensFk(parentTable, operation, db.schemaManager)
		: new Set<ForeignKeyConstraintSchema>();

	try {
		// Find all child tables with FKs referencing this parent. The reverse FK index is keyed
		// on the referenced schema.table, so the two discovery filters (referencedTable /
		// targetSchema match) are satisfied by the lookup and drop out; the per-FK body is
		// unchanged. The index returns the shared empty array (the O(1) gate) when nothing
		// references this parent — the common case short-circuits with no allocation.
		for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys(parentTable.schemaName, parentTable.name)) {
			const action = operation === 'delete' ? fk.onDelete : fk.onUpdate;

			// RESTRICT is handled by parent-side constraint checks, not actions
			if (action === 'restrict') continue;

			// Suppressed: a divergent non-RESTRICT logical FK over the same columns
			// replaces this basis action (the lens walker fires the logical action).
			if (suppressed.has(fk)) continue;

			// A count mismatch means the cascade cannot be aimed at the child rows —
			// raise rather than skip, which would leave orphans behind a CASCADE.
			const parentColIndices = resolveReferencedColumnsForEnforcement(fk, parentTable, childTable);
			const matches = physicalFkColumnMatches(childTable, fk, parentTable, parentColIndices);

			// UPDATE: an ON UPDATE action propagates a change to the parent's REFERENCED
			// columns, so an update that leaves them alone must not touch the child at
			// all. Without this the child DML re-issues unconditionally: SET DEFAULT /
			// SET NULL silently re-point or null the child, and CASCADE rewrites the
			// child to the value it already holds (a real storage write plus a
			// data-change event with an empty changed-column list). Same short-circuit
			// the RESTRICT sites and the lens walker already apply.
			if (operation === 'update' && newRow !== undefined) {
				if (!anyReferencedColumnChanged(db, parentColIndices, matches, oldRow, newRow)) continue;
			}

			// Get old parent values for the referenced columns
			const oldParentValues = parentColIndices.map(idx => oldRow[idx]);

			// Skip if any old value is NULL (NULLs don't participate in FK matching)
			if (oldParentValues.some(v => v === null || v === undefined)) continue;

			await executeSingleFKAction(
				db, childTable, fk, matches, action, parentColIndices,
				oldParentValues, operation === 'update' ? newRow : undefined,
			);
		}
	} finally {
		visited.delete(parentKey);
	}
}

/**
 * The combined physical + lens FK-action entry point the DML executor fires after
 * every basis row delete/update. Runs the physical {@link executeForeignKeyActions}
 * (cascade / set-null / set-default over declared basis `TableSchema.foreignKeys`)
 * and then the logical dual {@link executeLensForeignKeyActions} (the same actions
 * over a *logical* FK that lives only on a lens slot's `enforced-fk` obligation). A
 * single wrapper keeps the two sites from drifting — wherever a basis row write fires
 * physical FK actions, the logical cascade fires too. The physical half is unconditional;
 * the logical half fires ONLY for a write routed through a lens view (`lensRouted`), so a
 * basis-direct write bears solely its physical (basis-declared) FK semantics — consistent
 * with the plan-time lens RESTRICT collector and logical CHECK, which attach at the lens
 * boundary only. The lens half is a further cheap early return when `foreign_keys` is off
 * or no lens slot is backed by `parentTable`.
 */
export async function executeForeignKeyActionsAndLens(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
	lensRouted = false,
): Promise<void> {
	await executeForeignKeyActions(db, parentTable, operation, oldRow, newRow, lensRouted);
	if (lensRouted) {
		await executeLensForeignKeyActions(db, parentTable, operation, oldRow, newRow);
	}
}

/**
 * Pre-walk the FK action graph rooted at `parentTable` and assert that no
 * RESTRICT child anywhere in the transitive cascade closure blocks the
 * mutation. Reads happen at call time — the caller is responsible for
 * invoking this BEFORE `vtab.update` runs, so OLD-value scans still resolve
 * for backends with rowid-mode FK columns (lamina) where post-mutation
 * scans would dereference through the new parent value.
 *
 * The walk:
 *   1. Runs the existing direct RESTRICT scan
 *      (`assertNoRestrictedChildrenForParentMutation`) for `parentTable`.
 *   2. For each child FK with action `cascade` / `setNull` / `setDefault`
 *      that would propagate a column change (UPDATE: parent's referenced
 *      column changed; DELETE: always), enumerates the matching child
 *      rows and computes the would-be post-cascade row. Recurses with the
 *      child as the new "parent" — for UPDATE with `cascade` the recursion
 *      carries the new FK column values forward; for DELETE the recursion
 *      treats the cascade as another DELETE; SET NULL recurses with the
 *      child's projected new row.
 *   3. Cycle detection via a `visited` set keyed by
 *      `${schemaName}.${tableName}` (matches the existing walker's key).
 *
 * For a basis-direct write the walk reads nothing when the schema shows no RESTRICT
 * key reachable through the propagating keys (`restrictReachable`,
 * `schema/fk-propagation.ts`), and step 2 skips each key whose branch reaches none.
 *
 * `lensRouted` gates the two *logical* FK steps: the lens RESTRICT pre-check (step 1b)
 * and the divergent-basis-FK suppression (in step 1 and step 2). It is `true` only for a
 * write routed through a lens view, and is carried UNCHANGED into the recursion: the
 * nested levels form the transitive closure of *this* write, so a lens-routed top means
 * the whole closure inherits logical FK semantics. This is required to catch a logical
 * RESTRICT below an *agreeing* basis cascade — that basis cascade runs as a basis-direct
 * write at runtime (which never fires the deeper lens RESTRICT) and the agreeing lens
 * cascade is elided (so it never re-enters through the child view either), leaving this
 * pre-walk as the sole enforcer. A basis-direct top write passes `false`, so the whole
 * recursion stays basis-only.
 */
export async function assertTransitiveRestrictsForParentMutation(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
	lensRouted = false,
	visited?: Set<string>,
): Promise<void> {
	log('TRANSITIVE entry: parent=%s op=%s lensRouted=%o fk-pragma=%o', parentTable.name, operation, lensRouted, db.options.getBooleanOption('foreign_keys'));
	// Trust-the-origin apply path: RESTRICT is enforced by the origin at its own commit,
	// so the receiver skips it (gating cascade-action propagation is intentionally NOT here).
	if (db._isFkRestrictSuppressed()) return;
	if (!parentSideForeignKeysEnforced(db, parentTable, operation, 'restrict', oldRow, newRow)) return;
	// The schema shows no RESTRICT anywhere along the propagation chain, so every read
	// below would be wasted. Basis graph only: a lens-routed write adds the logical
	// RESTRICT pre-check and divergent-key suppression, which that graph does not see.
	if (!lensRouted && !restrictReachable(db.schemaManager, parentTable, operation)) return;

	const visitedSet = visited ?? new Set<string>();
	const parentKey = `${parentTable.schemaName}.${parentTable.name}`.toLowerCase();
	if (visitedSet.has(parentKey)) return;
	visitedSet.add(parentKey);

	try {
		// Step 1: direct RESTRICT scan for this parent. The divergent-basis-FK suppression
		// inside it applies only when this top-level write is lens-routed (a basis-direct
		// write bears its physical basis RESTRICT unsuppressed).
		log('TRANSITIVE step1: parent=%s op=%s', parentTable.name, operation);
		await assertNoRestrictedChildrenForParentMutation(db, parentTable, operation, oldRow, newRow, lensRouted);

		// Step 1b: lens RESTRICT pre-check — the logical dual, keyed off the *logical* FK
		// action. Fired here (pre-basis-op, riding the same pre-mutation timing) so a logical
		// RESTRICT over a non-restrict basis FK observes the pre-cascade child state, which a
		// deferred commit-time `NOT EXISTS` cannot. ONLY for a lens-routed write — a logical FK
		// governs only writes through the lens; a basis-direct write bears no logical RESTRICT.
		// Direct (non-recursive): transitivity through basis cascades rides this enclosing walk
		// (a nested basis cascade re-enters the DML executor as a basis-direct write — its own
		// `lensRouted = false`; a genuine logical cascade re-enters through the child *view* and
		// gets a fresh `lensRouted = true`, so logical transitivity is preserved either way).
		if (lensRouted) {
			await assertLensRestrictsForParentMutation(db, parentTable, operation, oldRow, newRow);
		}

		// Step 2: recurse through cascading children that would propagate a
		// referenced-column change. For each FK whose action would rewrite or
		// delete child rows, scan the matching children NOW (pre-mutation, so
		// the parent's OLD values still resolve), compute the projected child
		// row, and recurse with that child as the new "parent".

		// Basis cascading FKs a divergent non-RESTRICT logical FK overrides — skip them in
		// the recursion: the physical cascade they walk will not run (the logical action
		// replaces it), and the logical action's own transitivity is enforced when its
		// child-view DML re-enters this walk at the next level. ONLY for a lens-routed write
		// (else the basis cascade governs unsuppressed and must be walked).
		const suppressed = lensRouted
			? basisFksOverriddenByDivergentLensFk(parentTable, operation, db.schemaManager)
			: new Set<ForeignKeyConstraintSchema>();

		// The reverse FK index is keyed on the referenced schema.table, so the two discovery
		// filters (referencedTable / targetSchema match) are satisfied by the lookup and drop
		// out; the per-FK body below is unchanged.
		for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys(parentTable.schemaName, parentTable.name)) {
			const action = operation === 'delete' ? fk.onDelete : fk.onUpdate;
			const childOp = propagatedOperation(operation, action);
			if (childOp === undefined) continue;

			// Suppressed: the logical action replaces this basis cascade, so the
			// physical cascade it would walk never runs — do not recurse through it.
			if (suppressed.has(fk)) continue;

			// Prunes a cascade-only branch when a RESTRICT sits on some other branch.
			if (!lensRouted && !restrictReachable(db.schemaManager, childTable, childOp)) continue;

			// Raises on a column-count mismatch, as every other enforcement site does.
			const parentColIndices = resolveReferencedColumnsForEnforcement(fk, parentTable, childTable);
			const matches = physicalFkColumnMatches(childTable, fk, parentTable, parentColIndices);

			// MATCH SIMPLE: NULL parent values cannot be referenced.
			const oldParentValues = parentColIndices.map(idx => oldRow[idx]) as SqlValue[];
			if (oldParentValues.some(v => v === null || v === undefined)) continue;

			// UPDATE-only short-circuit: skip if no referenced parent column changed.
			let newParentValues: SqlValue[] | undefined;
			if (operation === 'update' && newRow !== undefined) {
				if (!anyReferencedColumnChanged(db, parentColIndices, matches, oldRow, newRow)) continue;
				newParentValues = parentColIndices.map(idx => newRow[idx]) as SqlValue[];
			}

			// Scan child rows that match the OLD parent values.
			const whereClause = fkMatchWhere(matches);
			const schemaPrefix = childTable.schemaName.toLowerCase() !== 'main'
				? `${quoteIdentifier(childTable.schemaName)}.`
				: '';
			const sql = `select * from ${schemaPrefix}${quoteIdentifier(childTable.name)} where ${whereClause}`;

			log('TRANSITIVE pre-walk: %s with params %o', sql, oldParentValues);

			// Cached internal statement leased for the whole scan (compiled once per
			// shape, not re-prepared per parent row). The recursion inside this loop
			// can re-enter with the SAME SQL text (self-referential / diamond FK graph)
			// while this statement is still iterating — that re-entry hits the cache's
			// busy-guard and gets its own fresh one-shot statement, never this live
			// cursor. See InternalStatementCache.iterate.
			for await (const childOldRow of db._internalStatementCache.iterate(sql, oldParentValues)) {
				let childNewRow: Row | undefined;

				if (action === 'cascade' && operation === 'delete') {
					childNewRow = undefined;
				} else if (action === 'cascade' && operation === 'update' && newParentValues) {
					const next = [...(childOldRow as Row)] as SqlValue[];
					for (let i = 0; i < fk.columns.length; i++) {
						next[fk.columns[i]] = newParentValues[i];
					}
					childNewRow = next as Row;
				} else if (action === 'setNull') {
					const next = [...(childOldRow as Row)] as SqlValue[];
					for (let i = 0; i < fk.columns.length; i++) {
						next[fk.columns[i]] = null;
					}
					childNewRow = next as Row;
				} else if (action === 'setDefault') {
					// SET DEFAULT recursion: pass the child OLD row as both
					// old and new. The recursion's column-change short-circuit
					// will treat this as "no FK column moved" and the per-target
					// cascade SQL (executeSingleFKAction) still fires its own
					// RESTRICT enforcement for non-rowid-chained backends. This
					// matches the coverage gap SET DEFAULT already has in
					// rowid-chained backends — no regression beyond status quo.
					childNewRow = childOldRow as Row;
				} else {
					continue;
				}

				// Recurse carrying the SAME `lensRouted`: the nested levels are the
				// transitive closure of *this* write, so when the top-level write is
				// lens-routed every level inherits the logical FK semantics. This is
				// load-bearing for a logical RESTRICT sitting below an *agreeing*
				// basis cascade (basis + logical both cascade): at runtime that basis
				// cascade executes as a basis-direct write — which does NOT fire the
				// deeper lens RESTRICT — and the agreeing lens cascade is elided, so it
				// never re-enters through the child view either. The ONLY place that
				// deeper RESTRICT is caught is this pre-walk recursing with the lens flag
				// still set. For a basis-direct top-level write `lensRouted` is already
				// false, so the recursion correctly stays basis-only throughout.
				await assertTransitiveRestrictsForParentMutation(
					db, childTable, childOp, childOldRow as Row, childNewRow, lensRouted, visitedSet,
				);
			}
		}
	} finally {
		visitedSet.delete(parentKey);
	}
}

/**
 * Backend-agnostic RESTRICT pre-check fired by the runtime DML executor BEFORE
 * a parent DELETE or UPDATE hits the vtab. Mirrors the plan-time `NOT EXISTS`
 * synthesized by `buildParentSideFKChecks`, but uses a direct `select 1 ... limit 1`
 * against the child table so any vtab module sees a consistent enforcement path.
 *
 * The plan-time check remains in force; this runtime pass is defense-in-depth
 * for vtab modules where the embedded subquery's evaluation diverges from a
 * plain row scan (correlation handling, isolation snapshots, predicate
 * pushdown quirks, etc.).
 *
 * No-op when `foreign_keys` is off, when no FK references this parent table
 * with action `'restrict'`, when any old referenced value is NULL (MATCH SIMPLE),
 * or — for UPDATE — when no referenced parent column changed.
 *
 * `lensRouted` gates the divergent-basis-FK suppression: only a write through the lens
 * lets a divergent non-RESTRICT logical FK override (suppress) the basis RESTRICT. A
 * basis-direct write (`false`) enforces its physical basis RESTRICT unsuppressed.
 */
export async function assertNoRestrictedChildrenForParentMutation(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
	lensRouted = false,
): Promise<void> {
	// Trust-the-origin apply path: RESTRICT is enforced by the origin at its own commit,
	// so the receiver skips it (gating cascade-action propagation is intentionally NOT here).
	if (db._isFkRestrictSuppressed()) return;
	if (!parentSideForeignKeysEnforced(db, parentTable, operation, 'restrict', oldRow, newRow)) return;

	// Basis RESTRICT FKs a divergent non-RESTRICT logical FK overrides — their RESTRICT
	// pre-check is suppressed so the parent mutation a logical cascade must complete is
	// not aborted. ONLY for a lens-routed write: a basis-direct write bears no logical FK
	// semantics, so its physical basis RESTRICT must stand unsuppressed. Cheap-empty otherwise.
	const suppressed = lensRouted
		? basisFksOverriddenByDivergentLensFk(parentTable, operation, db.schemaManager)
		: new Set<ForeignKeyConstraintSchema>();

	// The reverse FK index is keyed on the referenced schema.table, so the two discovery
	// filters (referencedTable / targetSchema match) are satisfied by the lookup and drop
	// out; the per-FK body below is unchanged.
	for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys(parentTable.schemaName, parentTable.name)) {
		const action = operation === 'delete' ? fk.onDelete : fk.onUpdate;
		if (action !== 'restrict') continue;

		// Suppressed: a divergent non-RESTRICT logical FK over the same columns
		// replaces this basis RESTRICT (the logical cascade must run, not abort).
		if (suppressed.has(fk)) continue;

		// A count mismatch means RESTRICT cannot be probed — raise rather than skip,
		// which would silently let the parent write through.
		const parentColIndices = resolveReferencedColumnsForEnforcement(fk, parentTable, childTable);
		const matches = physicalFkColumnMatches(childTable, fk, parentTable, parentColIndices);

		// UPDATE: only enforce when at least one referenced parent column changed.
		if (operation === 'update' && newRow !== undefined) {
			if (!anyReferencedColumnChanged(db, parentColIndices, matches, oldRow, newRow)) continue;
		}

		// MATCH SIMPLE: NULL parent values cannot be referenced.
		const oldParentValues = parentColIndices.map(idx => oldRow[idx]) as SqlValue[];
		if (oldParentValues.some(v => v === null || v === undefined)) continue;

		const whereClause = fkMatchWhere(matches);
		const schemaPrefix = childTable.schemaName.toLowerCase() !== 'main'
			? `${quoteIdentifier(childTable.schemaName)}.`
			: '';
		const sql = `select 1 from ${schemaPrefix}${quoteIdentifier(childTable.name)} where ${whereClause} limit 1`;

		log('RESTRICT check (%s): %s with params %o', operation, sql, oldParentValues);

		// Cached internal statement (compiled once per shape) rather than a fresh
		// per-row prepare/finalize — see InternalStatementCache.
		if (await db._internalStatementCache.probe(sql, oldParentValues)) {
			const opName = operation === 'delete' ? 'DELETE' : 'UPDATE';
			throw new QuereusError(
				`FOREIGN KEY constraint failed: ${opName} on '${parentTable.name}' violates RESTRICT from '${childTable.name}'`,
				StatusCode.CONSTRAINT,
			);
		}
	}
}

/**
 * Runs `fn` (a cascade child-DML re-entry) with the Database's cascade-reentry
 * flag set, restoring the prior value in a `finally`. Wraps every physical + lens
 * cascade child write (cascade DELETE / UPDATE, SET NULL, SET DEFAULT) so a host
 * vtab can tell Quereus's own cascade re-entry from a direct user DML on the same
 * child table — see {@link Database._setFkCascadeReentry}. Save-and-restore (never
 * a blind reset to false) keeps nesting correct: an inner cascade restores to the
 * outer's `true`, the outermost to `false`, and a thrown cascade still restores the
 * prior value (the flag never latches on across statements).
 */
// NOTE: the flag is per-Database mutable state, held across the `await fn()` window by
// synchronous save/restore. Correct only while statements on one connection do not truly
// interleave (per-connection serialization holds today). The sibling `_fkRestrictSuppressed`
// is only ever set under the apply-path mutex; this flag is set on the general user-DML
// cascade path, so if Quereus ever runs concurrent statements on one Database a flag set by
// one cascade could be observed by an unrelated statement's write during that await gap —
// scope it to the executing statement/connection then.
export async function withFkCascadeReentry<T>(db: Database, fn: () => Promise<T>): Promise<T> {
	const prior = db._setFkCascadeReentry(true);
	try {
		return await fn();
	} finally {
		db._setFkCascadeReentry(prior);
	}
}

/** What a propagating action does to the matched child rows, short of a cascade UPDATE (whose SET binds the parent's new key, {@link fkCascadeUpdateHead}). */
export type FkChildWrite = 'delete' | 'setNull' | 'setDefault';

function fkChildTarget(childTable: TableSchema): string {
	return `${quoteIdentifier(childTable.schemaName)}.${quoteIdentifier(childTable.name)}`;
}

/**
 * The child-table statement a propagating action issues, up to its `WHERE`: `DELETE FROM child`
 * for a delete cascade, or `UPDATE child SET <fk cols> = NULL` / `= (<column default>)`. Shared
 * by the per-row action ({@link executeSingleFKAction}) and the per-statement batch
 * (`flushFkActionBatch`, `fk-statement-batch.ts`), so both issue the same statements and differ
 * only in how the `WHERE` matches the parent keys.
 */
export function fkChildWriteHead(childTable: TableSchema, fk: ForeignKeyConstraintSchema, write: FkChildWrite): string {
	const qualifiedChildTable = fkChildTarget(childTable);
	switch (write) {
		case 'delete':
			return `DELETE FROM ${qualifiedChildTable}`;
		case 'setNull': {
			const setClauses = fk.columns.map(idx => `${quoteIdentifier(childTable.columns[idx].name)} = NULL`).join(', ');
			return `UPDATE ${qualifiedChildTable} SET ${setClauses}`;
		}
		case 'setDefault': {
			const setClauses = fk.columns.map(idx => {
				const col = childTable.columns[idx];
				const defaultVal = col.defaultValue;
				if (defaultVal === null || defaultVal === undefined) {
					return `${quoteIdentifier(col.name)} = NULL`;
				}
				// The default is inlined as a SET value, which no write-time column-body build
				// sees: refuse a nested write here for a catalog-loaded default that skipped
				// the declaration gate.
				rejectDeclaredColumnBodyWrites(defaultVal, { kind: 'default', column: col.name, table: childTable.name });
				// defaultValue is always an AST Expression — stringify it
				return `${quoteIdentifier(col.name)} = (${expressionToString(defaultVal)})`;
			}).join(', ');
			return `UPDATE ${qualifiedChildTable} SET ${setClauses}`;
		}
	}
}

/** One parent row's re-key as ON UPDATE CASCADE carries it to the children: its OLD and NEW referenced-key tuples, in FK column order. */
export interface FkKeyMove {
	readonly oldKey: readonly SqlValue[];
	readonly newKey: readonly SqlValue[];
}

/** A cascade UPDATE's `SET` list and its parameters in textual order. */
interface CascadeSet {
	readonly set: string;
	readonly params: SqlValue[];
}

/**
 * The ON UPDATE CASCADE child statement up to its `WHERE`, with the `SET`'s parameters in textual
 * order. One move binds its new key directly — `UPDATE child SET a = ?, b = ?`, the per-row
 * statement. Several assign each FK column a CASE over the child row's old values, so every child
 * row moves from its own parent's old key to that parent's new key in one simultaneous mapping, the
 * first matching branch winning: `a = case <a op> when ? then ? … else a end` for a one-column key,
 * `a = case when <a op> = ? and <b op> = ? then ? … else a end` per column for a composite one.
 * `matches` must be the operands the statement's `WHERE` compares, so a row the `WHERE` selects
 * always takes a branch; the `else` only guards.
 *
 * Shared by the per-row action ({@link executeSingleFKAction}) and the per-statement batch
 * (`flushFkActionBatch`, `fk-statement-batch.ts`).
 */
export function fkCascadeUpdateHead(
	childTable: TableSchema,
	fk: ForeignKeyConstraintSchema,
	matches: readonly FkColumnMatch[],
	moves: readonly FkKeyMove[],
): { head: string; params: SqlValue[] } {
	const columns = fk.columns.map(idx => quoteIdentifier(childTable.columns[idx].name));
	const { set, params } = moves.length === 1
		? directCascadeSet(columns, moves[0])
		: columns.length === 1
			? simpleCaseCascadeSet(columns[0], matches[0], moves)
			: searchedCaseCascadeSet(columns, matches, moves);
	return { head: `UPDATE ${fkChildTarget(childTable)} SET ${set}`, params };
}

function directCascadeSet(columns: readonly string[], move: FkKeyMove): CascadeSet {
	return { set: columns.map(column => `${column} = ?`).join(', '), params: [...move.newKey] };
}

/**
 * The simple CASE compares its base with each `when` exactly as `<op> = ?` does (collation and
 * type routing included, `buildCaseMatcher` in runtime/emit/case.ts), and measured about four
 * times cheaper per branch tried than the searched form. Each `when` binds an old parent key, so
 * it carries the key's type ({@link FkColumnMatch.keyParam}); each `then` binds a new one, which
 * the UPDATE converts to the child column's type on assignment.
 */
function simpleCaseCascadeSet(column: string, match: FkColumnMatch, moves: readonly FkKeyMove[]): CascadeSet {
	const branches = moves.map(() => `when ${match.keyParam} then ?`).join(' ');
	return {
		set: `${column} = case ${match.childOperand} ${branches} else ${column} end`,
		params: moves.flatMap(move => [move.oldKey[0], move.newKey[0]]),
	};
}

function searchedCaseCascadeSet(columns: readonly string[], matches: readonly FkColumnMatch[], moves: readonly FkKeyMove[]): CascadeSet {
	const branches = moves.map(() => `when ${fkMatchWhere(matches)} then ?`).join(' ');
	const params: SqlValue[] = [];
	const set = columns.map((column, i) => {
		for (const move of moves) params.push(...move.oldKey, move.newKey[i]);
		return `${column} = case ${branches} else ${column} end`;
	}).join(', ');
	return { set, params };
}

async function executeSingleFKAction(
	db: Database,
	childTable: TableSchema,
	fk: ForeignKeyConstraintSchema,
	matches: readonly FkColumnMatch[],
	action: 'cascade' | 'setNull' | 'setDefault',
	parentColIndices: number[],
	oldParentValues: SqlValue[],
	newRow: Row | undefined,
): Promise<void> {
	const whereClause = fkMatchWhere(matches);

	// NOTE: a cascade branches purely on `newRow === undefined` to tell cascade DELETE
	// from cascade UPDATE. Every current caller passes operation === 'update' with
	// a defined `newRow` (see the three UPDATE sites in emit/dml-executor.ts) — if a
	// future caller ever invoked executeForeignKeyActions with operation: 'update'
	// and no newRow, this would silently issue a child DELETE instead.
	if (action === 'cascade' && newRow !== undefined) {
		// CASCADE UPDATE: update child FK columns to new parent values
		const move: FkKeyMove = { oldKey: oldParentValues, newKey: parentColIndices.map(idx => newRow[idx]) };
		const { head, params: setParams } = fkCascadeUpdateHead(childTable, fk, matches, [move]);
		const sql = `${head} WHERE ${whereClause}`;
		const params = [...setParams, ...oldParentValues];
		log('CASCADE UPDATE: %s with params %o', sql, params);
		await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, params));
		return;
	}

	const sql = `${fkChildWriteHead(childTable, fk, action === 'cascade' ? 'delete' : action)} WHERE ${whereClause}`;
	log('%s: %s with params %o', action, sql, oldParentValues);
	await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, oldParentValues));
}

// ---------------------------------------------------------------------------
// Lens cascade walker — the logical dual of executeForeignKeyActions.
//
// A logical FK lives only on a child lens slot's `enforced-fk` obligation (on no
// basis table), so executeForeignKeyActions — which scans declared
// `TableSchema.foreignKeys` — never sees it. When a lens-backed logical *parent* is
// deleted / re-keyed, the basis op runs but no logical cascade fires. This walker is
// fired (via executeForeignKeyActionsAndLens) right after each basis row write: it
// reverse-maps the basis parent table to the logical parent slot(s) it backs,
// discovers the referencing logical FKs, and — for the non-RESTRICT actions
// (cascade / set-null / set-default) — issues the propagating DML against the logical
// child *view*. Issuing against the view (not the basis child) re-enters the full
// lens write path, so the child's own constraints + any nested logical cascade fire,
// exactly as a user-issued `delete from x.child` would. Recursion + termination work
// identically to executeSingleFKAction's SQL-issuing path: each cascade is a real
// nested statement and a cycle terminates by data exhaustion.
// ---------------------------------------------------------------------------

/**
 * Propagates the non-RESTRICT parent-side actions (cascade / set-null / set-default)
 * of a *logical* FK through the lens when a lens-backed logical parent is deleted or
 * updated. The logical dual of {@link executeForeignKeyActions}.
 *
 * No-op (early return) when `foreign_keys` is off, or when the O(1)
 * `SchemaManager.basisTableBacksLogicalParentFk` gate says `basisParentTable` backs no
 * logical-FK-referenced parent slot — so non-lens DML pays one `Set.has`, not a scan
 * over the lens slots. On a gate hit the reverse-map slot scan below is the
 * confirmation: it walks every lens slot whose single basis spine is `basisParentTable`
 * (a multi-source / decomposition parent resolves to no single spine and never matches —
 * it is enforced at the logical-row seam instead, so the gate's wider membership, which
 * counts every basis relation a parent slot reads, only over-reports here: the scan runs
 * and finds no slot).
 */
export async function executeLensForeignKeyActions(
	db: Database,
	basisParentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
): Promise<void> {
	// Nothing to mark when skipping: a logical FK is never read by the optimizer (a logical
	// table is a view; reads plan over its basis), and the basis keys mark at their own sites.
	if (!db.options.getBooleanOption('foreign_keys')) return;

	const sm = db.schemaManager;
	// O(1) gate: nothing below can match when this basis table backs no logical-FK
	// parent slot — skip the slot scan entirely (the common non-lens / no-logical-FK case).
	if (!sm.basisTableBacksLogicalParentFk(basisParentTable.schemaName, basisParentTable.name)) return;

	const basisNameLower = basisParentTable.name.toLowerCase();
	const basisSchemaLower = basisParentTable.schemaName.toLowerCase();

	// Reverse-map basis → logical parent slots: every lens slot whose single basis
	// spine is `basisParentTable` (usually 0 or 1). A multi-source / decomposition
	// parent resolves to no single spine and never matches (documented boundary).
	for (const schema of sm._getAllSchemas()) {
		for (const parentSlot of schema.getAllLensSlots()) {
			const basis = resolveSlotBasisSource(parentSlot, sm);
			if (!basis) continue;
			if (basis.name.toLowerCase() !== basisNameLower) continue;
			if (basis.schemaName.toLowerCase() !== basisSchemaLower) continue;
			await executeLensFkActionsForParentSlot(db, parentSlot, basisParentTable, operation, oldRow, newRow);
		}
	}
}

/**
 * Resolves a logical parent FK ref's referenced OLD (and, for UPDATE, NEW) values off the
 * basis parent write row — the extraction + skip logic shared by the lens cascade walker
 * ({@link executeLensFkActionsForParentSlot}) and the lens RESTRICT pre-check
 * ({@link assertLensRestrictsForParentMutation}), factored out so the two paths cannot drift.
 *
 * Maps each logical parent referenced column → its basis column (via `parentMap`) → basis
 * index, and reads the values off `oldRow` / `newRow` by basis index. Also returns the
 * ref's {@link FkColumnMatch}es, which the UPDATE short-circuit and the caller's child
 * statement both compare under. Returns `undefined` (⇒ skip this ref) when:
 *  - a referenced column has no plain basis projection (cannot read its basis value);
 *  - MATCH SIMPLE: any OLD referenced value is NULL (participates in no FK match); or
 *  - UPDATE: no referenced parent column actually changed ({@link anyReferencedColumnChanged}).
 */
function resolveLensFkParentReferencedValues(
	db: Database,
	ref: LogicalParentFkRef,
	parentSlot: LensSlot,
	parentMap: Map<string, string>,
	basisParentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow: Row | undefined,
): { oldParentValues: SqlValue[]; newParentValues?: SqlValue[]; matches: FkColumnMatch[] } | undefined {
	// Logical referenced column → basis column → basis index. A column with no plain basis
	// projection disqualifies the ref (cannot read its basis value).
	const basisIndices: number[] = [];
	for (const logicalCol of ref.parentLogicalColumns) {
		const basisColName = parentMap.get(logicalCol.toLowerCase());
		const basisIdx = basisColName !== undefined
			? basisParentTable.columnIndexMap.get(basisColName.toLowerCase())
			: undefined;
		if (basisIdx === undefined) return undefined;
		basisIndices.push(basisIdx);
	}

	// MATCH SIMPLE: a NULL referenced value participates in no FK match.
	const oldParentValues = basisIndices.map(i => oldRow[i]) as SqlValue[];
	if (oldParentValues.some(v => v === null || v === undefined)) return undefined;

	// UPDATE short-circuit: skip when no referenced parent column actually changed.
	const matches = lensFkColumnMatches(ref, parentSlot);
	let newParentValues: SqlValue[] | undefined;
	if (operation === 'update' && newRow !== undefined) {
		if (!anyReferencedColumnChanged(db, basisIndices, matches, oldRow, newRow)) return undefined;
		newParentValues = basisIndices.map(i => newRow[i]) as SqlValue[];
	}

	return { oldParentValues, newParentValues, matches };
}

/**
 * Fires the logical cascade for one logical parent slot backed by `basisParentTable`.
 * For each referencing logical FK with a non-RESTRICT op-action it: elides when an
 * equivalent basis FK with an **agreeing** op-action already propagates over the basis
 * (a divergent basis action is instead suppressed and the logical action wins — see
 * {@link basisFksOverriddenByDivergentLensFk}), applies MATCH SIMPLE + the UPDATE
 * referenced-column-change short-circuit, and issues the logical-child DML.
 */
async function executeLensFkActionsForParentSlot(
	db: Database,
	parentSlot: LensSlot,
	basisParentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow: Row | undefined,
): Promise<void> {
	const sm = db.schemaManager;
	const { refs, unenforceable } = findLogicalParentFkRefs(parentSlot, sm);
	// A propagating key whose columns do not line up cannot be aimed at the child rows —
	// raise rather than skip, which would leave orphans behind a CASCADE.
	raiseUnenforceableLogicalParentFk(unenforceable, operation, isPropagatingFkAction);
	if (refs.length === 0) return;

	// Maps each logical parent referenced column → its basis column, so the OLD/NEW
	// referenced values can be read off the basis write row by basis index.
	const parentMap = logicalToBasisColumnMap(parentSlot);

	for (const ref of refs) {
		const { fk } = ref;
		const rawAction = operation === 'delete' ? fk.onDelete : fk.onUpdate;
		if (!isPropagatingFkAction(rawAction)) continue;
		const action: LensFkAction = rawAction;

		// Action-aware elision (compose with the physical walker): elide the lens cascade
		// only when an equivalent basis FK exists whose op-action AGREES with the logical
		// action — then the physical executeForeignKeyActions already propagates the same
		// action over the basis (and the logical view reflects it), so firing on top would
		// double-mutate. When the matches DIVERGE (e.g. logical set-null over basis cascade,
		// or logical cascade over basis restrict) the logical action wins: the basis FK is
		// suppressed at every enforcement site (basisFksOverriddenByDivergentLensFk) and the
		// lens cascade fires here. With no match the basis enforces nothing ⇒ fire. The two
		// halves are exact complements in the single-equivalent-basis-FK case (one action).
		const matches = matchingBasisFksForLensRef(ref, parentSlot, basisParentTable, sm);
		const agree = matches.length > 0
			&& matches.every(m => (operation === 'delete' ? m.onDelete : m.onUpdate) === action);
		if (agree) {
			log('lens cascade %s on %s: elided — basis child carries an AGREEING equivalent FK (the physical walker propagates over the basis)',
				fk.name ?? '<anon>', parentSlot.logicalTable.name);
			continue;
		}

		// Read the parent's referenced OLD (and NEW) values off the basis row, applying the
		// shared MATCH SIMPLE + UPDATE referenced-column-change skip rules. `undefined` ⇒
		// skip this ref (unmappable column, NULL referenced value, or no key change).
		const values = resolveLensFkParentReferencedValues(db, ref, parentSlot, parentMap, basisParentTable, operation, oldRow, newRow);
		if (!values) continue;

		await issueLensFkAction(db, ref, values.matches, action, operation, values.oldParentValues, values.newParentValues);
	}
}

/**
 * Issues the propagating DML against the logical child *view* — the logical dual of
 * {@link executeSingleFKAction}. Uses the logical child schema / table / column names
 * and binds the OLD parent values (and NEW for cascade-update) as parameters (never
 * inlined). The default for SET DEFAULT is the **logical** child column's
 * `defaultValue` AST (stringified), or NULL when none. Because the target is the
 * registered logical view, the DML re-enters the lens write path and its own
 * constraints + nested cascades fire.
 *
 * Exported so the multi-table-parent logical-row seam
 * (`runtime/lens-parent-fk-logical-rows.ts`) issues the identical DML — only where the
 * OLD / NEW key values came from differs (a captured logical row rather than a basis
 * write row). A nested logical cascade therefore behaves the same on either seam: the
 * child *view* is the target, so a child that is itself a multi-table parent re-enters
 * the logical-row seam with a fresh capture.
 */
export async function issueLensFkAction(
	db: Database,
	ref: LogicalParentFkRef,
	matches: readonly FkColumnMatch[],
	action: LensFkAction,
	operation: 'delete' | 'update',
	oldParentValues: SqlValue[],
	newParentValues: SqlValue[] | undefined,
): Promise<void> {
	const childTable = ref.childSlot.logicalTable;
	const childLogicalColumns = ref.childLogicalColumns;
	const schemaPrefix = childTable.schemaName.toLowerCase() !== 'main'
		? `${quoteIdentifier(childTable.schemaName)}.`
		: '';
	const qualifiedChild = `${schemaPrefix}${quoteIdentifier(childTable.name)}`;
	const whereClause = fkMatchWhere(matches);

	switch (action) {
		case 'cascade': {
			if (operation === 'delete') {
				const sql = `delete from ${qualifiedChild} where ${whereClause}`;
				log('LENS CASCADE DELETE: %s with params %o', sql, oldParentValues);
				await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, oldParentValues));
			} else {
				// CASCADE UPDATE: rewrite the child FK columns to the NEW parent values
				// (SET) for rows that still reference the OLD values (WHERE).
				const setClauses = childLogicalColumns.map(c => `${quoteIdentifier(c)} = ?`).join(', ');
				const sql = `update ${qualifiedChild} set ${setClauses} where ${whereClause}`;
				const params = [...(newParentValues ?? []), ...oldParentValues];
				log('LENS CASCADE UPDATE: %s with params %o', sql, params);
				await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, params));
			}
			break;
		}
		case 'setNull': {
			const setClauses = childLogicalColumns.map(c => `${quoteIdentifier(c)} = null`).join(', ');
			const sql = `update ${qualifiedChild} set ${setClauses} where ${whereClause}`;
			log('LENS SET NULL: %s with params %o', sql, oldParentValues);
			await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, oldParentValues));
			break;
		}
		case 'setDefault': {
			const setClauses = childLogicalColumns.map((c, i) => {
				const defaultVal = childTable.columns[ref.fk.columns[i]]?.defaultValue;
				if (defaultVal === null || defaultVal === undefined) return `${quoteIdentifier(c)} = null`;
				// The logical child column's default AST, stringified (parametrizing it is
				// unnecessary — a default is a constant expression).
				return `${quoteIdentifier(c)} = (${expressionToString(defaultVal)})`;
			}).join(', ');
			const sql = `update ${qualifiedChild} set ${setClauses} where ${whereClause}`;
			log('LENS SET DEFAULT: %s with params %o', sql, oldParentValues);
			await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, oldParentValues));
			break;
		}
	}
}

// ---------------------------------------------------------------------------
// Lens RESTRICT pre-check — the logical dual of assertNoRestrictedChildrenForParentMutation.
//
// A *logical* FK with a RESTRICT op-action over a *non-restrict basis* FK (or no basis FK)
// cannot be enforced by the deferred plan-time `NOT EXISTS` the collector retains: a
// same-statement basis CASCADE / SET NULL / SET DEFAULT mutates the basis children
// mid-statement, so the deferred check would observe the *post-cascade* state and pass.
// Mirroring the physical RESTRICT pre-check, this scan is fired BEFORE the basis op (it
// rides assertTransitiveRestrictsForParentMutation, which the DML executor invokes before
// vtab.update), so it observes the *pre-cascade* child state and rejects the mutation.
//
// Keyed off the *logical* FK action (the physical pre-check is keyed off the basis action
// and scans declared TableSchema.foreignKeys, so it never sees a logical-only FK). The scan
// is direct (non-recursive); transitivity rides the enclosing basis transitive walk.
// ---------------------------------------------------------------------------

/**
 * Backend-agnostic RESTRICT pre-check for a *logical* parent-side FK, the logical dual of
 * {@link assertNoRestrictedChildrenForParentMutation}. Fired by the runtime DML executor
 * (via {@link assertTransitiveRestrictsForParentMutation}) BEFORE the basis parent DELETE /
 * UPDATE hits the vtab, so it observes the pre-cascade child state — the timing a deferred
 * `NOT EXISTS` cannot achieve against a same-statement basis cascade.
 *
 * No-op (early return) when `foreign_keys` is off, or when the O(1)
 * `SchemaManager.basisTableBacksLogicalParentFk` gate says `basisParentTable` backs no
 * logical-FK-referenced parent slot — so non-lens DML pays one `Set.has`, not a scan over
 * the lens slots. On a gate hit the reverse-map slot scan below confirms; the
 * single-source-spine boundary is identical to the cascade walker's
 * ({@link executeLensForeignKeyActions}).
 *
 * A parent with no single basis spine (a join body, or a decomposition naming no
 * whole-row relation) never matches that scan, and is enforced instead at the
 * statement-level logical-row seam — `runtime/lens-parent-fk-logical-rows.ts`,
 * docs/lens-constraints.md § Parent-side actions on a multi-table parent.
 */
export async function assertLensRestrictsForParentMutation(
	db: Database,
	basisParentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
): Promise<void> {
	// Trust-the-origin apply path: RESTRICT is enforced by the origin at its own commit,
	// so the receiver skips it (gating cascade-action propagation is intentionally NOT here).
	if (db._isFkRestrictSuppressed()) return;
	// Nothing to mark when skipping — see executeLensForeignKeyActions.
	if (!db.options.getBooleanOption('foreign_keys')) return;

	const sm = db.schemaManager;
	// O(1) gate: nothing below can match when this basis table backs no logical-FK
	// parent slot — skip the slot scan entirely (the common non-lens / no-logical-FK case).
	if (!sm.basisTableBacksLogicalParentFk(basisParentTable.schemaName, basisParentTable.name)) return;

	const basisNameLower = basisParentTable.name.toLowerCase();
	const basisSchemaLower = basisParentTable.schemaName.toLowerCase();

	// Reverse-map basis → logical parent slots: every lens slot whose single basis spine is
	// `basisParentTable` (usually 0 or 1). A multi-source / decomposition parent resolves to
	// no single spine and never matches (the documented boundary).
	for (const schema of sm._getAllSchemas()) {
		for (const parentSlot of schema.getAllLensSlots()) {
			const basis = resolveSlotBasisSource(parentSlot, sm);
			if (!basis) continue;
			if (basis.name.toLowerCase() !== basisNameLower) continue;
			if (basis.schemaName.toLowerCase() !== basisSchemaLower) continue;
			await assertLensRestrictsForParentSlot(db, parentSlot, basisParentTable, operation, oldRow, newRow);
		}
	}
}

/**
 * Enforces the RESTRICT logical FKs referencing one logical parent slot backed by
 * `basisParentTable`. For each referencing logical FK with a RESTRICT op-action it reads the
 * parent's referenced OLD values off the basis write row (shared
 * {@link resolveLensFkParentReferencedValues} — MATCH SIMPLE + UPDATE short-circuit) and
 * scans the logical child view for a surviving reference, throwing on a match.
 */
async function assertLensRestrictsForParentSlot(
	db: Database,
	parentSlot: LensSlot,
	basisParentTable: TableSchema,
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow: Row | undefined,
): Promise<void> {
	const sm = db.schemaManager;
	const { refs, unenforceable } = findLogicalParentFkRefs(parentSlot, sm);
	// A RESTRICT key whose columns do not line up cannot be probed — raise rather than
	// skip, which would silently let the parent write through.
	raiseUnenforceableLogicalParentFk(unenforceable, operation, isRestrictFkAction);
	if (refs.length === 0) return;

	// Maps each logical parent referenced column → its basis column, so the OLD referenced
	// values can be read off the basis write row by basis index.
	const parentMap = logicalToBasisColumnMap(parentSlot);

	for (const ref of refs) {
		const { fk } = ref;
		// Only RESTRICT is enforced here — the non-RESTRICT actions are *propagated* by the
		// cascade walker (executeLensForeignKeyActions), not rejected.
		if (!isRestrictFkAction(operation === 'delete' ? fk.onDelete : fk.onUpdate)) continue;

		const values = resolveLensFkParentReferencedValues(db, ref, parentSlot, parentMap, basisParentTable, operation, oldRow, newRow);
		if (!values) continue;

		await assertNoLensChildReferences(db, ref, values.matches, parentSlot, operation, values.oldParentValues);
	}
}

/**
 * Scans the logical child *view* (schema-qualified, logical column names — exactly what
 * {@link issueLensFkAction} reads) for a row still referencing the OLD parent values, and
 * throws a RESTRICT {@link QuereusError} (message parallel to the physical pre-check's,
 * matcher-compatible with `/constraint|foreign|fk/i`) when one survives.
 *
 * Exported so the multi-table-parent logical-row seam
 * (`runtime/lens-parent-fk-logical-rows.ts`) issues the identical probe and reports the
 * identical message — only where the OLD key values came from differs.
 */
export async function assertNoLensChildReferences(
	db: Database,
	ref: LogicalParentFkRef,
	matches: readonly FkColumnMatch[],
	parentSlot: LensSlot,
	operation: 'delete' | 'update',
	oldParentValues: SqlValue[],
): Promise<void> {
	const childTable = ref.childSlot.logicalTable;
	const schemaPrefix = childTable.schemaName.toLowerCase() !== 'main'
		? `${quoteIdentifier(childTable.schemaName)}.`
		: '';
	const qualifiedChild = `${schemaPrefix}${quoteIdentifier(childTable.name)}`;
	const whereClause = fkMatchWhere(matches);
	const sql = `select 1 from ${qualifiedChild} where ${whereClause} limit 1`;

	log('LENS RESTRICT check (%s): %s with params %o', operation, sql, oldParentValues);

	// Cached internal statement (compiled once per shape) rather than a fresh
	// per-row prepare/finalize — see InternalStatementCache.
	if (await db._internalStatementCache.probe(sql, oldParentValues)) {
		const opName = operation === 'delete' ? 'DELETE' : 'UPDATE';
		throw new QuereusError(
			`FOREIGN KEY constraint failed: ${opName} on '${parentSlot.logicalTable.name}' violates RESTRICT from '${childTable.name}'`,
			StatusCode.CONSTRAINT,
		);
	}
}
