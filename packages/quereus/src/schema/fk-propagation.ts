import type { ForeignKeyAction } from '../parser/ast.js';
import type { SchemaManager } from './manager.js';
import type { TableSchema } from './table.js';

/**
 * Catalog-only reachability over the foreign-key *propagation graph*: a node is a
 * `(table, op)` pair, and each inbound key of `(T, op)` whose action is `cascade`,
 * `set null` or `set default` is an edge to the child table and the operation that
 * action applies there (a delete for `on delete cascade`, an update otherwise). A
 * `restrict` key (which `no action` parses to) is not an edge: it blocks rather
 * than propagates.
 *
 * Every answer here is deliberately conservative: the walk ignores the UPDATE
 * short-circuit (a key whose referenced columns the update leaves alone does not
 * fire) and treats `set default` as propagating although the per-row pre-walk
 * stops there. Over-reporting costs only work the runtime would have done anyway;
 * under-reporting would silently drop enforcement.
 */

export type FkOp = 'delete' | 'update';

/** A table as the walk addresses it — a `TableSchema` satisfies it. */
export type FkTableRef = Pick<TableSchema, 'schemaName' | 'name'>;

/**
 * The operation `action` applies to child rows when the parent undergoes `op`, or
 * `undefined` when the action does not propagate (`restrict`).
 */
export function propagatedOperation(op: FkOp, action: ForeignKeyAction): FkOp | undefined {
	if (action === 'restrict') return undefined;
	return op === 'delete' && action === 'cascade' ? 'delete' : 'update';
}

/**
 * True when a RESTRICT inbound key is reachable from `(table, op)` — on the table
 * itself or on any table the propagating keys carry the change into. When false, no
 * RESTRICT can block a write of this kind to this table, whatever the data.
 *
 * Memoized on the schema manager per `schema.table|op`; the memo is reset with the
 * reverse FK index, on every catalog change that can add, drop or retarget a key.
 * Only each query's root answer is stored: the walk computes no complete answer for
 * the nodes it passes through, since the visited set cuts cycles short.
 */
export function restrictReachable(sm: SchemaManager, table: FkTableRef, op: FkOp): boolean {
	const memo = sm._fkRestrictReachableMemo();
	const key = nodeKey(table, op);
	let reachable = memo.get(key);
	if (reachable === undefined) {
		reachable = anyInboundKeyReachable(sm, table, op, (_child, action) => action === 'restrict');
		memo.set(key, reachable);
	}
	return reachable;
}

/**
 * True when `target` (under either operation) is reachable from `(from, op)`
 * through at least one propagating action — e.g. a table whose update can come back
 * around, through a self-referencing key or a cycle of keys, to update itself.
 */
export function propagationReaches(sm: SchemaManager, from: FkTableRef, op: FkOp, target: FkTableRef): boolean {
	const targetKey = tableKey(target);
	return anyInboundKeyReachable(sm, from, op, (child, _action, childOp) =>
		childOp !== undefined && tableKey(child) === targetKey);
}

/**
 * Walks the propagation closure of `(from, op)` and answers whether `accept` holds
 * for any inbound key of any node reached, the root included. Each `(table, op)`
 * node is expanded once, so a cycle terminates.
 */
function anyInboundKeyReachable(
	sm: SchemaManager,
	from: FkTableRef,
	op: FkOp,
	accept: (child: TableSchema, action: ForeignKeyAction, childOp: FkOp | undefined) => boolean,
): boolean {
	const visited = new Set<string>([nodeKey(from, op)]);
	const pending: Array<{ table: FkTableRef; op: FkOp }> = [{ table: from, op }];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		for (const { childTable, fk } of sm.getReferencingForeignKeys(node.table.schemaName, node.table.name)) {
			const action = node.op === 'delete' ? fk.onDelete : fk.onUpdate;
			const childOp = propagatedOperation(node.op, action);
			if (accept(childTable, action, childOp)) return true;
			if (childOp === undefined) continue;
			const childKey = nodeKey(childTable, childOp);
			if (visited.has(childKey)) continue;
			visited.add(childKey);
			pending.push({ table: childTable, op: childOp });
		}
	}
	return false;
}

/** Lowercased, matching the reverse FK index's keying. */
function tableKey(table: FkTableRef): string {
	return `${table.schemaName.toLowerCase()}.${table.name.toLowerCase()}`;
}

function nodeKey(table: FkTableRef, op: FkOp): string {
	return `${tableKey(table)}|${op}`;
}
