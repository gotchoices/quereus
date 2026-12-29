import type { Database } from '../core/database.js';
import type * as AST from '../parser/ast.js';
import type { BasisRelationRef } from '../vtab/mapping-advertisement.js';
import { proveEffectiveKeyUnique } from '../planner/analysis/coverage-prover.js';
import { joinBodyTakesWrites } from '../planner/mutation/multi-source.js';
import type { LensSlot } from './lens.js';
import { basisRelationKey, joinBodyBasisSources, makeOwningRelationResolver } from './lens-column-owners.js';
import {
	collectColumnRefNames,
	constraintLabel,
	planBody,
	type ConstraintObligation,
	type LensDiagnostic,
	type LensProveResult,
} from './lens-prover.js';

/** The logical columns of one rule that one basis relation owns, in declaration order. */
interface OwnedColumns {
	readonly relation: BasisRelationRef;
	readonly columns: string[];
}

/**
 * What a deploy says about the rules of one logical table that no write can check.
 *
 * A write through a multi-table lens becomes one write per storage table, and a rule is
 * attached to the write whose table owns every column it reads (`constraintsForOp` in
 * `planner/building/view-mutation-builder.ts`). A rule over columns of two tables fits
 * none and is dropped. This asks the resolver behind that gate the same question
 * ({@link makeOwningRelationResolver}), so what it reports is what the gate drops:
 *
 *  - body written by hand ⇒ the error `lens.unrealizable-constraint`: the author of the
 *    rule also wrote the mapping and can change either;
 *  - body synthesized from a module's advertisement ⇒ the warning
 *    `lens.unenforced-constraint`: the author cannot change the split;
 *  - primary key nobody declared (all columns, filled in) ⇒ the warning on either body:
 *    there is no authored rule to refuse.
 *
 * Returns the prover's warnings with these added, and without the `lens.no-backing-index`
 * of each such key: it promises a commit-time scan that the gate drops.
 *
 * A rule with a column the resolver cannot attribute is left alone — the gate then matches
 * by bare column name and may still attach it.
 */
export function reportUnridableRules(
	slot: LensSlot,
	prove: LensProveResult,
	primaryKeyDeclared: boolean,
	db: Database,
): { errors: LensDiagnostic[]; warnings: LensDiagnostic[] } {
	const takesWrites = slot.decomposition !== undefined || joinBodyTakesWrites(slot.compiledBody);
	if (prove.readOnly || !takesWrites) return { errors: [], warnings: prove.warnings };

	const ownerOf = makeOwningRelationResolver(slot, db.schemaManager);
	const errors: LensDiagnostic[] = [];
	const added: LensDiagnostic[] = [];
	const unscannedKeys = new Set<string>();
	for (const obligation of prove.obligations) {
		const columns = columnsOneWriteMustCarry(slot, obligation);
		const owners = groupByOwner(columns, ownerOf);
		if (owners.length < 2) continue;

		const label = constraintLabel(obligation.constraint);
		if (obligation.kind === 'enforced-set-level') {
			unscannedKeys.add(label);
			if (joinGuaranteesKey(slot, columns, db)) continue;
		}
		if (obligation.constraint.kind === 'primaryKey' && !primaryKeyDeclared) {
			added.push(unenforcedWarning(slot, label, columns, owners,
				'The table declares no primary key, so all its columns together are its key; declare a key that one storage table holds to have it checked.'));
		} else if (slot.decomposition) {
			added.push(unenforcedWarning(slot, label, columns, owners,
				'The storage module keeps these columns apart; acknowledge that the rule is not checked, or remove it.'));
		} else {
			errors.push(unrealizableError(slot, label, owners));
		}
	}

	const proved = prove.warnings.filter(w =>
		w.code !== 'lens.no-backing-index' || w.site.constraint === undefined || !unscannedKeys.has(w.site.constraint));
	return { errors, warnings: [...proved, ...added] };
}

/**
 * The logical columns a write must carry together for the rule to be checked on it, in
 * declaration order. Empty for a rule that needs no such write: proved, answered by a
 * basis covering structure, a single-column NOT NULL, or a check on a synthesized
 * decomposition, which is evaluated on the whole logical row
 * (docs/lens-constraints.md § Row-local checks on a decomposition write).
 *
 * NOTE: a check's columns come from {@link collectColumnRefNames}, as the gate's do, so a
 * subquery column that merely shares a logical column's name counts as read. The rule is
 * dropped for the same reason, so reporting it is right; the message then names a column the
 * rule does not read from this row. Goes away when join bodies check rules on the whole row.
 */
function columnsOneWriteMustCarry(slot: LensSlot, obligation: ConstraintObligation): string[] {
	const { constraint } = obligation;
	const table = slot.logicalTable;
	const named = (indices: Iterable<number>): string[] =>
		[...new Set(indices)].sort((a, b) => a - b).map(i => table.columns[i].name);
	switch (constraint.kind) {
		case 'check': {
			if (obligation.kind !== 'enforced-row-local' || slot.decomposition) return [];
			return named(collectColumnRefNames(constraint.constraint.expr)
				.map(name => table.columnIndexMap.get(name.toLowerCase()))
				.filter((i): i is number => i !== undefined));
		}
		case 'foreignKey':
			return obligation.kind === 'enforced-fk' ? named(constraint.constraint.columns) : [];
		case 'unique':
			return isCommitTimeScan(obligation) ? named(constraint.constraint.columns) : [];
		case 'primaryKey':
			return isCommitTimeScan(obligation) ? named(constraint.columns.map(c => c.index)) : [];
		case 'notNull':
			return [];
	}
}

function isCommitTimeScan(obligation: ConstraintObligation): boolean {
	return obligation.kind === 'enforced-set-level' && obligation.mode === 'commit-time';
}

/** Groups `columns` by owning basis relation; empty when any of them has no known owner. */
function groupByOwner(
	columns: readonly string[],
	ownerOf: (logicalColumn: string) => BasisRelationRef | undefined,
): OwnedColumns[] {
	const groups = new Map<string, OwnedColumns>();
	for (const column of columns) {
		const relation = ownerOf(column);
		if (!relation) return [];
		const key = basisRelationKey(relation.schema, relation.table);
		const group = groups.get(key);
		if (group) group.columns.push(column);
		else groups.set(key, { relation, columns: [column] });
	}
	return [...groups.values()];
}

/**
 * Whether the join itself makes the key unique, so that no write can break it.
 *
 * The prover judges the body's output, which may lack the column that shows it:
 * `select o.id as oid, l.n from o join l on l.oid = o.id` drops `l.oid`, and with it the
 * proof that storage key `l (oid, n)` keeps `(oid, n)` unique. This asks again with every
 * source column in the output.
 *
 * NOTE: two sound keys are not proved here, and so are refused: one with a column of an outer
 * join's optional side (the join does not make its two sides equal), and a `unique` that rests
 * on a storage `unique` over a nullable column (the planner derives no uniqueness from it).
 * Tracked as `bug-sound-unique-over-a-join-refused-when-storage-key-is-nullable`.
 */
function joinGuaranteesKey(slot: LensSlot, columns: readonly string[], db: Database): boolean {
	const sourceColumns = joinBodyBasisSources(slot.compiledBody.from, db.schemaManager)
		.flatMap(({ qualifier, table }) => table.columns.map(c => ({ qualifier, name: c.name })))
		.map(({ qualifier, name }, i): AST.ResultColumn => ({
			type: 'column',
			expr: { type: 'column', name, table: qualifier } as AST.ColumnExpr,
			alias: `__source_${i}`,
		}));
	const body = { ...slot.compiledBody, columns: [...slot.compiledBody.columns, ...sourceColumns] };
	const root = planBody(db, body)?.root;
	if (!root) return false;
	const outputs = slot.columnProvenance.map(p => p.logicalColumn.toLowerCase());
	return proveEffectiveKeyUnique(root, columns.map(c => outputs.indexOf(c.toLowerCase()))).proved;
}

function unrealizableError(slot: LensSlot, label: string, owners: readonly OwnedColumns[]): LensDiagnostic {
	return {
		code: 'lens.unrealizable-constraint',
		severity: 'error',
		site: { table: slot.logicalTable.name, constraint: label },
		message: `${splitDescription(slot, label, owners)}; the rule cannot be enforced. Keep the columns in one storage table, declare the rule on a storage table that holds ${together(owners)}, or remove it.`,
	};
}

function unenforcedWarning(
	slot: LensSlot,
	label: string,
	columns: readonly string[],
	owners: readonly OwnedColumns[],
	remedy: string,
): LensDiagnostic {
	return {
		code: 'lens.unenforced-constraint',
		severity: 'warning',
		site: { table: slot.logicalTable.name, constraint: label },
		message: `${splitDescription(slot, label, owners)}; the rule is not enforced, and a write that breaks it is accepted. ${remedy}`,
		fingerprintInputs: {
			constraintColumns: columns,
			// A different split is a new fact: it re-surfaces an acknowledgment.
			basisRelation: owners
				.map(o => `${basisRelationKey(o.relation.schema, o.relation.table)}(${o.columns.map(c => c.toLowerCase()).sort().join(',')})`)
				.sort().join(','),
		},
	};
}

function splitDescription(slot: LensSlot, label: string, owners: readonly OwnedColumns[]): string {
	const places = owners
		.map(o => `${o.columns.map(c => `'${c}'`).join(', ')} in ${o.relation.schema}.${o.relation.table}`)
		.join(', ');
	const count = owners.length === 2 ? 'two' : String(owners.length);
	return `lens: ${label} on '${slot.logicalTable.name}' reads columns of ${count} storage tables (${places}), and no single write carries ${together(owners)}`;
}

function together(owners: readonly OwnedColumns[]): string {
	return owners.length === 2 ? 'both' : 'all of them';
}
