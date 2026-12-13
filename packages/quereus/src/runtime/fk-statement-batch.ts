import type { Database } from '../core/database.js';
import type { TableSchema } from '../schema/table.js';
import { resolveReferencedColumnsForEnforcement, tableDeclaresReplaceConflict } from '../schema/table.js';
import { propagationReaches } from '../schema/fk-propagation.js';
import type { ConflictResolution } from '../common/constants.js';
import type { Row, SqlValue } from '../common/types.js';
import { StatusCode } from '../common/types.js';
import { QuereusError, throwIfAborted } from '../common/errors.js';
import { createLogger } from '../common/logger.js';
import { quoteIdentifier } from '../emit/ast-stringify.js';
import { createCollationRowComparator, resolveCollationFunctions } from '../util/comparison.js';
import { canonicalJsonString } from '../util/json-canonical.js';
import { conflictAdmitsStatementEndFkWork, type BatchableRestrictFk } from '../planner/building/foreign-key-builder.js';
import { type FkColumnMatch, physicalFkColumnMatches, fkMatchWhere, anyReferencedColumnChanged } from './fk-column-match.js';
import { fkChildWriteHead, fkCascadeUpdateHead, withFkCascadeReentry, type FkChildWrite, type FkKeyMove } from './foreign-key-actions.js';

const log = createLogger('runtime:fk-batch');

// ---------------------------------------------------------------------------
// Per-statement parent-side foreign-key work.
//
// A parent DELETE/UPDATE that clears a gate collects each affected row's OLD
// referenced-key tuple per inbound key during the row loop, and at the end of the
// statement (before its savepoint releases) does each key's work once over the
// whole collection instead of once per row:
//
// - RESTRICT (`getBatchableRestrictFks`, planner/building/foreign-key-builder.ts):
//   one chunked existence probe per key. See docs/runtime-dml.md § Batched RESTRICT.
// - cascade / set null / set default ({@link getBatchableFkActions}): one chunked
//   child DELETE/UPDATE per key; ON UPDATE CASCADE also collects each key's NEW tuple
//   and maps old to new in one CASE. See docs/runtime-dml.md § Batched FK actions.
//
// The two gates never both admit one statement today (the RESTRICT gate needs every
// inbound key to be RESTRICT, the action gate at least one propagating key), but the
// end-of-statement order is fixed anyway: RESTRICT flush, then action flush.
// ---------------------------------------------------------------------------

/** One inbound key's per-statement-execution collection of OLD referenced-key tuples. */
export interface FkKeyBatchEntry extends BatchableRestrictFk {
	/** Per FK column: the match operand and the UPDATE short-circuit's key equality. */
	readonly matches: readonly FkColumnMatch[];
	/** Deduplicated OLD referenced-key tuples, keyed by an injective serialization. */
	readonly keys: Map<string, SqlValue[]>;
	/**
	 * ON UPDATE CASCADE only: under each key of {@link keys}, the NEW referenced-key tuple
	 * of the parent row that first contributed that OLD tuple (its stored NEW image).
	 */
	readonly newKeys?: Map<string, SqlValue[]>;
}

export type ParentRestrictBatch = FkKeyBatchEntry[];

/**
 * Whether `foreign_keys` is on, for a batch flush about to skip its work when it is not. When it
 * is off, first marks unverified the keys of the entries that collected a parent key (for an
 * UPDATE the batch collects only changed ones): the batch form of `parentSideForeignKeysEnforced`.
 */
function batchedForeignKeysEnforced(db: Database, batch: readonly FkKeyBatchEntry[]): boolean {
	if (db.options.getBooleanOption('foreign_keys')) return true;
	db.schemaManager._markForeignKeysUnverified(batch.filter(entry => entry.keys.size > 0));
	return false;
}

/** A propagating action the statement batch carries out. */
export type BatchedFkAction = 'cascade' | 'setNull' | 'setDefault';

/** One inbound propagating key eligible for the per-statement action batch — output of {@link getBatchableFkActions}. */
export interface BatchableFkAction extends BatchableRestrictFk {
	readonly action: BatchedFkAction;
}

export interface FkActionBatchEntry extends FkKeyBatchEntry {
	readonly action: BatchedFkAction;
}

export type FkActionBatch = FkActionBatchEntry[];

/** Keys probed per RESTRICT child-table query — a handful of compiles per statement, not one per row. */
const RESTRICT_BATCH_CHUNK = 500;

/** Most keys one batched action statement carries; chunk sizes are the powers of two up to it. */
const ACTION_BATCH_CHUNK_MAX = 512;

/** Most keys one batched action statement carries for a composite key; see {@link actionKeysPerStatement}. */
const COMPOSITE_ACTION_CHUNK_MAX = 16;

/** Most moves one batched ON UPDATE CASCADE statement maps for a one-column key; see {@link cascadeMovesPerStatement}. */
const CASCADE_UPDATE_CHUNK_MAX = 64;

function newKeyBatchEntry<T extends BatchableRestrictFk>(parentTable: TableSchema, fk: T): T & FkKeyBatchEntry {
	return {
		...fk,
		matches: physicalFkColumnMatches(fk.childTable, fk.fk, parentTable, fk.parentColIndices),
		keys: new Map<string, SqlValue[]>(),
	};
}

/**
 * Allocate the per-statement-execution accumulation state for the batchable
 * inbound RESTRICT FKs. Must be called once per execution (never cached on the
 * emit closure) so a re-run prepared statement starts empty.
 */
export function createParentRestrictBatch(
	parentTable: TableSchema,
	fks: readonly BatchableRestrictFk[],
): ParentRestrictBatch {
	return fks.map(fk => newKeyBatchEntry(parentTable, fk));
}

/**
 * Allocate the per-statement-execution accumulation state for the batchable inbound
 * propagating keys. Once per execution, as {@link createParentRestrictBatch}.
 */
export function createFkActionBatch(
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	fks: readonly BatchableFkAction[],
): FkActionBatch {
	return fks.map(fk => {
		const entry = newKeyBatchEntry(parentTable, fk);
		return operation === 'update' && fk.action === 'cascade'
			? { ...entry, newKeys: new Map<string, SqlValue[]>() }
			: entry;
	});
}

/**
 * The action gate: which inbound propagating keys (`cascade`, `set null`, `set default`)
 * of a DELETE/UPDATE on `tableSchema` run once per statement over the collected parent
 * keys instead of once per row. Returns those keys (empty when there are none), or
 * `undefined` to keep every action of the statement on the per-row path — all or
 * nothing per statement, like the RESTRICT gate. Runtime-only: unlike RESTRICT, the plan
 * builds nothing per row for actions, so there is no plan side to agree with.
 *
 * `undefined` when:
 * - `foreign_keys` is off;
 * - the write is lens-routed;
 * - the statement's conflict resolution is not default/ABORT/ROLLBACK;
 * - UPDATE: the table declares `on conflict replace` — a REPLACE eviction runs its delete
 *   cascade per row immediately, which could interleave with the deferred update actions
 *   differently from today;
 * - UPDATE: the propagating keys lead back to the table itself — a deferred action could
 *   rewrite a row the statement already wrote, where per row the statement's own write
 *   lands last. DELETE batches self-referencing and cyclic keys: a row the statement
 *   deleted is simply gone.
 *
 * Resolves each key's referenced columns here, so a malformed key (column-count mismatch)
 * raises even for a statement that matches no rows, as the RESTRICT gate does.
 */
// NOTE: lens-routed writes keep per-row actions (the lens walker and the divergent-key
// suppression decide per row), so a bulk delete through a lens view still pays one child
// statement per row per key. If that shows up as slow, batch `executeLensForeignKeyActions`
// the same way. The multi-table-parent logical-row seam
// (`runtime/lens-parent-fk-logical-rows.ts`) is unbatched for the same reason and is the
// easier of the two to fix: its whole affected set is already materialized as one captured
// row array, so each key collapses into one child statement over the captured keys without
// any new plumbing.
export function getBatchableFkActions(
	db: Database,
	tableSchema: TableSchema,
	operation: 'delete' | 'update',
	onConflict: ConflictResolution | undefined,
	lensRouted: boolean,
): BatchableFkAction[] | undefined {
	if (!db.options.getBooleanOption('foreign_keys')) return undefined;
	if (lensRouted) return undefined;
	if (!conflictAdmitsStatementEndFkWork(onConflict)) return undefined;

	const batchable: BatchableFkAction[] = [];
	for (const { childTable, fk } of db.schemaManager.getReferencingForeignKeys(tableSchema.schemaName, tableSchema.name)) {
		const action = operation === 'delete' ? fk.onDelete : fk.onUpdate;
		if (action === 'restrict') continue;
		const parentColIndices = resolveReferencedColumnsForEnforcement(fk, tableSchema, childTable);
		batchable.push({ childTable, fk, parentColIndices, action });
	}
	if (operation === 'update' && batchable.length > 0) {
		if (tableDeclaresReplaceConflict(tableSchema)) return undefined;
		if (propagationReaches(db.schemaManager, tableSchema, 'update', tableSchema)) return undefined;
	}
	return batchable;
}

/**
 * Injective serialization of a referenced-key tuple for dedup. Each segment is
 * type-tagged and (for variable-length payloads) length-prefixed, so two
 * distinct tuples can never collide — a collision would silently drop a key.
 * BINARY by design: two keys equal only under the FK collation (`'alice'` /
 * `'ALICE'`) stay two entries, which costs one redundant match, never a missed one.
 */
function serializeKeyTuple(values: SqlValue[]): string {
	let out = '';
	for (const v of values) {
		if (typeof v === 'number') out += `n${v};`;
		else if (typeof v === 'bigint') out += `i${v};`;
		else if (typeof v === 'string') out += `s${v.length}:${v};`;
		else if (v instanceof Uint8Array) out += `b${v.length}:${Array.from(v).join(',')};`;
		else if (typeof v === 'boolean') out += `t${v};`;
		else if (v === null) out += 'z;';
		else {
			// A JSON key: `String(v)` would collapse every object to `[object Object]`.
			const json = canonicalJsonString(v);
			out += `j${json.length}:${json};`;
		}
	}
	return out;
}

/**
 * Accumulate one mutated parent row's OLD referenced-key tuples into a key batch
 * (RESTRICT or action) — the batched replacement for the per-row work, applying the
 * same skip rules: MATCH SIMPLE (a tuple containing NULL is unreferenceable) and, for
 * UPDATE, the referenced-column-change short-circuit. An entry that collects NEW tuples
 * ({@link FkKeyBatchEntry.newKeys}) takes them from `newRow`, which must then be the
 * stored NEW image.
 */
export function accumulateFkBatchKeys(
	db: Database,
	batch: readonly FkKeyBatchEntry[],
	operation: 'delete' | 'update',
	oldRow: Row,
	newRow?: Row,
): void {
	for (const entry of batch) {
		// UPDATE: only rows that actually re-key a referenced column contribute.
		if (operation === 'update' && newRow !== undefined) {
			if (!anyReferencedColumnChanged(db, entry.parentColIndices, entry.matches, oldRow, newRow)) continue;
		}

		// MATCH SIMPLE: NULL parent values cannot be referenced.
		const values = entry.parentColIndices.map(idx => oldRow[idx]) as SqlValue[];
		if (values.some(v => v === null || v === undefined)) continue;

		const key = serializeKeyTuple(values);
		if (entry.keys.has(key)) continue;
		entry.keys.set(key, values);
		if (entry.newKeys && newRow !== undefined) {
			entry.newKeys.set(key, entry.parentColIndices.map(idx => newRow[idx]));
		}
	}
}

/**
 * The `WHERE` matching child rows that reference any of `tuples`, with its parameters in
 * textual order: `<op> in (?, …)` for a one-column key, an OR of `(<a op> = ? and <b op> = ?)`
 * for a composite one. Each operand compares under the key's collation and each parameter
 * carries the key's type ({@link FkColumnMatch}), exactly as the per-row `<op> = ?` does.
 * The composite shape is load-bearing: the constraint extractor collapses an OR of whole-key
 * conjunctions into one list of key tuples, which a child index on the key columns seeks.
 */
function batchedKeyMatch(matches: readonly FkColumnMatch[], tuples: readonly (readonly SqlValue[])[]): { where: string; params: SqlValue[] } {
	if (matches.length === 1) {
		return {
			where: `${matches[0].childOperand} in (${tuples.map(() => matches[0].keyParam).join(', ')})`,
			params: tuples.map(t => t[0]),
		};
	}
	return {
		where: tuples.map(() => `(${fkMatchWhere(matches)})`).join(' or '),
		params: tuples.flat(),
	};
}

/**
 * End-of-statement flush: one chunked probe per inbound RESTRICT FK over the
 * accumulated key tuples. Fired by `runWithStatementSavepoints` after the row
 * loop and BEFORE the action flush, the deferred-maintenance flush and the statement
 * savepoint release, so a hit throws the existing RESTRICT error shape and rolls the
 * whole statement back. Re-checks the `foreign_keys` pragma and the
 * trust-the-origin suppression at flush time, mirroring the per-row pre-check.
 *
 * The probe selects the FK columns (not `select 1`) so the violating key stays
 * available for a future richer message; the message itself is unchanged and
 * matcher-compatible (`/constraint|foreign|fk/i`). Comparison rides plain SQL
 * `=` / `IN` against the child column under the FK's resolved collation
 * ({@link FkColumnMatch}) — the same comparison as the per-row `NOT EXISTS`.
 */
export async function flushParentRestrictBatch(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	batch: ParentRestrictBatch,
): Promise<void> {
	if (db._isFkRestrictSuppressed()) return;
	if (!batchedForeignKeysEnforced(db, batch)) return;

	for (const entry of batch) {
		if (entry.keys.size === 0) continue;
		const { childTable } = entry;
		const childColQuoted = entry.fk.columns.map(idx => quoteIdentifier(childTable.columns[idx].name));
		const schemaPrefix = childTable.schemaName.toLowerCase() !== 'main'
			? `${quoteIdentifier(childTable.schemaName)}.`
			: '';
		const from = `${schemaPrefix}${quoteIdentifier(childTable.name)}`;

		const tuples = [...entry.keys.values()];
		for (let i = 0; i < tuples.length; i += RESTRICT_BATCH_CHUNK) {
			const chunk = tuples.slice(i, i + RESTRICT_BATCH_CHUNK);
			const { where, params } = batchedKeyMatch(entry.matches, chunk);
			const sql = `select ${childColQuoted.join(', ')} from ${from} where ${where} limit 1`;

			log('RESTRICT batch check (%s): child=%s keys=%d', operation, childTable.name, chunk.length);

			const stmt = db.prepare(sql);
			try {
				stmt.bindAll(params);
				let referenced = false;
				for await (const _row of stmt._iterateRowsRaw()) {
					referenced = true;
					break;
				}
				if (referenced) {
					const opName = operation === 'delete' ? 'DELETE' : 'UPDATE';
					throw new QuereusError(
						`FOREIGN KEY constraint failed: ${opName} on '${parentTable.name}' violates RESTRICT from '${childTable.name}'`,
						StatusCode.CONSTRAINT,
					);
				}
			} finally {
				await stmt.finalize();
			}
		}
	}
}

/**
 * End-of-statement flush of the propagating actions: for each inbound key with collected
 * parent keys, in the order `getReferencingForeignKeys` lists them, the child statement the
 * per-row action issues ({@link fkChildWriteHead}) with a `WHERE` matching every collected
 * key ({@link batchedKeyMatch}). Fired by `runWithStatementSavepoints` after the RESTRICT
 * flush and before the deferred-maintenance flush and the statement savepoint release, so
 * a failing child write rolls the whole statement back. Re-checks `foreign_keys` at flush
 * time, as the per-row action does at call time.
 *
 * Each child statement is a multi-row DELETE/UPDATE of its own and batches its own keys,
 * so a cascade costs one statement per chunk per key per level, and a self-referencing or
 * cyclic cascade ends when a level matches no rows.
 */
export async function flushFkActionBatch(
	db: Database,
	parentTable: TableSchema,
	operation: 'delete' | 'update',
	batch: FkActionBatch,
	signal?: AbortSignal,
): Promise<void> {
	if (!batchedForeignKeysEnforced(db, batch)) return;

	for (const entry of batch) {
		if (entry.keys.size === 0) continue;
		if (entry.newKeys) {
			await flushCascadeUpdate(db, parentTable, entry, entry.newKeys, signal);
			continue;
		}
		const head = fkChildWriteHead(entry.childTable, entry.fk, batchedChildWrite(operation, entry.action));
		for (const chunk of powerOfTwoChunks([...entry.keys.values()], actionKeysPerStatement(entry.matches))) {
			throwIfAborted(signal);
			const { where, params } = batchedKeyMatch(entry.matches, chunk);
			const sql = `${head} WHERE ${where}`;
			log('%s %s batch on %s: child=%s keys=%d', operation, entry.action, parentTable.name, entry.childTable.name, chunk.length);
			await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, params, signal));
		}
	}
}

function batchedChildWrite(operation: 'delete' | 'update', action: BatchedFkAction): FkChildWrite {
	if (action !== 'cascade') return action;
	if (operation === 'delete') return 'delete';
	// `createFkActionBatch` gives every ON UPDATE CASCADE entry its NEW keys, which route it to `flushCascadeUpdate`.
	throw new QuereusError('Internal: an ON UPDATE CASCADE batch entry has no NEW keys', StatusCode.INTERNAL);
}

/**
 * One key's ON UPDATE CASCADE: the collected OLD → NEW moves, in accumulation (row) order, as
 * `UPDATE child SET <fk cols> = <mapping> WHERE <batched match over the OLD keys>`
 * ({@link fkCascadeUpdateHead}, {@link batchedKeyMatch}), in chunks of
 * {@link cascadeMovesPerStatement} padded like the other actions' (a repeated move maps nothing
 * new). Each statement maps every child it matches once, from its own parent's old key to that
 * parent's new key. Chunks run in order, so a chunk whose OLD key equals an earlier chunk's NEW
 * key would match the children that chunk just moved and move them again; when that can happen
 * ({@link chunkedMovesRematch}) the whole mapping goes as one statement.
 */
async function flushCascadeUpdate(
	db: Database,
	parentTable: TableSchema,
	entry: FkActionBatchEntry,
	newKeys: ReadonlyMap<string, SqlValue[]>,
	signal: AbortSignal | undefined,
): Promise<void> {
	const moves = [...entry.keys].map(([key, oldKey]): FkKeyMove => ({ oldKey, newKey: newKeyFor(newKeys, key) }));
	const perStatement = cascadeMovesPerStatement(entry.matches);
	// NOTE: the single statement tries the CASE branches in order for every child row it matches,
	// so a re-key of N parents whose new keys meet later old keys costs O(children × N)
	// comparisons (a chained re-key of 2,000 parents with one child each: about 2 s on the memory
	// module, where per-row statements overflowed the stack). Reachable only through a referenced
	// key that is not unique, or one the foreign key compares more loosely than the parent's own
	// uniqueness. If large such re-keys show up, switch to two passes: read the matched children's
	// keys first, then update them by primary key.
	const chunkSize = chunkedMovesRematch(db, entry.matches, moves, perStatement) ? moves.length : perStatement;
	for (const chunk of powerOfTwoChunks(moves, chunkSize)) {
		throwIfAborted(signal);
		const { head, params: setParams } = fkCascadeUpdateHead(entry.childTable, entry.fk, entry.matches, chunk);
		const { where, params: whereParams } = batchedKeyMatch(entry.matches, chunk.map(move => move.oldKey));
		const sql = `${head} WHERE ${where}`;
		log('update cascade batch on %s: child=%s keys=%d', parentTable.name, entry.childTable.name, chunk.length);
		await withFkCascadeReentry(db, () => db._internalStatementCache.run(sql, [...setParams, ...whereParams], signal));
	}
}

/**
 * Most moves one ON UPDATE CASCADE statement carries. A composite key goes one per statement, so
 * the mapping collapses to the per-row `SET a = ?, b = ?`. Its `where` would seek as a list of key
 * tuples, as the other actions' does ({@link actionKeysPerStatement}); the limit is the mapping,
 * which for several moves is a searched CASE per key column (`case when a = ? and b = ? then …`),
 * measured about four times dearer per branch tried than the simple CASE a one-column key gets
 * (see `simpleCaseCascadeSet`, runtime/foreign-key-actions.ts). A one-column key's mapping CASE is
 * tried branch by branch for every child row the statement matches, so the chunk size trades
 * statements against branches tried. Measured on
 * the memory module, re-keying 2,000 parents of an indexed child: against per-row statements, 64
 * moves per statement cut the cascade's own cost (the run minus the same parent and child updates
 * with `foreign_keys` off) by 57% with one child per parent and 37% with five; 16 measured
 * the same within noise, and 512 only 46% and 22%.
 */
function cascadeMovesPerStatement(matches: readonly FkColumnMatch[]): number {
	return matches.length === 1 ? CASCADE_UPDATE_CHUNK_MAX : 1;
}

function newKeyFor(newKeys: ReadonlyMap<string, SqlValue[]>, key: string): SqlValue[] {
	const newKey = newKeys.get(key);
	if (newKey === undefined) {
		throw new QuereusError('Internal: an ON UPDATE CASCADE batch key has no NEW tuple', StatusCode.INTERNAL);
	}
	return newKey;
}

/**
 * Whether applying `moves` in chunks of `chunkSize`, one chunk after another, could move a child
 * twice: some move's NEW key equals the OLD key of a move in a LATER chunk, under the key's
 * equality ({@link FkColumnMatch.keyEquality}, value identity when undefined — `1` equals `1n`).
 * The later chunk would then match the children the earlier one just moved there. Moves in one
 * chunk map simultaneously, and a NEW key equal to an earlier chunk's OLD key is harmless: those
 * children have already left.
 *
 * A parent that checks its key's uniqueness row by row never produces such a pair under the
 * key's own comparison — the earlier row would have collided with the later row's key, still in
 * place. It can when the referenced columns are not unique, or when the foreign key compares more
 * loosely than their uniqueness (a NOCASE key over a BINARY unique column: one row `'a'` → `'C'`,
 * a later row `'c'` → `'d'`).
 */
function chunkedMovesRematch(
	db: Database,
	matches: readonly FkColumnMatch[],
	moves: readonly FkKeyMove[],
	chunkSize: number,
): boolean {
	if (moves.length <= chunkSize) return false;
	const compare = createCollationRowComparator(
		resolveCollationFunctions(db.getCollationResolver(), matches.map(m => m.keyEquality)));
	const chunkOf = (index: number): number => Math.floor(index / chunkSize);
	const lastChunkByOldKey = lastChunkPerKey(moves.map((move, i) => ({ key: move.oldKey, chunk: chunkOf(i) })), compare);
	return moves.some((move, i) => {
		const found = findSortedKey(lastChunkByOldKey, move.newKey, compare);
		return found !== undefined && found.chunk > chunkOf(i);
	});
}

interface KeyChunk {
	readonly key: readonly SqlValue[];
	chunk: number;
}

type TupleCompare = (a: readonly SqlValue[], b: readonly SqlValue[]) => number;

/** `keys` sorted by `compare`, keys equal under it merged into one entry holding their latest chunk. */
function lastChunkPerKey(keys: KeyChunk[], compare: TupleCompare): KeyChunk[] {
	keys.sort((a, b) => compare(a.key, b.key));
	const merged: KeyChunk[] = [];
	for (const k of keys) {
		const last = merged[merged.length - 1];
		if (last !== undefined && compare(last.key, k.key) === 0) last.chunk = Math.max(last.chunk, k.chunk);
		else merged.push({ ...k });
	}
	return merged;
}

function findSortedKey(sorted: readonly KeyChunk[], key: readonly SqlValue[], compare: TupleCompare): KeyChunk | undefined {
	let lo = 0;
	let hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const c = compare(sorted[mid].key, key);
		if (c === 0) return sorted[mid];
		if (c < 0) lo = mid + 1;
		else hi = mid - 1;
	}
	return undefined;
}

/**
 * Most keys one action statement carries for a key matching `matches`.
 *
 * A one-column key goes up to {@link ACTION_BATCH_CHUNK_MAX}: `in (…)` seeks a child index and
 * tests membership in one set per row. A composite key's OR of whole-key conjunctions seeks a
 * child index on its columns as a list of key tuples, but its cost grows with the chunk in two
 * places a set does not: planning the OR (about 300 ms at 512 keys on the memory module, paid
 * once per statement shape), and, when the child index covers only part of the key (`(a)` for a
 * key `(a, b)`), re-checking the whole OR on every row the seek fetches. Measured on the built
 * package, `delete from p where a < 1000` cascading over 1,000 composite keys into a
 * 40,000-row child (medians of fresh processes): one key per statement took 152 ms on the
 * memory module with the child indexed on `(a, b)` and 155 ms on `(a)` (LevelDB 1,408 / 1,401
 * ms); 16 keys took 111 / 138 ms (LevelDB 1,063 / 1,110 ms), and stayed ahead with a warm
 * statement cache (92 / 115 ms against 126 / 130); 512 took 344 / 3,099 ms cold and 91 / 2,433
 * ms warm. An unindexed child pays one scan per chunk instead of one per key: 27 s at one key,
 * 8 s at 16, 16 s at 512 (every row tests every branch of its chunk).
 *
 * A composite key with a match that does not compare the bare child column
 * ({@link FkColumnMatch.comparesBareChildColumn}) stays at one key per statement.
 */
// NOTE: such a key's OR does not collapse to a key-tuple seek, so a chunk scans the child table,
// while the per-key `a = ? and b collate nocase = ?` still seeks an index on the key's leading
// bare columns. Batching it would win only on a child with no index usable on those columns; if
// bulk deletes against such children show up slow, read the child's indexes here and batch then.
function actionKeysPerStatement(matches: readonly FkColumnMatch[]): number {
	if (matches.length === 1) return ACTION_BATCH_CHUNK_MAX;
	return matches.every(m => m.comparesBareChildColumn) ? COMPOSITE_ACTION_CHUNK_MAX : 1;
}

/**
 * Splits `tuples` into chunks of at most `max` keys, padding each to a power of two by
 * repeating its last tuple (a repeated key matches nothing new). Each key then has at most
 * ten statement shapes (1, 2, 4, …, 512 keys), so the internal statement cache reuses
 * compiled statements across statements and rows: a run of single-row DELETEs binds the
 * same one-key statement each time.
 */
function* powerOfTwoChunks<T>(tuples: readonly T[], max: number): Generator<T[]> {
	for (let i = 0; i < tuples.length; i += max) {
		const chunk = tuples.slice(i, i + max);
		const size = nextPowerOfTwo(chunk.length);
		const last = chunk[chunk.length - 1];
		while (chunk.length < size) chunk.push(last);
		yield chunk;
	}
}

function nextPowerOfTwo(n: number): number {
	let p = 1;
	while (p < n) p *= 2;
	return p;
}
