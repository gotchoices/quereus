import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import { createLogger } from '../common/logger.js';
import { expressionToString } from '../emit/ast-stringify.js';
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

/**
 * Whether marking `fk` unverified on `table` (the live record) would change anything: it resolves
 * (as {@link tableAfterMarkingUnverified} resolves it) to a constraint that is verified now. The
 * cheap pre-check for callers that mark per row; allocates nothing.
 */
export function foreignKeyMarkPending(table: TableSchema, fk: ForeignKeyConstraintSchema): boolean {
	const live = table.foreignKeys ?? NO_FOREIGN_KEYS;
	let pending = false;
	visitLiveMatches(live, fk, foreignKeyBodyMatcher(table), index => {
		if (live[index].unverified !== true) pending = true;
	});
	return pending;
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
