import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import { createLogger } from '../common/logger.js';
import { expressionToString } from '../emit/ast-stringify.js';
import { normalizeCollationName } from '../util/comparison.js';
import { traverseAst } from '../parser/visitor.js';
import type { Expression } from '../parser/ast.js';
import type { SchemaChangeInfo } from '../vtab/module.js';
import type { ColumnSchema } from './column.js';
import type { ForeignKeyConstraintSchema, RowConstraintSchema, TableSchema } from './table.js';

const log = createLogger('schema:constraint-verification');

/**
 * Which constraints of one table are known to hold over the rows stored now — the input of
 * `SchemaManager.setConstraintVerification`. Each map is keyed case-insensitively; `true` is
 * verified, `false` unverified, and a constraint the change does not name keeps its state.
 * See docs/module-capabilities.md § Constraint verification state.
 */
export interface ConstraintVerificationChange {
	/** Column name → state of that column's NOT NULL. */
	notNull?: Readonly<Record<string, boolean>>;
	/** Stored CHECK constraint name → state. */
	checks?: Readonly<Record<string, boolean>>;
	/** Stored foreign-key constraint name → state. */
	foreignKeys?: Readonly<Record<string, boolean>>;
}

/**
 * The CHECKs and foreign keys to mark unverified on the live record of one table — the input of
 * `SchemaManager._markConstraintsUnverified`. The objects may be stale (from an older record of
 * the table) or unnamed; see {@link tableAfterMarkingUnverified} for how each is resolved.
 */
export interface UnverifiedConstraintTargets {
	readonly checks?: readonly RowConstraintSchema[];
	readonly foreignKeys?: readonly ForeignKeyConstraintSchema[];
}

/**
 * What one ALTER let past the stored rows unchecked — the marks
 * {@link carryConstraintVerification} adds on top of the state it carries. Names are stored
 * names, matched case-insensitively against the module's answer.
 */
export interface UnscannedByChange {
	/** CHECKs the change installed without scanning the stored rows. */
	readonly checks?: readonly string[];
	/** Foreign keys the change installed without scanning the stored rows. */
	readonly foreignKeys?: readonly string[];
	/**
	 * Columns whose stored values or comparison the change altered with nothing re-checked (a
	 * converting retype, a recollation): every CHECK whose expression names one, and every
	 * foreign key whose child columns include one, is marked.
	 */
	readonly recomparedColumns?: readonly string[];
}

/** A CHECK or a foreign key: the constraint kinds whose state is the `unverified` field. */
type VerifiableConstraint = RowConstraintSchema | ForeignKeyConstraintSchema;

/** `[position in the table's list, verified]` — one requested state, addressed by position. */
type StateEdit = readonly [index: number, verified: boolean];

/** A verification change with every constraint resolved to its position in the table's lists. */
interface PositionalChange {
	readonly notNull?: readonly StateEdit[];
	readonly checks?: readonly StateEdit[];
	readonly foreignKeys?: readonly StateEdit[];
}

const NO_FOREIGN_KEYS: readonly ForeignKeyConstraintSchema[] = Object.freeze([]);

/**
 * `table` after `change`, or `undefined` when nothing differs from the current state. Only a
 * changed column or constraint is a new object; the rest are the table's own. Mutates nothing.
 *
 * @throws QuereusError (`MISUSE`) when a named column does not exist or is not declared NOT NULL,
 *   or a named CHECK or foreign key does not exist: verifying a constraint that is not declared is
 *   a caller bug. Every name is resolved before anything is computed, so a refusal changes nothing.
 */
export function tableAfterVerificationChange(table: TableSchema, change: ConstraintVerificationChange): TableSchema | undefined {
	return applyPositionalChange(table, {
		notNull: editsByName(change.notNull, name => requireDeclaredNotNullColumn(table, name)),
		checks: editsByName(change.checks, name => requireNamedConstraint(table, 'CHECK', table.checkConstraints, name)),
		foreignKeys: editsByName(change.foreignKeys, name => requireNamedConstraint(table, 'FOREIGN KEY', table.foreignKeys ?? NO_FOREIGN_KEYS, name)),
	});
}

/**
 * `table` (the live record) with the given CHECKs and foreign keys marked unverified, or
 * `undefined` when every one that resolves is already unverified. Each target resolves against
 * `table`'s own lists: a named target by stored name (case-insensitive); an unnamed one by object
 * identity, else by body — every live constraint with the same body, since leaving a duplicate
 * verified would keep the fact the mark withdraws (a foreign key: same child columns, referenced
 * schema, table and columns; a CHECK: the same printed expression). A target that resolves to
 * nothing was dropped and is skipped. Allocates nothing on the path where nothing changes.
 */
export function tableAfterMarkingUnverified(table: TableSchema, targets: UnverifiedConstraintTargets): TableSchema | undefined {
	const checks = markEdits(table, 'CHECK', table.checkConstraints, targets.checks, sameCheckBody);
	const foreignKeys = markEdits(table, 'FOREIGN KEY', table.foreignKeys ?? NO_FOREIGN_KEYS, targets.foreignKeys, foreignKeyBodyMatcher(table));
	if (!checks && !foreignKeys) return undefined;
	return applyPositionalChange(table, { checks, foreignKeys });
}

/** `table` with the NOT NULL of the columns at `positions` marked unverified; `table` itself when all are already. */
export function tableWithUnverifiedNotNull(table: TableSchema, positions: readonly number[]): TableSchema {
	return applyPositionalChange(table, { notNull: positions.map((index): StateEdit => [index, false]) }) ?? table;
}

/**
 * Whether marking `fk` unverified on `table` (the live record) would change anything: it resolves
 * (as {@link tableAfterMarkingUnverified} resolves it) to a constraint that is verified now. The
 * cheap pre-check for callers that mark per row; allocates nothing for an object of `table`'s own
 * list.
 */
export function foreignKeyMarkPending(table: TableSchema, fk: ForeignKeyConstraintSchema): boolean {
	const live = table.foreignKeys ?? NO_FOREIGN_KEYS;
	// The live object itself (what `getReferencingForeignKeys` hands out) resolves to itself
	// either way; answering here keeps the per-row callers free of the matcher's closures.
	if (live.includes(fk)) return fk.unverified !== true;
	let pending = false;
	visitLiveMatches(live, fk, foreignKeyBodyMatcher(table), index => {
		if (live[index].unverified !== true) pending = true;
	});
	return pending;
}

/**
 * The record to register after `change`: `result` (the module's `alterTable` answer) with the
 * verification state of `live` (the record registered before the change) carried onto it, plus
 * the marks `unscanned` names. A NOT NULL column, CHECK or foreign key of `result` is unverified
 * when `result` says so (a module may always add doubt), when its counterpart in `live` — the
 * same name, through the change's own rename for `renameColumn` / `renameConstraint` — is
 * declared and unverified, or when `unscanned` covers it. An item with no declared counterpart
 * takes `result`'s state: that is what a change re-establishes (the constraint `addConstraint`
 * added and scanned, the column `addColumn` added, the NOT NULL `alterColumn { setNotNull }`
 * newly set). An item the change dropped is not in `result`, so it vanishes.
 *
 * So a module's answer cannot clear doubt the engine holds for an item the change did not
 * re-establish; a module that validated one calls `SchemaManager.setConstraintVerification`
 * (inside its `alterTable` is fine: `live` is read after it returns). Returns `result` itself
 * when nothing differs. See docs/module-capabilities.md § Constraint verification state.
 *
 * NOTE: the bundled modules DO adopt the registered record into their own copy on
 * `table_modified` (store and memory alike), but this carry stays: adoption is not required of
 * a module, third-party ones included, and some registrations announce nothing at all — so the
 * seam still has to carry verification state onto an answer built from a copy that is behind.
 */
export function carryConstraintVerification(
	live: TableSchema,
	result: TableSchema,
	change?: SchemaChangeInfo,
	unscanned?: UnscannedByChange,
): TableSchema {
	const recompared = recomparedColumnsOf(result, unscanned?.recomparedColumns);
	const readsRecompared = (check: RowConstraintSchema): boolean =>
		recompared !== undefined && recompared.names.some(name => expressionNamesColumn(check.expr, name));
	const includesRecompared = (fk: ForeignKeyConstraintSchema): boolean =>
		recompared !== undefined && fk.columns.some(index => recompared.indices.has(index));
	const constraintRename = change?.type === 'renameConstraint' ? change : undefined;
	return applyPositionalChange(result, {
		notNull: carriedNotNullEdits(live, result, change?.type === 'renameColumn' ? change : undefined),
		checks: carriedEdits(live.checkConstraints, result.checkConstraints, constraintRename, sameCheckBody,
			lowerNameSet(unscanned?.checks), readsRecompared),
		foreignKeys: carriedEdits(live.foreignKeys ?? NO_FOREIGN_KEYS, result.foreignKeys ?? NO_FOREIGN_KEYS, constraintRename,
			foreignKeyBodyMatcher(live), lowerNameSet(unscanned?.foreignKeys), includesRecompared),
	}) ?? result;
}

/**
 * Whether a column's stored values or the way they compare differ between `before` and `after`
 * (a retype to another logical type, a recollation). An alias retype (`varchar(50)` over TEXT)
 * resolves to the same logical type and changes neither.
 *
 * NOTE: logical types compare by object identity (the type registry's design). A module that
 * resolves its answer's type through a second copy of the engine package — the `--store` logic
 * tests load the store against the built engine — answers an alias retype with an equal but
 * distinct object, which marks; over-marking only costs the optimizer a fact. If a supported
 * deployment ever loads two engine copies, compare by registered name instead.
 */
export function columnRecompared(before: ColumnSchema, after: ColumnSchema): boolean {
	return before.logicalType !== after.logicalType || normalizeCollationName(before.collation) !== normalizeCollationName(after.collation);
}

/** What a rename change maps: the name in `result` → the name the item had in `live`. */
interface RenameMapping {
	readonly oldName: string;
	readonly newName: string;
}

function liveNameOf(name: string, rename: RenameMapping | undefined): string {
	return rename && rename.newName.toLowerCase() === name.toLowerCase() ? rename.oldName : name;
}

function carriedNotNullEdits(live: TableSchema, result: TableSchema, rename: RenameMapping | undefined): StateEdit[] | undefined {
	let edits: StateEdit[] | undefined;
	result.columns.forEach((column, index) => {
		if (!column.notNull || column.notNullUnverified === true) return;
		const liveIndex = live.columnIndexMap.get(liveNameOf(column.name, rename).toLowerCase());
		const before = liveIndex === undefined ? undefined : live.columns[liveIndex];
		if (before?.notNull && before.notNullUnverified === true) (edits ??= []).push([index, false]);
	});
	return edits;
}

function carriedEdits<T extends VerifiableConstraint>(
	live: ReadonlyArray<T>,
	result: ReadonlyArray<T>,
	rename: RenameMapping | undefined,
	sameBody: (a: T, b: T) => boolean,
	unscanned: ReadonlySet<string> | undefined,
	readsRecompared: (constraint: T) => boolean,
): StateEdit[] | undefined {
	let edits: StateEdit[] | undefined;
	result.forEach((constraint, index) => {
		if (constraint.unverified === true) return;
		const unscannedHere = constraint.name !== undefined && unscanned?.has(constraint.name.toLowerCase()) === true;
		if (unscannedHere || readsRecompared(constraint) || heldUnverified(live, constraint, rename, sameBody)) {
			(edits ??= []).push([index, false]);
		}
	});
	return edits;
}

/** Whether `constraint` (from the module's answer) is unverified on the live record. */
function heldUnverified<T extends VerifiableConstraint>(
	live: ReadonlyArray<T>,
	constraint: T,
	rename: RenameMapping | undefined,
	sameBody: (a: T, b: T) => boolean,
): boolean {
	if (constraint.name !== undefined) {
		const index = indexOfNamed(live, liveNameOf(constraint.name, rename));
		return index >= 0 && live[index].unverified === true;
	}
	// NOTE: every stored CHECK and foreign key is named (the auto-name mints), so this body match
	// is a fallback only. It compares a foreign key's child columns by position, which a column
	// added or dropped by the same change shifts; if unnamed stored constraints ever appear,
	// compare child columns by name.
	let unverified = false;
	visitLiveMatches(live, constraint, sameBody, index => {
		if (live[index].unverified === true) unverified = true;
	});
	return unverified;
}

function lowerNameSet(names: readonly string[] | undefined): ReadonlySet<string> | undefined {
	return names && names.length > 0 ? new Set(names.map(name => name.toLowerCase())) : undefined;
}

/** The columns of `table` that `names` resolves to, by position and by stored name. */
function recomparedColumnsOf(table: TableSchema, names: readonly string[] | undefined): { readonly indices: ReadonlySet<number>; readonly names: readonly string[] } | undefined {
	if (!names || names.length === 0) return undefined;
	const indices = new Set<number>();
	for (const name of names) {
		const index = table.columnIndexMap.get(name.toLowerCase());
		if (index !== undefined) indices.add(index);
	}
	return { indices, names: [...indices].map(index => table.columns[index].name) };
}

/**
 * Whether `expr` names `columnName` anywhere, by bare name alone. Errs toward yes — a like-named
 * column of a subquery's own source, or a context variable of that name, counts — which only
 * marks an extra CHECK unverified; a miss would leave one trusted that no longer holds.
 */
function expressionNamesColumn(expr: Expression, columnName: string): boolean {
	const lower = columnName.toLowerCase();
	let found = false;
	traverseAst(expr, {
		enterNode: () => !found,
		visitColumn: column => { if (column.name.toLowerCase() === lower) found = true; },
		visitIdentifier: identifier => { if (identifier.name.toLowerCase() === lower) found = true; },
	});
	return found;
}

function applyPositionalChange(table: TableSchema, change: PositionalChange): TableSchema | undefined {
	const columns = editedList(table.columns, change.notNull, isNotNullVerified, withNotNullVerification);
	const checkConstraints = editedList(table.checkConstraints, change.checks, isVerified, withVerification);
	const foreignKeys = editedList(table.foreignKeys ?? NO_FOREIGN_KEYS, change.foreignKeys, isVerified, withVerification);
	if (!columns && !checkConstraints && !foreignKeys) return undefined;
	return {
		...table,
		...(columns ? { columns } : {}),
		...(checkConstraints ? { checkConstraints } : {}),
		...(foreignKeys ? { foreignKeys } : {}),
	};
}

/** `current` with each edit applied, or `undefined` when every edit asks for the state the item already has. */
function editedList<T>(
	current: ReadonlyArray<T>,
	edits: readonly StateEdit[] | undefined,
	isItemVerified: (item: T) => boolean,
	withState: (item: T, verified: boolean) => T,
): ReadonlyArray<T> | undefined {
	let next: T[] | undefined;
	for (const [index, verified] of edits ?? []) {
		const item = (next ?? current)[index];
		if (isItemVerified(item) === verified) continue;
		next ??= [...current];
		next[index] = withState(item, verified);
	}
	return next ? Object.freeze(next) : undefined;
}

function editsByName(byName: Readonly<Record<string, boolean>> | undefined, indexOf: (name: string) => number): StateEdit[] | undefined {
	return byName && Object.entries(byName).map(([name, verified]): StateEdit => [indexOf(name), verified]);
}

function markEdits<T extends VerifiableConstraint>(
	table: TableSchema,
	kind: string,
	live: ReadonlyArray<T>,
	targets: readonly T[] | undefined,
	sameBody: (a: T, b: T) => boolean,
): StateEdit[] | undefined {
	let edits: StateEdit[] | undefined;
	for (const target of targets ?? []) {
		const resolved = visitLiveMatches(live, target, sameBody, index => {
			if (live[index].unverified !== true) (edits ??= []).push([index, false]);
		});
		if (!resolved) {
			log('Not marking %s %s unverified: no longer on %s.%s', kind, target.name ?? '(unnamed)', table.schemaName, table.name);
		}
	}
	return edits;
}

/** Calls `visit` with the position of each live constraint `target` resolves to; returns whether any did. */
function visitLiveMatches<T extends VerifiableConstraint>(
	live: ReadonlyArray<T>,
	target: T,
	sameBody: (a: T, b: T) => boolean,
	visit: (index: number) => void,
): boolean {
	// NOTE: a named target resolves by name only, so one renamed after the caller captured it is
	// skipped. Safe while a rename is DDL that drops every plan and cannot interleave a running
	// statement; if a caller ever holds a constraint across a rename, fall back to body matching.
	if (target.name !== undefined) {
		const index = indexOfNamed(live, target.name);
		if (index >= 0) visit(index);
		return index >= 0;
	}
	const identity = live.indexOf(target);
	if (identity >= 0) {
		visit(identity);
		return true;
	}
	let found = false;
	live.forEach((candidate, index) => {
		if (!sameBody(candidate, target)) return;
		visit(index);
		found = true;
	});
	return found;
}

function indexOfNamed(live: ReadonlyArray<VerifiableConstraint>, name: string): number {
	const lower = name.toLowerCase();
	return live.findIndex(c => c.name?.toLowerCase() === lower);
}

function sameCheckBody(a: RowConstraintSchema, b: RowConstraintSchema): boolean {
	return expressionToString(a.expr) === expressionToString(b.expr);
}

/** Foreign-key body equality on `table`: an absent referenced schema means the child's own. */
function foreignKeyBodyMatcher(table: TableSchema): (a: ForeignKeyConstraintSchema, b: ForeignKeyConstraintSchema) => boolean {
	const referencedSchema = (fk: ForeignKeyConstraintSchema): string => (fk.referencedSchema ?? table.schemaName).toLowerCase();
	const referencedColumns = (fk: ForeignKeyConstraintSchema): string => (fk.referencedColumnNames ?? []).map(n => n.toLowerCase()).join('\0');
	return (a, b) => a.columns.length === b.columns.length
		&& a.columns.every((column, i) => column === b.columns[i])
		&& a.referencedTable.toLowerCase() === b.referencedTable.toLowerCase()
		&& referencedSchema(a) === referencedSchema(b)
		&& referencedColumns(a) === referencedColumns(b);
}

function requireDeclaredNotNullColumn(table: TableSchema, name: string): number {
	const index = table.columnIndexMap.get(name.toLowerCase());
	if (index === undefined) {
		throw new QuereusError(`Cannot set NOT NULL verification: column '${name}' not found in table '${table.schemaName}.${table.name}'`, StatusCode.MISUSE);
	}
	if (!table.columns[index].notNull) {
		throw new QuereusError(`Cannot set NOT NULL verification: column '${table.columns[index].name}' of table '${table.schemaName}.${table.name}' is not declared NOT NULL`, StatusCode.MISUSE);
	}
	return index;
}

function requireNamedConstraint(table: TableSchema, kind: string, live: ReadonlyArray<VerifiableConstraint>, name: string): number {
	const index = indexOfNamed(live, name);
	if (index < 0) {
		throw new QuereusError(`Cannot set ${kind} verification: no ${kind} constraint named '${name}' on table '${table.schemaName}.${table.name}'`, StatusCode.MISUSE);
	}
	return index;
}

function isNotNullVerified(column: ColumnSchema): boolean {
	return column.notNullUnverified !== true;
}

function isVerified(constraint: VerifiableConstraint): boolean {
	return constraint.unverified !== true;
}

/** A copy of `column` in the given state; a verified column carries no field at all (absent ⇒ verified). */
function withNotNullVerification(column: ColumnSchema, verified: boolean): ColumnSchema {
	if (!verified) return { ...column, notNullUnverified: true };
	const { notNullUnverified: _dropped, ...rest } = column;
	return rest;
}

/** A copy of `constraint` in the given state; a verified constraint carries no field at all. */
function withVerification<T extends VerifiableConstraint>(constraint: T, verified: boolean): T {
	if (!verified) return { ...constraint, unverified: true };
	const { unverified: _dropped, ...rest } = constraint;
	return rest as T;
}
