/**
 * Standalone index-population and uniqueness-validation helpers: streaming a table's
 * committed rows into a secondary index's physical store in bounded batches, and the
 * duplicate probes that judge a UNIQUE constraint or UNIQUE index against a row stream
 * before it is enforced.
 *
 * Free functions rather than a layer of the store-module chain — none of them reads
 * module state; each takes the stores and schema it needs.
 */

import type {
	CompiledPredicate,
	EffectiveRowSource,
	IssuerRowSources,
	KeyNormalizer,
	KeyNormalizerResolver,
	RestorableRowStates,
	Row,
	SqlValue,
	TableIndexSchema,
	TableSchema,
	UniqueConstraintSchema,
} from '@quereus/quereus';
import { QuereusError, StatusCode, compilePredicate, judgeRestorableStates, logicalTypeCanHoldText, serializeKey } from '@quereus/quereus';
import type { KVEntry, KVStore, WriteBatch } from './kv-store.js';
import {
	resolveIndexKeyCollations,
	resolveDedupeKeyTransforms,
	resolveIndexKeyTransforms,
	resolvePkKeyCollations,
	resolvePkKeyTransforms,
} from './pk-key-resolution.js';
import { buildDataKey, buildFullScanBounds, buildIndexKey } from './key-builder.js';
import { deserializeRow } from './serialization.js';
import type { StoreTable } from './store-table.js';
import type { DerivedOp } from './transaction.js';
// NOTE: this one constant is the only thing tying this file to the module chain (the graph
// stays acyclic — the base layer is a leaf). If these helpers ever need to be usable without
// loading the chain, move `DEFAULT_MAX_BATCH_BYTES` to a constants leaf and have the base
// import it from there instead.
import { DEFAULT_MAX_BATCH_BYTES } from './store-module-base.js';

/** The collation a table's text keys fall back to where nothing more specific applies. */
export function tableKeyCollation(table: StoreTable): string {
	return (table.getConfig().collation || 'NOCASE').toUpperCase();
}

/** Where {@link buildIndexEntries} puts the entries it encodes. */
export interface IndexEntryTarget {
	put(key: Uint8Array, value: Uint8Array): void | Promise<void>;
}

/**
 * Writes entries to one index store in batches of about `maxBatchBytes`, so that a table larger
 * than memory never has its whole index buffered. `finish` writes the last batch.
 *
 * A write in mid-stream is safe on every provider because the rows come from another store, the
 * data store. One that fails leaves a partial index: `createIndex` then deletes the store, and
 * `rebuildSecondaryIndexes` can be run again, since it clears the store first.
 */
export class IndexStoreWriter implements IndexEntryTarget {
	private batch: WriteBatch;
	private batchBytes = 0;

	constructor(private readonly indexStore: KVStore, private readonly maxBatchBytes: number) {
		this.batch = indexStore.batch();
	}

	async put(key: Uint8Array, value: Uint8Array): Promise<void> {
		this.batch.put(key, value);
		this.batchBytes += key.length + value.length;
		if (this.batchBytes < this.maxBatchBytes) return;
		await this.batch.write();
		this.batch = this.indexStore.batch();
		this.batchBytes = 0;
	}

	/** The last batch may be empty; providers accept an empty write. */
	async finish(): Promise<void> {
		await this.batch.write();
	}
}

/** Encodes a row's entry in one secondary index; undefined for a row a partial index omits. */
type IndexEntryEncoder = (row: Row) => { key: Uint8Array; value: Uint8Array } | undefined;

/**
 * The entry encoding every physical write to a new index shares ({@link buildIndexEntries},
 * {@link populateIndexStore}). `normalizers` MUST be the owning connection's
 * `db.getKeyNormalizerResolver()`; see {@link buildIndexEntries}.
 */
function indexEntryEncoder(
	tableSchema: TableSchema,
	indexSchema: TableIndexSchema,
	keyCollation: string,
	normalizers: KeyNormalizerResolver,
): IndexEntryEncoder {
	// Both halves key per-column: each index COLUMN under its own key collation
	// (`resolveIndexKeyCollations` — index COLLATE ?? table column collation ?? BINARY)
	// and the PK SUFFIX under each PK column's own key collation, so the suffix bytes
	// match the data-store keys — and both halves match
	// `StoreTable.updateSecondaryIndexes`' maintenance writes exactly. Those two call
	// sites are the pair whose drift silently corrupts an index; change one and the
	// other must change with it. `keyCollation` (the table key collation K) remains
	// only as the `EncodeOptions` fallback for entries the resolvers leave undefined.
	const encodeOptions = { collation: keyCollation, normalizers };
	const pkDirections = tableSchema.primaryKeyDefinition.map(pk => !!pk.desc);
	const pkCollations = resolvePkKeyCollations(tableSchema.primaryKeyDefinition, tableSchema.columns, keyCollation);
	const indexCollations = resolveIndexKeyCollations(indexSchema, tableSchema.columns);
	// Key-identity transforms for both halves, mirroring `StoreTable`'s maintenance
	// writes (`updateSecondaryIndexes` / `encodeDataKey`) — a rebuild that skipped them
	// would re-encode a TIMESPAN member under different bytes than DML writes.
	const pkTransforms = resolvePkKeyTransforms(tableSchema.primaryKeyDefinition, tableSchema.columns);
	const indexTransforms = resolveIndexKeyTransforms(indexSchema, tableSchema.columns);
	const indexDirections = indexSchema.columns.map(col => !!col.desc);
	const predicate: CompiledPredicate | undefined = indexSchema.predicate
		? compilePredicate(indexSchema.predicate, tableSchema.columns, tableSchema.name)
		: undefined;

	return row => {
		// Partial index: skip rows whose predicate is not unambiguously TRUE.
		if (predicate && predicate.evaluate(row) !== true) return undefined;
		const pkValues = tableSchema.primaryKeyDefinition.map(pk => row[pk.index]);
		const indexValues = indexSchema.columns.map(col => row[col.index]);
		return {
			key: buildIndexKey(
				{ values: indexValues, directions: indexDirections, collations: indexCollations, transforms: indexTransforms },
				{ values: pkValues, directions: pkDirections, collations: pkCollations, transforms: pkTransforms },
				encodeOptions,
			),
			// Index value = the row's encoded DATA key, so an index scan resolves each
			// entry back to its base row via a direct data-store read (see
			// `StoreTable.scanIndex`). Encoded under the same PK directions + per-column
			// PK collations + key transforms as `buildDataKey` / `updateSecondaryIndexes`,
			// so the value byte-matches the data store's key for this row.
			value: buildDataKey(pkValues, encodeOptions, pkDirections, pkCollations, pkTransforms),
		};
	};
}

/**
 * Fill a new index on `table` so it holds what an index maintained since before the open
 * transaction would hold: a physical entry per COMMITTED row, plus the ops the transaction's
 * buffered writes owe it, queued at their historical log positions
 * (`TransactionCoordinator.queueDerivedOps`). Commit, rollback and rollback-to then each leave
 * the index exact.
 *
 * Writing the buffered rows' entries straight into the store instead would strand one state or
 * the other: an entry per effective row leaves a row the transaction deleted or overwrote
 * unindexed once a rollback restores it (a later duplicate of it is accepted silently), and an
 * entry per row of every state leaves a second entry for an overwritten row, which a range or
 * ordered index scan yields twice.
 *
 * `skipDuplicateCheck` may be false only when the committed rows are all this statement has to
 * judge, which is {@link buildIndexEntries}' in-pass check; see `StoreModuleIndex.createIndex`.
 */
export async function populateIndexStore(
	table: StoreTable,
	indexStore: KVStore,
	tableSchema: TableSchema,
	indexSchema: TableIndexSchema,
	normalizers: KeyNormalizerResolver,
	skipDuplicateCheck: boolean,
): Promise<void> {
	const keyCollation = tableKeyCollation(table);
	const writer = new IndexStoreWriter(indexStore, table.getConfig().maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES);
	await buildIndexEntries(
		table.iterateCommittedEntries(buildFullScanBounds()),
		writer,
		tableSchema,
		indexSchema,
		keyCollation,
		normalizers,
		skipDuplicateCheck,
	);
	await writer.finish();
	const entryOf = indexEntryEncoder(tableSchema, indexSchema, keyCollation, normalizers);
	await table.queueIndexOpsForBufferedWrites(indexSchema.name, (before, after) => {
		const ops: DerivedOp[] = [];
		const replaced = before && entryOf(deserializeRow(before));
		if (replaced) ops.push({ key: replaced.key });
		const written = after && entryOf(deserializeRow(after));
		if (written) ops.push(written);
		return ops;
	});
}

/**
 * Build index entries for all existing rows in a table and put them on `target`.
 *
 * `dataEntries` is the row stream to index, always this module's committed rows, in the layout of
 * `tableSchema`: {@link populateIndexStore} covers the open transaction's writes through the
 * coordinator, `rebuildSecondaryIndexes` runs immediately after an ALTER has re-encoded the data
 * store in place, its flush having left nothing pending, and `queueIndexRebuild` is handed the
 * rows as the batch it queues on will store them.
 *
 * For UNIQUE indexes, performs an in-pass duplicate check (honoring partial
 * predicates and SQL NULL semantics: multiple NULLs are allowed) and throws
 * CONSTRAINT before any entries are written. Mirrors the memory module's
 * populateNewIndex so `CREATE UNIQUE INDEX` over duplicated data fails
 * atomically. `skipDuplicateCheck` suppresses it: `createIndex` sets it when it has already
 * judged the rows up front (see {@link validateUniqueIndexOverRows}). Judging `dataEntries` too
 * would reject a committed duplicate the transaction has already deleted.
 *
 * `normalizers` MUST be the owning connection's `db.getKeyNormalizerResolver()` —
 * the same resolver `StoreTable.encodeOptions` carries. A rebuild that resolved
 * collations any other way would re-encode the PK suffix under different bytes than
 * the table writes at maintenance time, silently corrupting the index.
 */
export async function buildIndexEntries(
	dataEntries: AsyncIterable<KVEntry>,
	target: IndexEntryTarget,
	tableSchema: TableSchema,
	indexSchema: TableIndexSchema,
	keyCollation: string,
	normalizers: KeyNormalizerResolver,
	skipDuplicateCheck = false,
): Promise<void> {
	const entryOf = indexEntryEncoder(tableSchema, indexSchema, keyCollation, normalizers);
	// NOTE: `seen` holds one signature per DISTINCT indexed key for the WHOLE build and
	// is NOT bounded by `IndexStoreWriter`'s chunking (that bounds only the write
	// batch). A very large UNIQUE index still spikes memory on this set. Bounding it
	// needs a sort- or store-probe-based dedup (a separate design), not a batch knob.
	const seen: Set<string> | undefined = (indexSchema.unique && !skipDuplicateCheck) ? new Set() : undefined;

	const indexColIndices = indexSchema.columns.map(col => col.index);
	const indexNormalizers = seen
		? indexDedupeNormalizers(tableSchema, indexSchema, normalizers)
		: undefined;
	// Deliberately NOT `indexTransforms`: the dedupe signature must reproduce
	// `JSON_TYPE.compare`'s collation-honoring string-scalar case (which `serializeKey`'s
	// normalizer applies), while `indexTransforms` stays the hard-structural physical key
	// bytes `buildIndexKey` persists. See `storeDedupeKeyTransform`'s docstring.
	const dedupeTransforms = seen
		? resolveDedupeKeyTransforms(indexColIndices, tableSchema.columns)
		: undefined;

	for await (const entry of dataEntries) {
		const row = deserializeRow(entry.value);
		const indexEntry = entryOf(row);
		if (!indexEntry) continue;

		if (seen) {
			// The signature returns null when any indexed column is NULL —
			// SQL UNIQUE allows multiple NULLs, so those rows never collide.
			const keySig = dedupeRowSignature(row, indexColIndices, indexNormalizers!, dedupeTransforms!);
			if (keySig !== null) {
				if (seen.has(keySig)) {
					const colNames = indexSchema.columns
						.map(c => tableSchema.columns[c.index]?.name ?? String(c.index))
						.join(', ');
					throw new QuereusError(
						`UNIQUE constraint failed: ${tableSchema.name} (${colNames})`,
						StatusCode.CONSTRAINT,
					);
				}
				seen.add(keySig);
			}
		}

		await target.put(indexEntry.key, indexEntry.value);
	}
}

/**
 * Validates `rows` against a UNIQUE constraint, throwing `CONSTRAINT` on the first
 * duplicate before any schema mutation. Used by `ADD CONSTRAINT UNIQUE` (validate
 * against the current collation) and by `SET COLLATE` (pass an `updatedSchema` whose
 * altered column carries the NEW collation, so the dedup is performed under it).
 * Mirrors the duplicate detection in {@link buildIndexEntries}: a `seen` Set keyed on
 * a per-column collation-aware signature of the constrained values, with SQL NULL
 * semantics (a row with any NULL constrained value never counts as a duplicate) and
 * the partial `predicate` honored.
 *
 * `rows` MUST be the rows the DDL-issuing connection can SEE. Ordinarily that is this
 * table's EFFECTIVE stream (committed rows merged with the open transaction's own
 * pending puts/deletes — `StoreTable.iterateEffectiveEntries`, adapted by
 * {@link rowsFromEntries}); when a wrapper module holds the pending rows outside this
 * module it hands them down as an `EffectiveRowSource` instead. Either way, a
 * committed-only stream would let a duplicate inserted earlier in the same transaction
 * slip past validation and land in the table once the transaction commits.
 *
 * No index store is written — store UNIQUE enforcement is a full-scan over
 * `uniqueConstraints` at write time. The signature is built by
 * {@link dedupeRowSignature} with one normalizer per constrained column, resolved from
 * `tableSchema.columns[idx].collation` through the connection's
 * `db.getKeyNormalizerResolver()`, so a per-column collation registered with
 * `db.registerCollation` is honored (matching write-time `compareSqlValues`
 * enforcement). A comparator-only collation raises: rows that cannot be bucketed
 * cannot be deduped. Columns whose declared type can never hold text take the
 * identity normalizer and so never raise.
 *
 * `violation` builds the error for the second row of a duplicate pair, where the statement's
 * plain wording does not fit.
 */
export async function validateUniqueOverExistingRows(
	rows: AsyncIterable<Row>,
	tableSchema: TableSchema,
	uc: UniqueConstraintSchema,
	keyNormalizers: KeyNormalizerResolver,
	violation?: (row: Row) => Error,
): Promise<void> {
	await assertNoDuplicateRows(
		rows,
		tableSchema,
		uc.columns,
		uc.columns.map(idx => {
			const column = tableSchema.columns[idx];
			return keyNormalizers(logicalTypeCanHoldText(column.logicalType) ? column.collation : undefined);
		}),
		uc.predicate ? compilePredicate(uc.predicate, tableSchema.columns, tableSchema.name) : undefined,
		violation,
	);
}

/**
 * Index-shaped twin of {@link validateUniqueOverExistingRows}, used by
 * `StoreModuleIndex.createIndex` when it has rows to judge beyond the committed ones. Dedupes on
 * the index's own columns under the index column's COLLATE (falling back to the table
 * column's), so it enforces exactly what `buildIndexEntries`' suppressed in-pass check
 * would have — over each judged stream instead of this module's committed rows.
 */
export async function validateUniqueIndexOverRows(
	rows: AsyncIterable<Row>,
	tableSchema: TableSchema,
	indexSchema: TableIndexSchema,
	keyNormalizers: KeyNormalizerResolver,
): Promise<void> {
	await assertNoDuplicateRows(
		rows,
		tableSchema,
		indexSchema.columns.map(col => col.index),
		indexDedupeNormalizers(tableSchema, indexSchema, keyNormalizers),
		indexSchema.predicate ? compilePredicate(indexSchema.predicate, tableSchema.columns, tableSchema.name) : undefined,
	);
}

/** Adapts a raw KV entry stream into the row stream the uniqueness validators consume. */
export async function* rowsFromEntries(entries: AsyncIterable<KVEntry>): AsyncIterable<Row> {
	for await (const entry of entries) {
		yield deserializeRow(entry.value);
	}
}

/**
 * The rows a DDL-issuing connection can SEE, as every pre-mutation probe in the ALTER
 * path needs them: a wrapper module's effective stream (`IssuerRowSources`) when the
 * isolation layer holds this transaction's staged rows outside the store, else this
 * table's own effective stream (committed rows merged with the module's buffered
 * puts/deletes). A violation here is the statement's own status (`CONSTRAINT`, `MISMATCH`).
 *
 * One fresh stream per call — an async generator is single-shot, and an
 * `EffectiveRowSource` is re-callable for exactly that reason, so a probe that needs
 * two walks calls this twice.
 */
export function effectiveDdlRows(table: StoreTable, rows?: IssuerRowSources): AsyncIterable<Row> {
	return rows ? rows.effective() : rowsFromEntries(table.iterateEffectiveEntries(buildFullScanBounds()));
}

/**
 * One state a rollback could return the table to, judged on its own by a row-validating DDL
 * with the same probe its effective rows get — a violation rewrapped as `BUSY`, "commit the
 * pending writes first" (`judgeRestorableStates`). See {@link rollbackStates}.
 */
export interface RollbackState {
	readonly rows: EffectiveRowSource;
	/**
	 * Whether the `set not null` NULL → DEFAULT backfill (`StoreTable.mapRowsAtIndex`) settles
	 * these rows: true for the committed rows, which it rewrites, and for a savepoint this
	 * module's own buffer holds, which its flush ends so the state can no longer be restored.
	 * False for a wrapper's savepoint frame, which no rewrite of this module reaches. A NULL in a
	 * state the backfill settles is filled; one it does not refuses, DEFAULT or not.
	 */
	readonly backfilled: boolean;
}

/**
 * Every state a rollback could return `table` to (docs/store.md § ALTER TABLE): the committed
 * rows — what a whole-transaction `rollback` restores — and the rows each open savepoint would
 * restore.
 *
 * Behind the isolation wrapper (`rows` supplied) the store holds only committed rows while the
 * wrapper stages everything pending, so the committed stream IS the whole-rollback state and
 * the savepoint states are the wrapper's (`IssuerRowSources.savepoints`). Unwrapped, the
 * module's own buffered writes and savepoints live in the coordinator's op log, so the states
 * are the committed rows and each savepoint's prefix of that log
 * (`StoreTableBase.bufferedRollbackScans`), and there are none when nothing is buffered for this
 * table.
 *
 * A non-empty list is also how `createIndex` knows it has rows to judge beyond the committed
 * ones. An arm that flushes the log before mutating takes {@link judgeRollbackStatesBeforeFlush}
 * instead, since the flush leaves nothing to restore.
 */
export async function rollbackStates(table: StoreTable, rows: IssuerRowSources | undefined): Promise<RollbackState[]> {
	if (!rows) {
		const own = await bufferedRestorableRowStates(table);
		return own ? [own.transaction, ...own.savepoints].map(stream => ({ rows: stream, backfilled: true })) : [];
	}
	return [
		{ rows: () => rowsFromEntries(table.iterateCommittedEntries(buildFullScanBounds())), backfilled: true },
		...rows.savepoints.map(frame => ({ rows: frame, backfilled: false })),
	];
}

/** {@link RestorableRowStates} as the store's decoded KV scans: async streams throughout. */
interface BufferedRowStates extends RestorableRowStates {
	readonly transaction: EffectiveRowSource;
	readonly savepoints: readonly EffectiveRowSource[];
}

/**
 * `VirtualTableModule.restorableRowStates` for a store table holding its own buffered writes: the
 * committed rows and each open savepoint's prefix of the coordinator's op log
 * (`StoreTableBase.bufferedRollbackScans`). The coordinator's savepoint stack is module-wide and
 * replayed per depth, so its index is the database's savepoint depth. Undefined when nothing is
 * buffered for the table — always so behind the isolation wrapper, which stages every pending
 * write itself.
 */
export async function bufferedRestorableRowStates(table: StoreTable): Promise<BufferedRowStates | undefined> {
	const [committed, ...savepoints] = await table.bufferedRollbackScans();
	if (!committed) return undefined;
	const decoded = (scan: () => AsyncIterable<KVEntry>): EffectiveRowSource => () => rowsFromEntries(scan());
	return { transaction: decoded(committed), savepoints: savepoints.map(decoded) };
}

/**
 * Runs `probe` — which throws `CONSTRAINT` / `MISMATCH` over a stream it finds in violation,
 * exactly as it does over the effective rows — over each of {@link rollbackStates}, rewrapping
 * such a throw as `BUSY` (`judgeRestorableStates`). `ddl` names the statement as the user wrote
 * it for the refusal; runs AFTER the effective pass so a visible violation keeps its own status.
 */
export async function judgeRollbackStates(
	table: StoreTable,
	rows: IssuerRowSources | undefined,
	probe: (state: RollbackState) => Promise<void>,
	ddl: string,
): Promise<void> {
	await judgeRestorableStates(await rollbackStates(table, rows), probe, ddl, table.tableName);
}

/**
 * {@link judgeRollbackStates} for an arm that always flushes the coordinator's buffer before it
 * mutates (`StoreModuleBase.ddlCommitPendingOps`). Unwrapped, that flush makes every buffered
 * write durable and ends the savepoints, so no state a probe could fault can ever be restored,
 * and refusing over one would reject a statement that is safe. Only a wrapper's states remain.
 */
export async function judgeRollbackStatesBeforeFlush(
	table: StoreTable,
	rows: IssuerRowSources | undefined,
	probe: (state: RollbackState) => Promise<void>,
	ddl: string,
): Promise<void> {
	if (rows) await judgeRollbackStates(table, rows, probe, ddl);
}

/**
 * Per-column key normalizers for a UNIQUE INDEX dedupe signature, drawing each column's
 * collation from the index column (if it carries one) else the underlying table column —
 * so the signature honors a per-column collation registered on this connection, matching
 * write-time enforcement.
 *
 * A column whose declared type can never hold text takes the identity normalizer regardless
 * of its collation (the signature serializer normalizes only string values), so a comparator-only
 * collation named on an integer column is not rejected here when the engine's own hash sites
 * would accept it.
 *
 * NOTE: a JSON (or other collation-blind-but-text-capable) index column with a
 * comparator-only custom collation (registered with no key normalizer) passes DDL —
 * `assertIndexKeyCollationsCanKey` checks `resolveIndexKeyCollations`, which keys such a
 * column hard-`BINARY` regardless of the declared name, and `BINARY` always has a
 * normalizer — but THIS resolver looks up the column's own declared name (JSON can hold
 * text, so it takes the textual branch above), and `keyNormalizers` throws for a name with
 * no registered normalizer. The DDL-time check and this one are asking two different
 * questions (can the physical key encode vs. can the dedupe signature encode) and can
 * disagree. Confirmed by inspection, not exercised by a test: this surfaces as a thrown
 * error at `CREATE UNIQUE INDEX` — confusing, since the same statement's key-collation gate
 * just passed — but not a correctness hole (no bad state is built). If this needs a
 * friendlier message, that is a follow-up, not implied by this ticket.
 */
function indexDedupeNormalizers(
	tableSchema: TableSchema,
	indexSchema: TableIndexSchema,
	keyNormalizers: KeyNormalizerResolver,
): KeyNormalizer[] {
	return indexSchema.columns.map(col => {
		const column = tableSchema.columns[col.index];
		return keyNormalizers(logicalTypeCanHoldText(column.logicalType)
			? (col.collation ?? column.collation)
			: undefined);
	});
}

/**
 * Collation- and identity-aware dedupe signature of `row` over `colIndices`: each value
 * runs through its column's key transform (`storeDedupeKeyTransform` — TIMESPAN's
 * total-seconds `groupKey`, so 'PT1H' and 'PT60M' sign identically; JSON's structural
 * bytes for everything but a string scalar, so reorder-equal objects sign identically
 * while a string scalar is left for `serializeKey`'s normalizer) before `serializeKey`
 * applies the per-column normalizer. Returns null when any covered value
 * is NULL (SQL UNIQUE allows multiple NULLs). The build/validate-time twin of the
 * write-time typed compare in `StoreTable.uniqueColumnComparators`.
 *
 * NOTE: `transforms` normalizes STRING values only through `serializeKey`'s collation
 * normalizer — a transform whose output is a `Uint8Array` (as `storeSemanticKeyTransform`
 * would produce) bypasses that normalizer entirely (`serializeKey` tags a byte array
 * `x:` and never consults it). So any future semantic-ordering logical type that BOTH
 * carries a key transform AND honors a collation in its `compare` (like JSON_TYPE) needs
 * its own `storeDedupeKeyTransform` branch, or its build-time UNIQUE check silently
 * degrades to BINARY while the write-time check honors the collation.
 */
function dedupeRowSignature(
	row: Row,
	colIndices: readonly number[],
	normalizers: readonly KeyNormalizer[],
	transforms: ReadonlyArray<((v: SqlValue) => SqlValue) | undefined>,
): string | null {
	const values = colIndices.map((c, i) => {
		const v = row[c];
		const transform = transforms[i];
		return transform && v !== null ? transform(v) : v;
	});
	return serializeKey(values, normalizers);
}

/**
 * Throws CONSTRAINT on the first pair of `rows` that share a signature over `columnIndices`.
 *
 * SQL NULL semantics: {@link dedupeRowSignature} returns null when any constrained column is
 * NULL, and such rows never collide. A partial `predicate` restricts the judged set to rows
 * it accepts unambiguously. Shared by {@link validateUniqueOverExistingRows}
 * (constraint columns) and {@link validateUniqueIndexOverRows} (index columns).
 */
async function assertNoDuplicateRows(
	rows: AsyncIterable<Row>,
	tableSchema: TableSchema,
	columnIndices: readonly number[],
	normalizers: readonly KeyNormalizer[],
	predicate: CompiledPredicate | undefined,
	violation?: (row: Row) => Error,
): Promise<void> {
	const transforms = resolveDedupeKeyTransforms(columnIndices, tableSchema.columns);
	const seen = new Set<string>();
	for await (const row of rows) {
		if (predicate && predicate.evaluate(row) !== true) continue;

		const keySig = dedupeRowSignature(row, columnIndices, normalizers, transforms);
		if (keySig === null) continue;

		if (seen.has(keySig)) {
			if (violation) throw violation(row);
			const colNames = columnIndices.map(i => tableSchema.columns[i]?.name ?? String(i)).join(', ');
			throw new QuereusError(
				`UNIQUE constraint failed: ${tableSchema.name} (${colNames})`,
				StatusCode.CONSTRAINT,
			);
		}
		seen.add(keySig);
	}
}
