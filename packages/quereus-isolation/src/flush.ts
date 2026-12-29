import type { Row, SqlValue, TableSchema, UpdateArgs, UpdateResult, RowOp, UniqueConstraintSchema, VirtualTable } from '@quereus/quereus';
import { ConflictResolution, ConstraintError, QuereusError, StatusCode, compilePredicate, isConstraintViolation, uniqueColumnsChanged } from '@quereus/quereus';
import { lookupRowsByPk, makePkEquals } from './pk-probe.js';
import { type OverlayEntry, collectOverlayEntries } from './overlay-rows.js';
import { type OverlayColumnIds, changedColumnPositions, mergeOntoCommitted } from './changed-columns.js';
import type { ConnectionOverlayState } from './isolation-types.js';

/** How one live staged row reaches the underlying table. */
interface LiveWrite {
	operation: 'insert' | 'update';
	/** The staged row's key. */
	pk: SqlValue[];
	/** The whole row to write. */
	row: Row;
	/** `UpdateArgs.changedColumns`; undefined = every column. */
	changedColumns?: readonly string[];
	/**
	 * The row combines this transaction's columns with another connection's in a way a UNIQUE
	 * constraint reads, so no check has seen it yet and the module must make one.
	 *
	 * NOTE: accepted limit — the module skips its check when the row's UNIQUE columns equal the
	 * committed row's. If the other connection put a value here that this transaction staged on
	 * another row, both keep it: one more way for two connections to each commit one side of a
	 * duplicate, as `IsolatedTable.committedRowOwesUniqueCheck` describes. A commit that checked
	 * every staged row against the newest committed rows would close all of them together.
	 */
	owesUniqueCheck: boolean;
}

/**
 * Applies every staged overlay row to the underlying table WITHOUT committing.
 *
 * This is the *apply-only* half of the isolation commit flush. It begins a
 * transaction on the underlying table and writes each overlay entry (tombstones
 * as deletes, live rows as insert/update), but deliberately leaves the
 * underlying transaction OPEN. Committing per table here is exactly what tears a
 * multi-table commit (table A durably commits before table B applies), so the
 * commit is factored out to {@link IsolationModule.commitConnectionOverlays},
 * which drives one apply-all pass followed by one commit-all pass across every
 * table the db-transaction touched.
 *
 * Preserves the original per-table flush semantics:
 * - Deletes (tombstones) are applied before inserts/updates so a write colliding
 *   on a secondary UNIQUE with a row being deleted in the same flush sees the
 *   slot freed first. Each PK appears at most once in the overlay, so there is no
 *   same-PK delete-then-insert pair this reordering could invert.
 * - Data writes use `preCoerced`/`trustedWrite` (the overlay already coerced and
 *   constraint-checked them in the merged view), except the rows that owe a check:
 *   see {@link LiveWrite.owesUniqueCheck}. Those go last, so the check sees the values this
 *   flush freed and the ones it took.
 * - A post-precheck constraint result is a loud INTERNAL error (see
 *   {@link assertFlushWriteOk}), never silently dropped.
 */
export async function applyOverlayToUnderlying(
	underlyingTable: VirtualTable,
	overlay: ConnectionOverlayState,
	tombstoneColumn: string,
): Promise<void> {
	if (!overlay.overlayTable.query) {
		// No overlay rows to read — still begin so the coordinator has a live
		// underlying transaction to commit/roll back consistently with peers.
		await underlyingTable.begin?.();
		return;
	}

	const underlyingSchema = underlyingTable.tableSchema;
	if (!underlyingSchema) {
		throw new QuereusError('Underlying table has no schema', StatusCode.INTERNAL);
	}
	const pkIndices = underlyingSchema.primaryKeyDefinition.map(pkDef => pkDef.index);
	const tableName = underlyingSchema.name;

	// Collect all overlay entries first.
	const overlayEntries = await collectOverlayEntries(overlay.overlayTable, tombstoneColumn, pkIndices);

	// Begin the underlying transaction (idempotent for a shared-coordinator store)
	// before applying — and unconditionally, so the coordinator's applied-table set
	// is accurate even for a (degenerate) empty overlay.
	await underlyingTable.begin?.();
	if (overlayEntries.length === 0) return;

	// Before the first write below: see planLiveWrites.
	const liveWrites = await planLiveWrites(
		underlyingTable, underlyingSchema, pkIndices, overlayEntries.filter(entry => !entry.isTombstone), overlay);

	for (const entry of overlayEntries) {
		if (!entry.isTombstone) continue;
		const result = await underlyingTable.update({
			operation: 'delete',
			values: undefined,
			oldKeyValues: entry.pk,
		});
		assertFlushWriteOk(result, 'delete', entry.pk, tableName);
	}

	for (const write of liveWrites) {
		if (write.owesUniqueCheck) continue;
		const result = await underlyingTable.update({ ...liveWriteArgs(write), trustedWrite: true });
		assertFlushWriteOk(result, write.operation, write.pk, tableName);
	}

	// NOTE: two of these rows can collide in passing: each takes a value the other is about to give
	// up, and the first one checked still sees the second one's old value. The commit then fails
	// although the final rows are valid, and running the transaction again succeeds. If that is
	// ever seen in practice, check the final rows together instead of one by one.
	for (const write of liveWrites) {
		if (!write.owesUniqueCheck) continue;
		const result = await underlyingTable.update({ ...liveWriteArgs(write), onConflict: ConflictResolution.ABORT });
		assertMergedWriteOk(result, write.pk, tableName);
	}
}

function liveWriteArgs(write: LiveWrite): UpdateArgs {
	return {
		operation: write.operation,
		values: write.row,
		oldKeyValues: write.operation === 'update' ? write.pk : undefined,
		changedColumns: write.changedColumns,
		preCoerced: true,
	};
}

/**
 * Decides for each live staged row whether the flush inserts or updates, by looking its key up
 * in the underlying table, and builds the row to write:
 *
 * - A row that lists its changed columns is an update of a committed row. It writes the row found
 *   with only those columns taken from the staged row, so that another connection's change to a
 *   different column stays. When no row is found, another connection deleted it, and nothing is
 *   written, just as an `update` that finds no row changes nothing.
 * - Any other row is written whole.
 *
 * Must run BEFORE any write of the flush lands. The lookup drives the underlying's PK
 * index, and a module whose read path cannot serve an index-driven scan over its own
 * uncommitted writes fails every probe after the first write (lamina's staged-overlay
 * wrapper refuses a compound-index scan once the episode holds staged drafts). Each PK
 * appears at most once in the overlay, so no write in the flush can change another entry's
 * answer.
 *
 * The staging-time conflict check read the same keys, but its answers cannot be reused:
 * another connection may have committed in between.
 */
async function planLiveWrites(
	underlyingTable: VirtualTable,
	schema: TableSchema,
	pkIndices: readonly number[],
	liveEntries: readonly OverlayEntry[],
	overlay: ConnectionOverlayState,
): Promise<LiveWrite[]> {
	const pkEquals = makePkEquals(schema, underlyingTable.db.getCollationResolver());
	const touchesUnique = makeUniqueColumnsTest(schema);
	const resolveChanged = makeChangedColumnsResolver(schema, overlay.columnIds);
	const writes: LiveWrite[] = [];
	let next = 0;
	for await (const committed of lookupRowsByPk(underlyingTable, pkIndices, liveEntries.map(entry => entry.pk), pkEquals)) {
		const { pk, dataRow, changedColumns } = liveEntries[next++];
		const changed = resolveChanged(changedColumns);
		if (!changed) {
			writes.push({ operation: committed ? 'update' : 'insert', pk, row: dataRow, owesUniqueCheck: false });
			continue;
		}
		if (!committed) continue;
		const row = mergeOntoCommitted(dataRow, committed, changed.positions);
		writes.push({
			operation: 'update',
			pk,
			row,
			changedColumns: changed.names,
			owesUniqueCheck: row !== dataRow && touchesUnique(dataRow, row),
		});
	}
	return writes;
}

interface ResolvedChange {
	positions: ReadonlySet<number>;
	names: readonly string[];
}

/**
 * Reads a staged row's stored list as columns of `schema`; undefined = every column. Resolves each
 * distinct list once, because all rows of one statement usually store the same one.
 */
function makeChangedColumnsResolver(
	schema: TableSchema,
	columnIds: OverlayColumnIds | undefined,
): (stored: SqlValue | undefined) => ResolvedChange | undefined {
	const resolved = new Map<SqlValue | undefined, ResolvedChange | undefined>();
	return stored => {
		if (!resolved.has(stored)) {
			const positions = changedColumnPositions(stored, columnIds);
			resolved.set(stored, positions && { positions, names: [...positions].map(position => schema.columns[position].name) });
		}
		return resolved.get(stored);
	};
}

/** The engine's same-key update gate over `schema`: do two images of a row differ where a UNIQUE constraint reads? */
function makeUniqueColumnsTest(schema: TableSchema): (a: Row, b: Row) => boolean {
	const predicateColumns = new Map<UniqueConstraintSchema, Iterable<number>>();
	const columnsOf = (uc: UniqueConstraintSchema): Iterable<number> | undefined => {
		if (!uc.predicate) return undefined;
		let columns = predicateColumns.get(uc);
		if (!columns) {
			columns = compilePredicate(uc.predicate, schema.columns, schema.name).referencedColumns;
			predicateColumns.set(uc, columns);
		}
		return columns;
	};
	return (a, b) => uniqueColumnsChanged(schema.uniqueConstraints, a, b, columnsOf);
}

/**
 * Fails the commit when a row that combines two connections' changes breaks a constraint. Unlike
 * {@link assertFlushWriteOk} this is an ordinary outcome: neither change broke it alone.
 */
function assertMergedWriteOk(result: UpdateResult, pk: SqlValue[], tableName: string): void {
	if (!isConstraintViolation(result)) return;
	throw new ConstraintError(
		`${result.message ?? `${result.constraint} constraint failed: ${tableName}`}. Another connection changed the row at key [${pk.join(', ')}] of '${tableName}' while this transaction was open, and the two changes together break the constraint. Nothing was committed.`,
	);
}

/**
 * Asserts that an underlying write performed during the commit flush succeeded.
 *
 * The overlay's merged-view pre-checks resolve every constraint before commit, so
 * a `constraint` result here means a real invariant was violated *after* those
 * checks. Historically this result was discarded, silently dropping the colliding
 * write and surfacing as data corruption. Convert it into a loud INTERNAL error;
 * the caller's coordinator rolls back the flush and rethrows.
 */
export function assertFlushWriteOk(result: UpdateResult, operation: RowOp, pk: SqlValue[], tableName: string): void {
	if (isConstraintViolation(result)) {
		throw new QuereusError(
			`Isolation flush ${operation} on '${tableName}' (pk=[${pk.join(', ')}]) hit a ${result.constraint} constraint: ${result.message ?? 'no message'}. The overlay merged-view pre-checks should have resolved this before commit; this indicates an isolation-layer invariant violation.`,
			StatusCode.INTERNAL,
		);
	}
}
