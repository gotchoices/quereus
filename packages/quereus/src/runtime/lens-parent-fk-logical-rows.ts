import type { Database } from '../core/database.js';
import type { Row, SqlValue } from '../common/types.js';
import type { LensParentFkKey, LensParentFkWork } from '../planner/mutation/lens-parent-fk-logical-rows.js';
import { lensFkColumnMatches, assertNoLensChildReferences } from './foreign-key-actions.js';
import { referencedKeyValueChanged, type FkColumnMatch } from './fk-column-match.js';
import type { CollationResolver } from '../types/logical-type.js';
import { createLogger } from '../common/logger.js';

const log = createLogger('runtime:lens-parent-fk-rows');

/**
 * Parent-side logical FK enforcement for a **multi-table parent**, runtime half
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent, phase 2).
 *
 * The plan-time half (`planner/mutation/lens-parent-fk-logical-rows.ts`) captured the
 * referenced columns of every affected logical row off the logical view, before any
 * basis write. This runs the RESTRICT / NO ACTION probe over those captured rows — the
 * logical-row dual of `assertLensRestrictsForParentMutation`, which is keyed on a single
 * basis write row and therefore skips a parent whose key spans several member tables.
 *
 * Fired by `runtime/emit/view-mutation.ts` at the top of the mutation body, so it
 * observes the pre-write (and so pre-cascade) child state — the timing a deferred
 * commit-time `NOT EXISTS` cannot achieve.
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
		referencedKeyValueChanged(oldValues[i], row[offset] as SqlValue, matches[i].keyEquality, resolveCollation));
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
		// Built once per key per execution (not per captured row): the operands depend only
		// on the two columns' declared type and collation.
		const matches = lensFkColumnMatches(key.ref, key.parentSlot);
		for (const row of rows) {
			const oldValues = key.oldOffsets.map(offset => row[offset] as SqlValue);
			// MATCH SIMPLE: a NULL referenced value participates in no FK match.
			if (oldValues.some(value => value === null || value === undefined)) continue;
			if (work.operation === 'update' && !keyMoved(key, matches, row, oldValues, resolveCollation)) continue;
			log('lens logical-row RESTRICT check (%s) on %s for %s with key %o',
				work.operation, key.parentSlot.logicalTable.name, key.ref.fk.name ?? '<anon>', oldValues);
			await assertNoLensChildReferences(db, key.ref, matches, key.parentSlot, work.operation, oldValues);
		}
	}
}
