import type * as AST from '../../parser/ast.js';
import type { PlanNode } from '../nodes/plan-node.js';
import { DmlExecutorNode } from '../nodes/dml-executor-node.js';
import { findPlanWrite, type DmlPlanNode } from '../analysis/plan-writes.js';
import { findNestedWrite } from '../../schema/declaration-calls.js';
import { QuereusError, quereusError } from '../../common/errors.js';
import { StatusCode } from '../../common/types.js';

/** The objects whose body Quereus stores and evaluates again on every reference. */
export type StoredBodyKind = 'view' | 'materialized view' | 'maintained table' | 'assertion';

/** Where a column body sits — the subject its refusal names. */
export type ColumnBodySite =
	| { kind: 'default'; column: string; table: string }
	/** `constraint` is undefined for an `add constraint` whose name the runtime mints. */
	| { kind: 'check'; constraint: string | undefined; table: string }
	| { kind: 'generated'; column: string; table: string };

/**
 * Refuses a stored body whose plan contains a base-table write at any depth — a
 * `from` source, a scalar / `exists` / `in` subquery, a compound arm, or a write
 * through a view (whose `ViewMutation` node wraps base-table DML). Every evaluation
 * of the stored object would re-drive that write.
 *
 * Reads plan node types, not `physical.readonly`: a call to a function registered
 * with side effects is the supported way to give a stored body an effect, and must
 * stay accepted.
 *
 * Sited on the plan rather than the syntax tree because every builder position that
 * admits nested DML funnels into the insert / update / delete builders, which always
 * produce one of `DML_NODE_TYPES`; a nesting position added later is covered
 * without touching this check.
 */
export function rejectStoredBodyWrites(plan: PlanNode, kind: StoredBodyKind, name: string): void {
	const write = findPlanWrite(plan);
	if (!write) return;
	const subject = kind.charAt(0).toUpperCase() + kind.slice(1);
	quereusError(
		`${subject} '${name}' body contains ${describePlanWrite(write)} — ${storedBodyAdvice(kind)}, or call a function registered with side effects if the write is intended.`,
		StatusCode.ERROR,
	);
}

/**
 * Declaration-time refusal of a DEFAULT / CHECK / GENERATED body whose syntax holds an
 * `insert` / `update` / `delete` at any depth ({@link findNestedWrite}). Not lifted by
 * `nondeterministic_schema`: that option relaxes determinism, and a nested write is not
 * a non-deterministic value but an effect every evaluated row would repeat. Callers run
 * it before their determinism check so the refusal names the write. Reports the target
 * as written — a view's name for a write through a view.
 */
export function rejectDeclaredColumnBodyWrites(expr: AST.AstNode, site: ColumnBodySite): void {
	const write = findNestedWrite(expr);
	if (!write) return;
	throw new QuereusError(
		columnBodyWriteMessage(site, describeWrite(write.type.toUpperCase(), write.table.name)),
		StatusCode.ERROR,
		undefined,
		write.loc?.start.line,
		write.loc?.start.column,
	);
}

/**
 * {@link rejectDeclaredColumnBodyWrites} over every body one column definition carries —
 * its DEFAULT, inline CHECKs and GENERATED ALWAYS AS — for a surface that holds the column
 * as syntax (`add column`, a logical table) rather than as a validated table schema.
 */
export function rejectColumnDefBodyWrites(columnDef: AST.ColumnDef, table: string): void {
	for (const c of columnDef.constraints ?? []) {
		if (c.type === 'default' && c.expr) {
			rejectDeclaredColumnBodyWrites(c.expr, { kind: 'default', column: columnDef.name, table });
		} else if (c.type === 'check' && c.expr) {
			rejectDeclaredColumnBodyWrites(c.expr, { kind: 'check', constraint: c.name, table });
		} else if (c.type === 'generated' && c.generated?.expr) {
			rejectDeclaredColumnBodyWrites(c.generated.expr, { kind: 'generated', column: columnDef.name, table });
		}
	}
}

/**
 * {@link rejectColumnDefBodyWrites} over every column of a `create table` statement, plus
 * its table-level CHECKs — for a declaration no schema-manager validator sees: a logical
 * table, which `apply schema` compiles into a lens instead of creating.
 */
export function rejectCreateTableBodyWrites(stmt: AST.CreateTableStmt): void {
	const table = stmt.table.name;
	for (const columnDef of stmt.columns) rejectColumnDefBodyWrites(columnDef, table);
	for (const c of stmt.constraints ?? []) {
		if (c.type === 'check' && c.expr) {
			rejectDeclaredColumnBodyWrites(c.expr, { kind: 'check', constraint: c.name, table });
		}
	}
}

/**
 * Write-time refusal of a built column body whose plan holds a base-table write. Backs
 * up {@link rejectDeclaredColumnBodyWrites} for a body that never passed it — one saved
 * before that check existed, or loaded through `importCatalog`, which skips the
 * declaration gates. Reports the base table the write lands on.
 */
export function rejectColumnBodyWrites(plan: PlanNode, site: ColumnBodySite): void {
	const write = findPlanWrite(plan);
	if (write) quereusError(columnBodyWriteMessage(site, describePlanWrite(write)), StatusCode.ERROR);
}

function describePlanWrite(node: DmlPlanNode): string {
	const verb = (node instanceof DmlExecutorNode ? node.operation : node.nodeType).toUpperCase();
	return describeWrite(verb, node.table.tableSchema.name);
}

/** `a DELETE on 'e'` / `an INSERT on 'e'` — the stable middle every refusal shares. */
function describeWrite(verb: string, target: string): string {
	const article = verb === 'DELETE' ? 'a' : 'an';
	return `${article} ${verb} on '${target}'`;
}

/** Nothing "uses" an assertion — it runs at commit — so it gets its own reason and remedy. */
function storedBodyAdvice(kind: StoredBodyKind): string {
	return kind === 'assertion'
		? 'an assertion is re-evaluated at commit, which would re-drive the write. Move the mutation into the statement that changes the data'
		: `a stored body is re-evaluated on every reference, which would re-drive the write. Move the mutation into the statement that uses this ${kind}`;
}

function columnBodyWriteMessage(site: ColumnBodySite, write: string): string {
	return `${columnBodySubject(site)} contains ${write} — ${columnBodyReason(site)}, which would re-drive the write. `
		+ 'Move the mutation into the statement that writes the row, or call a function registered with side effects if the write is intended.';
}

/** Worded as the schema manager's other declaration refusals name the same sites. */
function columnBodySubject(site: ColumnBodySite): string {
	switch (site.kind) {
		case 'default': return `DEFAULT for column '${site.column}' in table '${site.table}'`;
		case 'check': {
			const name = site.constraint === undefined ? '' : ` '${site.constraint}'`;
			return `CHECK constraint${name} on table '${site.table}'`;
		}
		case 'generated': return `GENERATED ALWAYS AS for column '${site.column}' in table '${site.table}'`;
	}
}

function columnBodyReason(site: ColumnBodySite): string {
	switch (site.kind) {
		case 'default': return 'a default is evaluated for every row it fills';
		case 'check': return 'a check is evaluated for every row written';
		case 'generated': return 'a generated column is recomputed for every row written';
	}
}
