import type * as AST from '../parser/ast.js';
import type { LensSlot } from './lens.js';
import type { TableSchema } from './table.js';
import type { SchemaManager } from './manager.js';
import type { BasisRelationRef } from '../vtab/mapping-advertisement.js';
import { resolveSlotBasisSource } from './lens-prover.js';

/**
 * Relation-qualified basis attribution for a lens slot: which basis relation owns each
 * logical column, and which basis relations the slot's body reads at all.
 *
 * Pure catalog reads over `LensSlot` / `TableSchema` — no planning, no emission — which
 * is why they live in `schema/` beside `lens-fk-discovery.ts` rather than in the planner.
 * Two groups of consumers need them and `schema/` must not import the planner:
 * `planner/mutation/lens-enforcement.ts` routes each synthesized constraint onto the
 * member op that owns its write-row columns, and `schema/lens-fk-discovery.ts` decides
 * basis-FK structural equivalence per owning member relation for a multi-table parent
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent).
 */

/**
 * Resolves, per logical column of a slot, the **basis relation that owns it** — the
 * member relation when the body is the synthesized member join, else the relation
 * the slot's own body reads the column from. The per-op decomposition gate
 * (`constraintsForOp` in `view-mutation-builder`) needs this to route a
 * lens-synthesized constraint onto the exact member op that owns each referenced
 * write-row column, instead of any sibling member op that merely shares the basis
 * column NAME (the bug this metadata fixes: two members both spelling their value
 * column `val`).
 *
 * Sourced from `slot.decomposition.members` (each member's `relation` + the
 * `logicalColumn`s it backs) only when the body IS the synthesized member join;
 * else from {@link resolveSlotBasisSource} (the single basis relation answers for
 * every column); else, for a user-written join body, from
 * {@link joinBodyColumnOwners}. Member attribution is deliberately NOT taken from
 * `slot.advertisement`, which a hand-authored override's slot also carries: that
 * describes how the table is stored, not what the override's body reads, so
 * attributing an override's columns to members would name relations no basis write
 * of the statement targets — and the per-op gate would then drop every rule
 * (docs/lens-constraints.md § Which member op a constraint rides).
 *
 * Returns `undefined` for a column it cannot attribute (an EAV-pivot logical column,
 * a computed join-body column, an opaque slot) — the caller then omits the relation
 * metadata for that constraint, so the gate falls back to its bare-name path.
 */
export function makeOwningRelationResolver(
	slot: LensSlot,
	schemaManager: SchemaManager | undefined,
): (logicalColumn: string) => BasisRelationRef | undefined {
	const members = slot.decomposition?.members;
	if (members && members.length > 0) {
		const byLogical = new Map<string, BasisRelationRef>();
		for (const m of members) {
			for (const cm of m.columns) byLogical.set(cm.logicalColumn.toLowerCase(), m.relation);
		}
		return (logicalColumn) => byLogical.get(logicalColumn.toLowerCase());
	}
	if (!schemaManager) return () => undefined;
	const basis = resolveSlotBasisSource(slot, schemaManager);
	if (basis) {
		const ref: BasisRelationRef = { schema: basis.schemaName, table: basis.name };
		return () => ref;
	}
	const byLogical = joinBodyColumnOwners(slot, schemaManager);
	return (logicalColumn) => byLogical.get(logicalColumn.toLowerCase());
}

/**
 * Attributes each logical column of a join body to the basis table its body output
 * reads, keyed by lowercased logical name. A body output that is a column reference
 * resolves through the body's FROM: a qualified ref (`k.mail`) by its qualifier (the
 * source's alias, else its table name), a bare ref by the one source whose table has
 * that column. A computed output, a ref no source (or more than one source) answers,
 * and a ref to a non-basis source (a CTE, a subquery, a function) are left out.
 *
 * Reads only the catalog. A compiled body names every basis table schema-qualified
 * (`lens-compiler.ts` § `qualifyBasisSources`), so an unqualified FROM name is a CTE
 * and is not resolved as a basis table — the same rule {@link resolveSlotBasisSource}
 * applies to a single-source body.
 *
 * NOTE: a self-join body's two aliases attribute to the same relation, so the
 * relation-identity gate rides a rule over one alias's column on both sides (each
 * evaluating it against its own row); if self-join lens bodies with rules appear,
 * carry the alias through the attribution and gate on it.
 */
export function joinBodyColumnOwners(slot: LensSlot, schemaManager: SchemaManager): Map<string, BasisRelationRef> {
	const owners = new Map<string, BasisRelationRef>();
	const sources = joinBodyBasisSources(slot.compiledBody.from, schemaManager);
	if (sources.length === 0) return owners;
	slot.columnProvenance.forEach((p, outputIndex) => {
		const rc = slot.compiledBody.columns[outputIndex];
		if (!rc || rc.type !== 'column' || rc.expr.type !== 'column') return;
		const ref = rc.expr as AST.ColumnExpr;
		const name = ref.name.toLowerCase();
		const candidates = ref.table
			? sources.filter(s => s.qualifier === ref.table!.toLowerCase()
				&& (ref.schema === undefined || ref.schema.toLowerCase() === s.table.schemaName.toLowerCase()))
			: sources.filter(s => s.table.columnIndexMap.has(name));
		if (candidates.length !== 1) return;
		owners.set(p.logicalColumn.toLowerCase(), { schema: candidates[0].table.schemaName, table: candidates[0].table.name });
	});
	return owners;
}

/** The schema-qualified basis tables a body's FROM reads, each with the qualifier that names it. */
export function joinBodyBasisSources(
	from: ReadonlyArray<AST.FromClause> | undefined,
	schemaManager: SchemaManager,
): Array<{ qualifier: string; table: TableSchema }> {
	const out: Array<{ qualifier: string; table: TableSchema }> = [];
	const walk = (node: AST.FromClause): void => {
		if (node.type === 'join') {
			walk(node.left);
			walk(node.right);
			return;
		}
		if (node.type !== 'table' || node.table.schema === undefined) return;
		const table = schemaManager.getSchema(node.table.schema)?.getTable(node.table.name);
		if (table) out.push({ qualifier: (node.alias ?? node.table.name).toLowerCase(), table });
	};
	for (const f of from ?? []) walk(f);
	return out;
}

/** `(schema, table)` lowercased — the identity two {@link BasisRelationRef}s are compared under. */
export function basisRelationKey(schema: string, table: string): string {
	return `${schema.toLowerCase()}.${table.toLowerCase()}`;
}

/** Whether a resolved owning relation is `table` (schema + name, case-insensitive). */
export function basisRelationIs(ref: BasisRelationRef | undefined, table: TableSchema): boolean {
	if (!ref) return false;
	return basisRelationKey(ref.schema, ref.table) === basisRelationKey(table.schemaName, table.name);
}

/**
 * Every basis relation the slot's body reads — the set form of
 * {@link makeOwningRelationResolver}'s attribution, deduped by `(schema, table)`.
 *
 * One entry for a single-source body (the spine `resolveSlotBasisSource` answers); the
 * decomposition members' relations when the body is the synthesized member join; else
 * the join body's FROM tables. Empty for a slot whose body reads no resolvable basis
 * relation at all (an opaque body, or one over nothing but CTEs).
 *
 * The basis-keyed lens FK paths key on this rather than on the single spine, so a
 * multi-table parent's member relations each reach the reverse-map scan
 * (docs/lens-constraints.md § Parent-side actions on a multi-table parent).
 */
export function resolveSlotBasisRelations(slot: LensSlot, schemaManager: SchemaManager): BasisRelationRef[] {
	const single = resolveSlotBasisSource(slot, schemaManager);
	if (single) return [{ schema: single.schemaName, table: single.name }];
	const out: BasisRelationRef[] = [];
	const seen = new Set<string>();
	const add = (ref: BasisRelationRef): void => {
		const key = basisRelationKey(ref.schema, ref.table);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(ref);
	};
	const members = slot.decomposition?.members;
	if (members && members.length > 0) {
		for (const m of members) add(m.relation);
		return out;
	}
	for (const s of joinBodyBasisSources(slot.compiledBody.from, schemaManager)) {
		add({ schema: s.table.schemaName, table: s.table.name });
	}
	return out;
}
