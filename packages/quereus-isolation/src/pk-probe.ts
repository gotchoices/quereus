import type { CollationFunction, CollationResolver, Row, SqlValue, TableSchema, VirtualTable } from '@quereus/quereus';
import {
	BINARY_COLLATION,
	QuereusError,
	StatusCode,
	compareSqlValuesFast,
	createTypedComparator,
	hasSemanticOrdering,
	resolveCollationFunctions,
} from '@quereus/quereus';
import { makePkPointLookupFilter } from './filter-info.js';

/** Compares one primary-key column's values. Returns <0 / 0 / >0 like `compareSqlValues`. */
type ColumnCompare = (a: SqlValue, b: SqlValue) => number;

/** Fallback for a key position past the end of the primary-key definition. */
const BINARY_COMPARE: ColumnCompare = (a, b) => compareSqlValuesFast(a, b, BINARY_COLLATION);

/**
 * Per-primary-key-column comparison functions plus each column's declared sort direction.
 *
 * Each comparator is the type's own `compare` for a semantic-ordering column (TIMESPAN,
 * JSON — see the engine's `hasSemanticOrdering`), else `compareSqlValuesFast` under the
 * column's declared collation. Both backends collapse semantically-equal spellings onto
 * one row (the memory table's typed BTree; the store's `groupKey`-transformed key bytes)
 * and key rows collation-aware, so the isolation layer must call 'PT1H' and 'PT60M' — and
 * 'apple' and 'APPLE' under NOCASE — the same key too.
 *
 * `directions` is the ORDERING half and is positionally aligned with `compares`; equality
 * ignores it, since direction cannot change whether two values are equal.
 *
 * Build this ONCE per schema, above any row loop: the collation resolver throws on an
 * unregistered name and is not inlinable. Resolution is not retroactive — a collation
 * registered *after* the shape was built is not picked up, the same contract
 * `Database.registerCollation` documents engine-wide.
 *
 * NOTE: these are the *comparison* collations only. The store's physical key bytes are
 * produced by the key NORMALIZER of the same collation, resolved through the same
 * connection's registry, so the two agree on equality — but only on ORDER for a collation
 * asserting `orderPreserving` (see docs/store.md § Order preservation).
 */
export interface PkKeyShape {
	readonly compares: ReadonlyArray<ColumnCompare>;
	readonly directions: readonly boolean[];
}

/**
 * The shape of a schema that has not been populated yet; never mutated. An empty shape
 * degrades every key position to BINARY, matching the "no PK definition" behaviour.
 */
export const EMPTY_PK_KEY_SHAPE: PkKeyShape = { compares: [], directions: [] };

/** Builds the {@link PkKeyShape} for `schema`'s primary key. */
export function makePkKeyShape(schema: TableSchema | undefined, resolveCollation: CollationResolver): PkKeyShape {
	if (!schema) return EMPTY_PK_KEY_SHAPE;
	const pkDef = schema.primaryKeyDefinition ?? [];
	const collations: CollationFunction[] = resolveCollationFunctions(
		resolveCollation,
		pkDef.map(pk => schema.columns[pk.index]?.collation),
	);
	const compares = pkDef.map((pk, i): ColumnCompare => {
		const logicalType = schema.columns[pk.index]?.logicalType;
		if (hasSemanticOrdering(logicalType)) return createTypedComparator(logicalType);
		const collation = collations[i] ?? BINARY_COLLATION;
		return (a, b) => compareSqlValuesFast(a, b, collation);
	});
	return { compares, directions: pkDef.map(pk => !!pk.desc) };
}

/**
 * Equality over a primary-key tuple: each column under its declared collation, and a
 * semantic-ordering type through its own comparator.
 */
export type PkEquals = (a: readonly SqlValue[], b: readonly SqlValue[]) => boolean;

/** Derives the equality test from an already-built {@link PkKeyShape}. */
export function pkEqualsFromShape(shape: PkKeyShape): PkEquals {
	const { compares } = shape;
	return (a, b) => {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if ((compares[i] ?? BINARY_COMPARE)(a[i], b[i]) !== 0) return false;
		}
		return true;
	};
}

/**
 * Builds a {@link PkEquals} for `schema`'s primary key. Memoize the result per schema —
 * this sits on the per-write path.
 */
export function makePkEquals(schema: TableSchema | undefined, resolveCollation: CollationResolver): PkEquals {
	return pkEqualsFromShape(makePkKeyShape(schema, resolveCollation));
}

/**
 * Finds the row of `table` carrying `pk`, driving the primary-key index when the module
 * can serve it.
 *
 * A hand-built FilterInfo is a REQUEST, not a contract: the module never negotiated these
 * constraints through `getBestAccessPlan`, so it may legitimately answer with any superset
 * of the requested rows — up to the whole table — and there is no engine above a direct
 * `query()` call to reapply the constraints as a residual. Every yielded row is therefore
 * checked against `pk` before it is believed.
 *
 * The check runs over the WHOLE iteration rather than stopping at row #1: stopping would
 * turn a false positive ("some unrelated row exists ⇒ the key is taken") into a false
 * negative ("row #1 is not it ⇒ the key is free"), which lets a genuine duplicate key
 * through. For a module that actually seeks, the iteration is one row and nothing changes.
 *
 * NOTE: a module that cannot seek the primary key now pays a full scan per probe instead
 * of returning a wrong answer. If a scan-only backend ever shows up as slow on
 * write-heavy transactions, cache the probe per statement — do not restore the trust.
 */
export async function probeRowByPk(
	table: VirtualTable,
	pkIndices: readonly number[],
	pk: readonly SqlValue[],
	pkEquals: PkEquals,
): Promise<Row | undefined> {
	if (!table.query) return undefined;
	for await (const row of table.query(makePkPointLookupFilter(pkIndices, pk))) {
		if (pkEquals(pkIndices.map(i => row[i]), pk)) return row;
	}
	return undefined;
}

/**
 * Keys per {@link VirtualTable.getRowsByPrimaryKeys} call, which leaves the bound to its
 * caller. The value is the store's own `ROW_RESOLUTION_BATCH`; this package does not
 * depend on the store, so it is restated here.
 */
const PK_LOOKUP_BATCH = 256;

/**
 * Whether `table` holds a row under each of `pks`: `result[i]` answers `pks[i]`.
 *
 * Asks in groups of {@link PK_LOOKUP_BATCH} when the module offers
 * `getRowsByPrimaryKeys`, else one {@link probeRowByPk} per key. Only the yes/no answers
 * are kept, so at most one group of decoded rows is held at a time.
 */
export async function probeExistingPks(
	table: VirtualTable,
	pkIndices: readonly number[],
	pks: readonly (readonly SqlValue[])[],
	pkEquals: PkEquals,
): Promise<boolean[]> {
	const exists: boolean[] = [];
	if (!table.getRowsByPrimaryKeys) {
		for (const pk of pks) {
			exists.push((await probeRowByPk(table, pkIndices, pk, pkEquals)) !== undefined);
		}
		return exists;
	}
	for (let start = 0; start < pks.length; start += PK_LOOKUP_BATCH) {
		const batch = pks.slice(start, start + PK_LOOKUP_BATCH);
		const rows = await table.getRowsByPrimaryKeys(batch);
		assertRowsAnswerPks(table, pkIndices, batch, rows, pkEquals);
		for (const row of rows) exists.push(row !== undefined);
	}
	return exists;
}

/**
 * Throws unless `rows` is an exact positional answer to `pks`, which
 * `getRowsByPrimaryKeys` promises and `query()` does not.
 *
 * A row under another key is an error here, never "no such row": the caller would then
 * insert over whatever row the module does hold at that key.
 */
function assertRowsAnswerPks(
	table: VirtualTable,
	pkIndices: readonly number[],
	pks: readonly (readonly SqlValue[])[],
	rows: readonly (Row | undefined)[],
	pkEquals: PkEquals,
): void {
	if (rows.length !== pks.length) {
		throw new QuereusError(
			`getRowsByPrimaryKeys on '${table.tableName}' answered ${pks.length} keys with ${rows.length} results`,
			StatusCode.INTERNAL,
		);
	}
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (row === undefined) continue;
		const rowPk = pkIndices.map(col => row[col]);
		if (!pkEquals(rowPk, pks[i])) {
			throw new QuereusError(
				`getRowsByPrimaryKeys on '${table.tableName}' answered pk=[${pks[i].join(', ')}] with the row at pk=[${rowPk.join(', ')}]`,
				StatusCode.INTERNAL,
			);
		}
	}
}
