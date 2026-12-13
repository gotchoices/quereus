import type { Database } from '../core/database.js';
import type { Row, SqlValue } from '../common/types.js';
import type { LensParentFkKey, LensParentFkWork } from '../planner/mutation/lens-parent-fk-logical-rows.js';
import { lensFkColumnMatches, assertNoLensChildReferences, issueLensFkAction } from './foreign-key-actions.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import { referencedKeyValueChanged, type FkColumnMatch } from './fk-column-match.js';
import type { CollationResolver } from '../types/logical-type.js';
import { createLogger } from '../common/logger.js';

const log = createLogger('runtime:lens-parent-fk-rows');

/**
 * Parent-side logical FK enforcement for a **multi-table parent**, runtime half
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent, phases 2-3).
 *
 * The plan-time half (`planner/mutation/lens-parent-fk-logical-rows.ts`) captured the
 * referenced columns of every affected logical row off the logical view, before any
 * basis write. Over those captured rows this module runs both enforcing phases — the
 * logical-row duals of the two per-basis-row hooks in `runtime/foreign-key-actions.ts`,
 * each of which is keyed on a single basis write row and therefore skips a parent whose
 * key spans several member tables:
 *
 *  - {@link assertLensParentFkRestrictsAtLogicalRows} (phase 2, dual of
 *    `assertLensRestrictsForParentMutation`) runs BEFORE any basis write, so it observes
 *    the pre-write (and so pre-cascade) child state — the timing a deferred commit-time
 *    `NOT EXISTS` cannot achieve.
 *  - {@link propagateLensParentFkActionsAtLogicalRows} (phase 3, dual of
 *    `executeLensForeignKeyActions`) runs AFTER every basis write of the fan-out.
 *
 * Both are fired by `runtime/emit/view-mutation.ts`, inside the fan-out savepoint that
 * mutation opens for this seam — so a rejection or a failing action undoes the whole
 * statement, member writes included.
 */

/** Whether an UPDATE moved this key for the captured row, under the FK's key equality. */
function keyMoved(
	key: LensParentFkKey,
	matches: readonly FkColumnMatch[],
	row: Row,
	oldValues: readonly SqlValue[],
	resolveCollation: CollationResolver,
): boolean {
	// No NEW image ⇒ the assigned value is not safely re-evaluable at capture time, so
	// "did it move?" is unanswerable and the key is enforced unconditionally.
	if (!key.newOffsets) return true;
	return key.newOffsets.some((offset, i) =>
		referencedKeyValueChanged(oldValues[i], row[offset], matches[i].keyEquality, resolveCollation));
}

/**
 * Each captured row's OLD referenced values for `key`, or `undefined` to skip the row
 * under the rules both phases share: MATCH SIMPLE (a NULL referenced value participates in
 * no FK match), and — for an UPDATE — a key this row did not move.
 */
function referencedOldValues(
	key: LensParentFkKey,
	matches: readonly FkColumnMatch[],
	row: Row,
	operation: 'delete' | 'update',
	resolveCollation: CollationResolver,
): SqlValue[] | undefined {
	const oldValues = key.oldOffsets.map(offset => row[offset]);
	if (oldValues.some(value => value === null || value === undefined)) return undefined;
	if (operation === 'update' && !keyMoved(key, matches, row, oldValues, resolveCollation)) return undefined;
	return oldValues;
}

/**
 * Propagates the CASCADE / SET NULL / SET DEFAULT logical FKs referencing a multi-table
 * logical parent, over the same pre-write capture the RESTRICT phase probed.
 *
 * Fired by `runtime/emit/view-mutation.ts` AFTER every basis write of the fan-out, and
 * exactly **once per captured logical row** — not once per basis row, which is what the
 * single-source walker does. For a multi-table parent the logical row does not cease to
 * exist (or finish moving) until the last member write lands, so an action fired earlier
 * would probe a half-written parent.
 *
 * The DML itself is {@link issueLensFkAction}, shared verbatim with the single-source
 * walker: it targets the logical child **view**, so the child's own rules and any nested
 * logical cascade fire, and `SET DEFAULT` takes the **logical** child column's default.
 * Recursion terminates by data exhaustion, as on the single-source path.
 *
 * Unlike the RESTRICT phase this is NOT gated by `_isFkRestrictSuppressed`: the
 * trust-the-origin apply path suppresses RESTRICT rejections only, and cascade propagation
 * is deliberately not gated there (`assertLensRestrictsForParentMutation` records the same
 * asymmetry).
 */
export async function propagateLensParentFkActionsAtLogicalRows(
	db: Database,
	work: LensParentFkWork,
	rows: readonly Row[],
): Promise<void> {
	// The pragma was on when this statement planned (the work would not exist otherwise);
	// it can still be switched off between then and now. Nothing is marked unverified —
	// see assertLensParentFkRestrictsAtLogicalRows.
	if (!db.options.getBooleanOption('foreign_keys')) return;

	const resolveCollation = db.getCollationResolver();
	for (const key of work.keys) {
		const action = key.action;
		if (action === 'restrict') continue; // the pre-phase owns it
		// Built once per key per execution, like the pre-phase's.
		const matches = lensFkColumnMatches(key.ref, key.parentSlot);
		for (const row of rows) {
			const oldValues = referencedOldValues(key, matches, row, work.operation, resolveCollation);
			if (!oldValues) continue;
			const newValues = work.operation === 'update' ? newKeyImage(key, row) : undefined;
			log('lens logical-row %s (%s) on %s for %s with key %o',
				action, work.operation, key.parentSlot.logicalTable.name, key.ref.fk.name ?? '<anon>', oldValues);
			await issueLensFkAction(db, key.ref, matches, action, work.operation, oldValues, newValues);
		}
	}
}

/**
 * The captured NEW referenced key of `row` — what a CASCADE UPDATE writes into the child.
 *
 * A propagating UPDATE key always carries `newOffsets`: the plan refuses the statement when
 * an assigned referenced value is not safely re-evaluable at capture time
 * (`refuseUnsafePropagatingUpdate`). Absent offsets here would mean that refusal was
 * bypassed, so this reports an internal error rather than guessing a key to write.
 */
function newKeyImage(key: LensParentFkKey, row: Row): SqlValue[] {
	if (!key.newOffsets) {
		throw new QuereusError(
			`internal: the lens logical-row ${key.action} action on '${key.parentSlot.logicalTable.name}' has no NEW key image`,
			StatusCode.INTERNAL,
		);
	}
	return key.newOffsets.map(offset => row[offset]);
}

/**
 * Enforces the RESTRICT / NO ACTION logical FKs referencing a multi-table logical parent,
 * over the pre-write capture of the statement's affected logical rows. Throws the shared
 * `violates RESTRICT` error on the first surviving reference.
 *
 * Nothing is marked unverified on either early return: a logical FK is never read by the
 * optimizer (a logical table is a view, and reads plan over its basis), the same
 * reasoning the two single-source lens runtime sites record.
 */
export async function assertLensParentFkRestrictsAtLogicalRows(
	db: Database,
	work: LensParentFkWork,
	rows: readonly Row[],
): Promise<void> {
	// Trust-the-origin apply path: RESTRICT is enforced by the origin at its own commit,
	// so the receiver skips it (as `assertLensRestrictsForParentMutation` does).
	if (db._isFkRestrictSuppressed()) return;
	// The pragma was on when this statement planned (the work would not exist otherwise);
	// it can still be switched off between then and now.
	if (!db.options.getBooleanOption('foreign_keys')) return;

	const resolveCollation = db.getCollationResolver();
	// NOTE: one cached child probe per captured row per key — the same per-row shape the
	// single-source sites have, where the row set is one basis write row at a time. Here
	// the whole affected set arrives at once, so if a multi-table parent ever sees large
	// DELETE / UPDATE row sets, collapse each key into one probe over the captured keys
	// (`runtime/fk-statement-batch.ts` does exactly that for the physical sites).
	for (const key of work.keys) {
		if (key.action !== 'restrict') continue; // the post-phase propagates it
		// Built once per key per execution (not per captured row): the operands depend only
		// on the two columns' declared type and collation.
		const matches = lensFkColumnMatches(key.ref, key.parentSlot);
		for (const row of rows) {
			const oldValues = referencedOldValues(key, matches, row, work.operation, resolveCollation);
			if (!oldValues) continue;
			log('lens logical-row RESTRICT check (%s) on %s for %s with key %o',
				work.operation, key.parentSlot.logicalTable.name, key.ref.fk.name ?? '<anon>', oldValues);
			await assertNoLensChildReferences(db, key.ref, matches, key.parentSlot, work.operation, oldValues);
		}
	}
}
