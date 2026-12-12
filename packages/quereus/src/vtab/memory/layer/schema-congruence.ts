import type { TableSchema, IndexSchema, UniqueConstraintSchema, IndexColumnSchema, PrimaryKeyColumnDefinition } from '../../../schema/table.js';
import { normalizeCollationName } from '../../../util/comparison.js';
import { expressionToString } from '../../../emit/ast-stringify.js';
import type { Expression } from '../../../parser/ast.js';

/**
 * Whether two `TableSchema` objects are interchangeable from the point of view of a
 * {@link import('./base.js').BaseLayer} / {@link import('./transaction.js').TransactionLayer}
 * pair — i.e. whether swapping one for the other could change a key, a comparator, a
 * structure or an enforcement decision the layers have already built.
 *
 * This is the admission test for {@link import('./manager.js').MemoryTableManager.adoptRegisteredSchema},
 * which swaps the manager's and the layers' schema POINTER and rebuilds nothing. The
 * fields below are exactly the ones those layers read; anything else on a `TableSchema`
 * — tags, foreign keys, CHECK constraints, defaults, generated columns, NOT NULL and its
 * verification bit, statistics, derivations, `coveringStructureName`, the `vtab*` fields —
 * is deliberately NOT compared, because a catalog-only write is free to change it and
 * adoption exists to let those changes through.
 *
 * Widening this list is therefore a behaviour change, not a tightening: a field the
 * layers do not read, added here, makes adoption decline records it should accept and
 * reinstates the stale-copy defect for that table (see
 * `bug-alter-table-reverts-tags-written-after-create`).
 *
 * @returns a short human-readable description of the FIRST difference found, or
 *   `undefined` when the two are congruent.
 */
export function firstLayerVisibleDifference(mine: TableSchema, record: TableSchema): string | undefined {
	return tableIdentityDifference(mine, record)
		?? columnsDifference(mine, record)
		?? primaryKeyDifference(mine, record)
		?? indexesDifference(mine, record)
		?? uniqueConstraintsDifference(mine, record);
}

/** Case-insensitive identifier comparison key; `undefined` passes through. */
function ident(name: string | undefined): string | undefined {
	return name?.toLowerCase();
}

/** Normalized collation name; absent means "the column's own", which is compared alongside. */
function collation(name: string | undefined): string | undefined {
	return name === undefined ? undefined : normalizeCollationName(name);
}

/** `desc` is optional with a false default; compare the resolved direction, not the field. */
function descending(column: IndexColumnSchema | PrimaryKeyColumnDefinition): boolean {
	return column.desc === true;
}

/** A partial-index / partial-constraint predicate as text, or `undefined` when there is none. */
function predicateText(predicate: Expression | undefined): string | undefined {
	return predicate === undefined ? undefined : expressionToString(predicate);
}

function tableIdentityDifference(mine: TableSchema, record: TableSchema): string | undefined {
	if (ident(mine.schemaName) !== ident(record.schemaName)) {
		return `schema name ${mine.schemaName} vs ${record.schemaName}`;
	}
	if (ident(mine.name) !== ident(record.name)) {
		return `table name ${mine.name} vs ${record.name}`;
	}
	return undefined;
}

/**
 * Column name, logical type and declared collation: between them they determine every
 * comparator the layers build (primary key and secondary index), the ad-hoc compilation
 * of a partial-unique predicate, and the collations the scan planner reads. `logicalType`
 * is compared by object identity — the type registry hands out one object per type, so
 * identity IS type equality here.
 */
function columnsDifference(mine: TableSchema, record: TableSchema): string | undefined {
	if (mine.columns.length !== record.columns.length) {
		return `column count ${mine.columns.length} vs ${record.columns.length}`;
	}
	for (let i = 0; i < mine.columns.length; i++) {
		const a = mine.columns[i];
		const b = record.columns[i];
		if (ident(a.name) !== ident(b.name)) return `column ${i} name ${a.name} vs ${b.name}`;
		if (a.logicalType !== b.logicalType) return `column ${a.name} logical type`;
		if (collation(a.collation) !== collation(b.collation)) {
			return `column ${a.name} collation ${a.collation} vs ${b.collation}`;
		}
	}
	return undefined;
}

/**
 * The primary key definition, including the absent case: with no definition the key is
 * synthesized over every column (see `createPrimaryKeyFunctions`), which reads the
 * COLUMNS' collations rather than the definition's — so present-vs-absent is itself a
 * difference even when the column list matches.
 */
function primaryKeyDifference(mine: TableSchema, record: TableSchema): string | undefined {
	const a = mine.primaryKeyDefinition as readonly PrimaryKeyColumnDefinition[] | undefined;
	const b = record.primaryKeyDefinition as readonly PrimaryKeyColumnDefinition[] | undefined;
	if ((a === undefined) !== (b === undefined)) return 'primary key definition present on one side only';
	if (a === undefined || b === undefined) return undefined;
	if (a.length !== b.length) return `primary key arity ${a.length} vs ${b.length}`;
	for (let i = 0; i < a.length; i++) {
		if (a[i].index !== b[i].index) return `primary key column ${i} index ${a[i].index} vs ${b[i].index}`;
		if (descending(a[i]) !== descending(b[i])) return `primary key column ${i} direction`;
		if (collation(a[i].collation) !== collation(b[i].collation)) return `primary key column ${i} collation`;
	}
	return undefined;
}

/**
 * The declared secondary indexes, as a name-keyed SET: a layer holds its `MemoryIndex`
 * objects in a name-keyed map and resolves each write through `getSchema().indexes` by
 * name, so order carries nothing. Each index's key shape, uniqueness and partial
 * predicate do.
 */
function indexesDifference(mine: TableSchema, record: TableSchema): string | undefined {
	const byName = new Map<string, IndexSchema>();
	for (const index of record.indexes ?? []) byName.set(index.name.toLowerCase(), index);
	for (const index of mine.indexes ?? []) {
		const other = byName.get(index.name.toLowerCase());
		if (!other) return `index ${index.name} missing`;
		byName.delete(index.name.toLowerCase());
		const difference = indexDifference(index, other);
		if (difference) return `index ${index.name}: ${difference}`;
	}
	for (const name of byName.keys()) return `index ${name} added`;
	return undefined;
}

function indexDifference(a: IndexSchema, b: IndexSchema): string | undefined {
	if ((a.unique ?? false) !== (b.unique ?? false)) return 'uniqueness';
	if (predicateText(a.predicate) !== predicateText(b.predicate)) return 'partial predicate';
	if (a.columns.length !== b.columns.length) return `key arity ${a.columns.length} vs ${b.columns.length}`;
	for (let i = 0; i < a.columns.length; i++) {
		if (a.columns[i].index !== b.columns[i].index) return `key column ${i} index`;
		if (descending(a.columns[i]) !== descending(b.columns[i])) return `key column ${i} direction`;
		if (collation(a.columns[i].collation) !== collation(b.columns[i].collation)) return `key column ${i} collation`;
	}
	return undefined;
}

/**
 * The UNIQUE constraints, positionally: enforcement iterates this array in order and
 * resolves each covering structure by `derivedFromIndex` or by the constraint's own name
 * (`MemoryTableManager.findIndexForConstraint`), so the pairing of entry to structure is
 * part of what the layers read.
 */
function uniqueConstraintsDifference(mine: TableSchema, record: TableSchema): string | undefined {
	const a = mine.uniqueConstraints ?? [];
	const b = record.uniqueConstraints ?? [];
	if (a.length !== b.length) return `unique constraint count ${a.length} vs ${b.length}`;
	for (let i = 0; i < a.length; i++) {
		const difference = uniqueConstraintDifference(a[i], b[i]);
		if (difference) return `unique constraint ${a[i].name ?? i}: ${difference}`;
	}
	return undefined;
}

function uniqueConstraintDifference(a: UniqueConstraintSchema, b: UniqueConstraintSchema): string | undefined {
	if (ident(a.name) !== ident(b.name)) return `name ${a.name} vs ${b.name}`;
	if (ident(a.derivedFromIndex) !== ident(b.derivedFromIndex)) return 'backing index';
	if (predicateText(a.predicate) !== predicateText(b.predicate)) return 'partial predicate';
	if (a.columns.length !== b.columns.length) return `column count ${a.columns.length} vs ${b.columns.length}`;
	for (let i = 0; i < a.columns.length; i++) {
		if (a.columns[i] !== b.columns[i]) return `column ${i} index`;
	}
	return undefined;
}
