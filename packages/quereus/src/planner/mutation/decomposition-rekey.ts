import type * as AST from '../../parser/ast.js';
import type { PlanningContext } from '../planning-context.js';
import type { DecompositionMember } from '../../vtab/mapping-advertisement.js';
import type { TableSchema } from '../../schema/table.js';
import type { BaseOp, MutableViewLike } from './propagate.js';
import {
	assertNoMissingNotNull,
	classifyColumn,
	collectValueScopes,
	columnByName,
	memberIdentifier,
	resolveMemberTable,
	singleKeyColumn,
	substituteViewColumns,
	type DecompInsertColumn,
	type DecompShape,
} from './decomposition.js';
import { combineAnd } from './single-source.js';
import { cloneExpr, mapQueryExprUniform, transformExpr } from './scope-transform.js';
import { captureKeyDistinct, captureKeyEquality, keyColumnInfo } from './capture-correlation.js';
import { keyColumnName, MS_UPDATE_KEYS_CTE } from './multi-source.js';
import { writeRowColumns } from './write-row-columns.js';
import { raiseMutationDiagnostic } from './mutation-diagnostic.js';

/**
 * The **re-key** arm of the decomposition UPDATE fan-out: when the advertisement declares
 * `sharedKey.derivation === 'row-derived'` (`docs/lens-default-mapper.md` § The module
 * mapping advertisement), the anchor key column's `default` is a function of the logical
 * row, so an UPDATE that assigns a column that default *reads* must re-derive the key and
 * **move** the row's member rows to it rather than leaving it filed under its old key.
 *
 * Everything here is reached only from {@link import('./decomposition.js').decomposeUpdate},
 * and only for a statement that actually re-keys ({@link analyzeRekey} returns undefined
 * otherwise, and the lowering is then byte-identical to the `insert-time` one). The module
 * imports its member/key primitives back from `decomposition.ts`; the cycle is between
 * function declarations only (both modules evaluate to nothing but declarations), which ES
 * module initialization resolves.
 *
 * **The lowering.** With `pred` the existing anchor-resolvable base-term predicate, `k0_0`
 * the captured anchor key and `rk` the captured re-derived key, a re-keying UPDATE lowers
 * to three groups of base ops **in this order** — which is all the "every delete before
 * every insert" ordering the move needs, because the fan-out runs op-major: the emitter
 * drives each base op to completion over every affected row before the next starts, inside
 * one savepoint (`runtime/emit/view-mutation.ts`).
 *
 * 1. **In place**, over the rows whose re-derived key equals the stored one — today's whole
 *    emit path, narrowed by {@link rekeyPartition}`('stays')`.
 * 2. **Move deletes**, over the rows whose keys differ — the ordinary whole-row delete
 *    fan-out, anchor-last, narrowed by {@link rekeyPartition}`('moves')`.
 * 3. **Move inserts** ({@link buildRekeyMoveInsertOps}), anchor first. These are the one
 *    place that cannot read a member relation — the anchor rows are gone by the time they
 *    run — so they select the post-update logical row straight out of the capture.
 *
 * A re-derived key of NULL (the formula resolved nothing) lands in the **moving** partition
 * by construction, so the row is deleted and then refused by the anchor key's NOT NULL,
 * atomically — rather than silently staying where it was.
 */

/** What a re-keying UPDATE needs to know about the declaration it is honouring. */
export interface RekeyAnalysis {
	/** The anchor's single shared-key column, as the advertisement spells it. */
	readonly anchorKeyColumn: string;
	/** The anchor key column's declared `default` — the key's per-row formula. */
	readonly keyDefault: AST.Expression;
	/**
	 * The schema owning the ANCHOR BASE TABLE, which declared the default and is therefore
	 * what its unqualified relation names resolve against — the same fact
	 * `DecompInsertAnalysis.keyDefaultSchemaName` carries on the INSERT path.
	 */
	readonly anchorSchemaName: string;
	/** Lowercased logical columns the default reads, and that this statement assigns. */
	readonly assignedReadColumns: ReadonlySet<string>;
}

/**
 * Decide whether this UPDATE re-keys, and gather what the lowering needs.
 *
 * Returns `undefined` — the whole re-key path off, today's lowering unchanged — unless the
 * advertisement declares `row-derived` **and** the statement assigns at least one logical
 * column the anchor key default reads. The read set is the same walk the deploy-time
 * validator classified the declaration with ({@link writeRowColumns}), so the two cannot
 * disagree about which names count as reading the row.
 *
 * The deferred shapes a `row-derived` claim does not already rule out at deploy are refused
 * here, and only for a statement that would re-key: a decomposition whose UPDATEs never
 * assign a read column stays as writable as it was.
 */
export function analyzeRekey(
	ctx: PlanningContext,
	view: MutableViewLike,
	shape: DecompShape,
	stmt: AST.UpdateStmt,
): RekeyAnalysis | undefined {
	if (shape.storage.sharedKey.derivation !== 'row-derived') return undefined;

	const anchorKeyColumn = singleKeyColumn(view, shape, shape.anchor);
	const anchorSchema = resolveMemberTable(ctx, shape.anchor).tableSchema;
	const keyDefault = columnByName(view, anchorSchema, anchorKeyColumn).defaultValue;
	// Both are deploy-time guarantees of a `row-derived` claim (`validateKeyDerivation` in
	// `schema/lens-compiler.ts`): the key column declares a default, and it reads the row.
	// Defensive — a catalog that reached here without them re-keys nothing rather than
	// deriving from an absent formula.
	if (keyDefault === null) return undefined;
	const readColumns = writeRowColumns(keyDefault);
	if (readColumns.size === 0) return undefined;

	const assignedReadColumns = new Set<string>();
	for (const asg of stmt.assignments) {
		const logical = asg.column.toLowerCase();
		if (readColumns.has(logical)) assignedReadColumns.add(logical);
	}
	if (assignedReadColumns.size === 0) return undefined;

	rejectEavOnMovePath(view, shape, [...assignedReadColumns][0]);
	return { anchorKeyColumn, keyDefault, anchorSchemaName: anchorSchema.schemaName, assignedReadColumns };
}

/**
 * A move must re-insert the moved row's member rows at the new key, and for an **EAV pivot**
 * member that means one triple per non-null attribute, each spelled with the attribute
 * literal the logical column is declared under. The delete side falls out of the ordinary
 * fan-out (the pivot's arm already deletes every triple for the matched entity); the insert
 * side does not, and a row-derived surrogate over an EAV pivot has no caller. Refuse it with
 * a precise message, at plan time, and only on a statement that would re-key — the capability
 * is `feat-decomposition-rekey-moves-eav-pivot-triples`.
 */
function rejectEavOnMovePath(view: MutableViewLike, shape: DecompShape, assignedColumn: string): void {
	const pivot = shape.storage.members.find(m => m.attributePivot !== undefined);
	if (!pivot) return;
	raiseMutationDiagnostic({
		reason: 'unsupported-decomposition-update',
		column: assignedColumn,
		table: view.name,
		message: `cannot update logical table '${view.name}': assigning '${assignedColumn}' re-derives the row-derived shared key and moves the row, but member '${pivot.relationId}' is an EAV pivot; re-inserting its attribute triples at the new key is deferred`,
		suggestion: `Restrict the update to columns the shared key's default does not read, or write the pivot's attributes directly.`,
	});
}

/**
 * The capture entries a re-keying UPDATE registers, and the aliases they landed under.
 * Every alias names a `srcN` projection of the shared `__vmupd_keys` capture, materialized
 * over the planned get body before any base op runs (see
 * {@link import('./decomposition.js').buildDecompositionKeyCapture}).
 */
export interface RekeyCapture {
	/** The re-derived key for the post-update row. */
	readonly derivedKeyAlias: string;
	/** Lowercased logical column name → the alias holding its **post-update** value. */
	readonly valueAliasByColumn: ReadonlyMap<string, string>;
}

/**
 * Register the re-key capture: the re-derived key, plus the post-update value of every
 * logical column a columnar member backs (which is what the move inserts write).
 *
 * The **re-derived key** is the anchor key column's declared `default` with every reference
 * to the logical row spliced to that column's post-update value, then lowered to the body's
 * base terms. It is registered with the anchor's schema name so the capture builder resolves
 * its inner relation names schema-authored, as the INSERT envelope does for the same default.
 *
 * A **post-update value** is the statement's assigned value when the statement assigns that
 * logical column, otherwise the column's own backing expression over the body — both lowered
 * to base terms, so a value that reads another logical column reads its **pre-update** state,
 * which is what an UPDATE's right-hand side means. The capture is materialized before any
 * write, so the move inserts never read a member row the move deletes have already removed.
 */
export function registerRekeyCapture(
	view: MutableViewLike,
	shape: DecompShape,
	stmt: AST.UpdateStmt,
	analysis: RekeyAnalysis,
	register: (key: string, expr: AST.Expression, schemaName?: string) => string,
): RekeyCapture {
	const valueAliasByColumn = new Map<string, string>();
	for (const [logical] of movableLogicalColumns(view, shape)) {
		valueAliasByColumn.set(logical, register(`rekey:col:${logical}`, postUpdateValue(view, shape, stmt, logical)));
	}
	const derived = substituteViewColumns(
		spliceLogicalRowRefs(analysis.keyDefault, name => keyDefaultSpliceValue(view, shape, stmt, name.toLowerCase())),
		shape, view,
	);
	return {
		derivedKeyAlias: register('rekey:key', derived, analysis.anchorSchemaName),
		valueAliasByColumn,
	};
}

/**
 * The post-update value spliced into the **schema-authored** key default, refusing the one
 * value shape that cannot mean there what it means on the statement's own base ops.
 *
 * The re-derived key is registered as a schema-authored capture entry, so it is built with
 * the writing statement's CTE namespace cleared and its schema path narrowed to the anchor
 * base table's schema ({@link import('../building/schema-authored-context.js').schemaAuthoredContext}),
 * the same rule the INSERT envelope applies to the same `default`. A spliced value that
 * names no relation — a literal, a parameter, a base column, arithmetic over them — resolves
 * identically either way: only `cteNodes` and `schemaPath` differ, and neither decides column
 * or function resolution. A value that embeds a **subquery** does name relations, and would
 * resolve them against a different namespace than the member ops that write the same value
 * resolve them against, so the key would be derived from one value while the row is written
 * with another — silently (`with Src as (…) update x.T set userId = (select v from Src)`
 * derives the key off the real table `Src` and writes the column off the CTE). Refuse that
 * rather than emit the incoherence; the statement's own ops keep resolving it their way.
 *
 * Only an **assigned** value is statement-authored. An unassigned read column resolves to its
 * get-body backing expression, which is declaration-authored like the default itself, and
 * whose one subquery-bearing shape (an EAV-backed column) is already refused upstream by
 * {@link rejectEavOnMovePath}.
 *
 * NOTE: the gate is on *any* subquery, not on one that actually resolves differently — a
 * subquery naming only schema-qualified relations (`select rid from main.RdUser …`) means the
 * same thing in both namespaces and is refused anyway. Narrowing it needs a walk of the
 * subquery's FROM names (unqualified name, or one the statement's `with` clause defines),
 * which is more machinery than the shape has asked for; add it if a module ever hits this
 * refusal on a fully-qualified value.
 */
function keyDefaultSpliceValue(view: MutableViewLike, shape: DecompShape, stmt: AST.UpdateStmt, logical: string): AST.Expression {
	const value = postUpdateValue(view, shape, stmt, logical);
	const assigned = stmt.assignments.find(a => a.column.toLowerCase() === logical);
	if (assigned && collectValueScopes(value).hasSubquery) {
		raiseMutationDiagnostic({
			reason: 'unsupported-decomposition-update',
			column: assigned.column,
			table: view.name,
			message: `cannot update logical table '${view.name}': assigning '${assigned.column}' re-derives the row-derived shared key, and the value embeds a subquery; the key's declared default resolves relation names against the anchor base table's schema rather than this statement's, so the key would be derived from a different value than the one written`,
			suggestion: `Compute the value outside the statement (a parameter, or a literal) so the re-derived key and the written row agree.`,
		});
	}
	return value;
}

/**
 * One logical column's value **after** this statement — the assigned value when it assigns
 * the column, else the column's backing get-body expression — lowered to the body's base
 * terms (member-relationId-qualified), which is the vocabulary the capture is built in.
 *
 * Lowering is {@link substituteViewColumns}, top-level only, exactly as the captured-value
 * path lowers an assigned value: a logical column reference nested inside a value subquery
 * is left to resolve against that subquery's own FROM. Matching that path rather than
 * descending keeps one answer for "what does an assigned value mean here".
 */
function postUpdateValue(view: MutableViewLike, shape: DecompShape, stmt: AST.UpdateStmt, logical: string): AST.Expression {
	const assigned = stmt.assignments.find(a => a.column.toLowerCase() === logical);
	if (assigned) return substituteViewColumns(assigned.value, shape, view);
	const ref = shape.viewColToBaseRef.get(logical);
	if (!ref) {
		raiseMutationDiagnostic({
			reason: 'no-base-lineage',
			column: logical,
			table: view.name,
			message: `cannot update logical table '${view.name}': the row-derived shared key's value depends on column '${logical}', which the get body does not project, so the moved row's value for it cannot be captured`,
		});
	}
	return cloneExpr(ref);
}

/**
 * Splice every reference the anchor key `default` makes to the **logical row** with the
 * row's post-update value for that column, under exactly the rule
 * {@link writeRowColumns} collects such references by — and therefore the rule the deploy
 * validator judged the declaration under:
 *
 *  - a `new.<col>` reference at any depth, the spelling the INSERT envelope resolves
 *    (`buildRowDefaultScope` registers `new.<col>` and the bare form over the produced row);
 *  - a **bare** reference outside any subquery, the envelope's other spelling.
 *
 * A bare reference *inside* a subquery is deliberately left alone: it resolves against that
 * subquery's own FROM first (innermost scope wins), which is how the same default resolves
 * on the INSERT path, and the validator counts it as no part of the row for the same reason.
 * A qualifier that is neither `new` nor a logical name — a subquery's own alias, `h.uid` —
 * is likewise untouched.
 */
function spliceLogicalRowRefs(expr: AST.Expression, resolve: (name: string) => AST.Expression): AST.Expression {
	const nested = (col: AST.ColumnExpr): AST.Expression | undefined =>
		(col.table?.toLowerCase() === 'new' && !col.schema ? resolve(col.name) : undefined);
	const top = (col: AST.ColumnExpr): AST.Expression | undefined =>
		(nested(col) ?? (!col.table && !col.schema ? resolve(col.name) : undefined));
	return transformExpr(expr, top, q => mapQueryExprUniform(q, nested));
}

/**
 * Every logical column a **columnar** member backs, as `lowercased logical name → its
 * (member, basis column)` — the cells a move insert writes, and the columns whose
 * post-update values therefore have to be captured.
 *
 * A computed (non-invertible) mapping, an EAV-backed column and an unbacked name are all
 * absent: none is recoverable as a basis value. {@link assertMoveCoversMemberColumns} is
 * what keeps that from silently dropping data — a basis column no cell covers must be one
 * the move can leave to its absent state.
 */
function movableLogicalColumns(
	view: MutableViewLike,
	shape: DecompShape,
): Map<string, { member: DecompositionMember; basisColumn: string }> {
	const out = new Map<string, { member: DecompositionMember; basisColumn: string }>();
	for (const col of shape.columns) {
		const route = classifyColumn(view, shape, col.name);
		if (route.kind !== 'member' || route.member.attributePivot !== undefined) continue;
		out.set(col.name, { member: route.member, basisColumn: route.baseColumn });
	}
	return out;
}

/**
 * The half of the re-key partition that lives inside the capture: whether a capture row's
 * re-derived key equals (`stays`) or differs from (`moves`) its stored key, with NULL an
 * ordinary self-equal key value on both sides. The two are exact complements over every
 * NULL combination, so every captured row is in precisely one partition — and a NULL
 * re-derived key, which no stored key it differs from can equal, is in `moves`.
 *
 * `nullable: true` on both: the re-derived key is a computed value that is NULL whenever its
 * formula resolves nothing (the documented refusal outcome), which no column declaration can
 * rule out.
 */
function capturePartition(kind: 'stays' | 'moves', derivedKeyAlias: string): AST.Expression {
	const derived: AST.Expression = { type: 'column', name: derivedKeyAlias, table: 'k' };
	const stored: AST.Expression = { type: 'column', name: keyColumnName(0, 0), table: 'k' };
	return kind === 'stays'
		? captureKeyEquality(derived, stored, true)
		: captureKeyDistinct(derived, stored, true);
}

/**
 * The partition as a predicate an **anchor-scoped** base op can carry: an EXISTS over the
 * capture, correlated to the anchor row by its key —
 * `exists (select 1 from __vmupd_keys k where <k0_0 = anchor.anchorKey> and <partition>)`.
 *
 * Conjoined onto the existing anchor predicate, this narrows today's whole emit path to the
 * staying rows and the delete fan-out to the moving ones. It works unchanged in every place
 * the fan-out puts that predicate, because all of them scope the anchor the same way: the
 * identifying subqueries and materialize selects alias the anchor by its `relationId`, and
 * the anchor's own delete strips that qualifier (subqueries included — see
 * `stripAnchorQualifier`) so the correlation binds the delete target's own row.
 *
 * Narrowing group 1 is not cosmetic: without it a moving row's member rows would be updated
 * in place first, and an in-place write could trip a constraint against the row's own
 * destination before the move's delete had freed it.
 *
 * NOTE: both partitions are `exists` over the capture, which is built over the get body — so
 * an **invisible** logical row (an anchor row whose mandatory member is missing, dropped by
 * the body's inner join) is in neither, and a re-keying UPDATE leaves it alone where today's
 * lowering updates its anchor. The re-key path is deliberately the tighter of the two seams;
 * the divergence is the same one `docs/lens-default-mapper.md` § Current limitations records
 * for the captured-value path, from the other direction.
 */
export function rekeyPartition(
	ctx: PlanningContext,
	shape: DecompShape,
	kind: 'stays' | 'moves',
	capture: RekeyCapture,
): AST.Expression {
	const anchorKey = singleKeyColumn(undefined, shape, shape.anchor);
	const anchorInfo = keyColumnInfo(resolveMemberTable(ctx, shape.anchor).tableSchema, anchorKey);
	const correlation = captureKeyEquality(
		{ type: 'column', name: keyColumnName(0, 0), table: 'k' },
		{ type: 'column', name: anchorKey, table: shape.anchor.relationId },
		anchorInfo.nullable,
	);
	return {
		type: 'exists',
		subquery: {
			type: 'select',
			columns: [{ type: 'column', expr: { type: 'literal', value: 1 } }],
			from: [{ type: 'table', table: { type: 'identifier', name: MS_UPDATE_KEYS_CTE }, alias: 'k' }],
			where: combineAnd(correlation, capturePartition(kind, capture.derivedKeyAlias))!,
		},
	};
}

/**
 * The move's insert group: one insert per columnar member, **anchor first** (members may
 * reference it), recreating each moving row at its re-derived key —
 *
 * ```sql
 * insert into <member> (<memberKey>, <basisCol…>)
 * select k.<rk>, k.<srcN…> from __vmupd_keys k
 * where <rk distinct from k0_0> [and (k.<srcA> is not null or k.<srcB> is not null)]
 * ```
 *
 * These ops read the capture and **nothing else**: by the time they run the move's deletes
 * have removed the member rows they would otherwise have read. The capture is already
 * filtered by the statement's own predicate, so the partition term is the whole WHERE.
 *
 * The bracketed term is an **optional** member's per-row presence gate — the OR-chain over
 * its own captured values being non-null, the same rule the INSERT fan-out gates an optional
 * member on. A moved row whose optional cell is NULL gets no member row at the new key,
 * which is exactly what the read expects of an absent optional member.
 *
 * There is deliberately **no** `on conflict` clause: unlike the optional-member *materialize*
 * insert, which cedes already-present rows to a matched UPDATE, a conflict here means the
 * destination key is already taken by a row this statement is not moving — `do nothing`
 * would silently drop the moved row's member. The fan-out's forced ABORT
 * (`forcedMemberOnConflict` in `building/view-mutation-builder.ts`) reaches these ops like
 * every other member write, so the conflict raises and the fan-out savepoint undoes the
 * move's deletes.
 *
 * NOTE: that forced ABORT is gated on the decomposition fanning out over more than one basis
 * row per logical row, so a **single-member** row-derived decomposition leaves the anchor's
 * own declared action to resolve a destination collision (`primary key on conflict replace`
 * would evict the occupant). That is the same rule the single-member INSERT path states —
 * there the one module's per-row verdict *is* the logical row's — so it is deliberate rather
 * than an oversight; if a module ever wants a move to abort regardless, the gate to widen is
 * `fansOutAcrossMembers`, not this builder.
 */
export function buildRekeyMoveInsertOps(
	ctx: PlanningContext,
	view: MutableViewLike,
	shape: DecompShape,
	capture: RekeyCapture,
	stmt: AST.UpdateStmt,
): BaseOp[] {
	const movable = movableLogicalColumns(view, shape);
	const ordered = [shape.anchor, ...shape.storage.members.filter(m => m.relationId !== shape.anchor.relationId)];
	const ops: BaseOp[] = [];
	for (const member of ordered) {
		if (member.attributePivot !== undefined) continue; // refused upstream by rejectEavOnMovePath
		const cells = [...movable.entries()]
			.filter(([, v]) => v.member.relationId === member.relationId)
			.map(([logical, v]) => ({ basisColumn: v.basisColumn, alias: capture.valueAliasByColumn.get(logical)! }));
		ops.push(buildMoveInsertOp(ctx, view, shape, member, cells, capture, stmt));
	}
	return ops;
}

/** One member's move insert — see {@link buildRekeyMoveInsertOps} for the shape and why. */
function buildMoveInsertOp(
	ctx: PlanningContext,
	view: MutableViewLike,
	shape: DecompShape,
	member: DecompositionMember,
	cells: ReadonlyArray<{ basisColumn: string; alias: string }>,
	capture: RekeyCapture,
	stmt: AST.UpdateStmt,
): BaseOp {
	const ref = resolveMemberTable(ctx, member);
	const memberKey = singleKeyColumn(view, shape, member);
	// The member's key column is threaded from the RE-DERIVED key below, so a logical column
	// that also maps onto it (a surrogate a lens exposes read-only) must not name it a second
	// time: the insert would reject the duplicate, and the captured value is the row's stale
	// pre-move key. Same dedupe, same reason, as the INSERT fan-out's member insert.
	const valueCells = cells.filter(c => c.basisColumn.toLowerCase() !== memberKey.toLowerCase());

	// NOTE: a member column that is nullable with no default and that no logical column backs
	// reads NULL on the moved row — the move re-creates the row from the logical values alone,
	// so a basis-only column does not survive it. The gate below refuses the cases where that
	// would be a silent overwrite (NOT NULL, or a declared default); this one is admitted and
	// documented (docs/lens-default-mapper.md § Current limitations). If a module ever needs a
	// basis-only column to ride a move, the capture would have to project it too, which means
	// capturing in BASIS terms rather than logical ones.
	const targetColumns = [memberKey, ...valueCells.map(c => c.basisColumn)];
	assertMoveCoversMemberColumns(view, member, ref.tableSchema, targetColumns);
	assertNoMissingNotNull(view, ref.tableSchema, targetColumns.map((baseColumn): DecompInsertColumn => ({ baseColumn })));

	const captureColumn = (alias: string): AST.ColumnExpr => ({ type: 'column', name: alias, table: 'k' });
	const projections: AST.ResultColumn[] = [
		{ type: 'column', expr: captureColumn(capture.derivedKeyAlias) },
		...valueCells.map((c): AST.ResultColumn => ({ type: 'column', expr: captureColumn(c.alias) })),
	];

	// An optional member materializes only for a row that carries ≥1 of its values, matching
	// the INSERT fan-out's presence gate. A member with no value cell at all (every logical
	// column it backs is a computed mapping, or the only one maps onto its key) would have an
	// empty OR-chain, so gate on having cells too — such a member keeps only its key column,
	// which is a row that exists.
	const presence = member.presence === 'optional' && valueCells.length > 0
		? valueCells
			.map((c): AST.Expression => ({ type: 'unary', operator: 'IS NOT NULL', expr: captureColumn(c.alias) } as AST.UnaryExpr))
			.reduce((acc, e): AST.Expression => ({ type: 'binary', operator: 'OR', left: acc, right: e }))
		: undefined;

	const statement: AST.InsertStmt = {
		type: 'insert',
		table: memberIdentifier(member),
		columns: targetColumns,
		source: {
			type: 'select',
			columns: projections,
			from: [{ type: 'table', table: { type: 'identifier', name: MS_UPDATE_KEYS_CTE }, alias: 'k' }],
			where: combineAnd(capturePartition('moves', capture.derivedKeyAlias), presence),
		},
		contextValues: stmt.contextValues,
		schemaPath: stmt.schemaPath,
		loc: stmt.loc,
	};
	return { table: ref, op: 'insert', statement };
}

/**
 * Refuse a move whose insert cannot restore the whole basis row.
 *
 * A move is a delete plus an insert of the **logical** row, so it can only carry what the
 * logical row holds: the member's key, plus the basis columns backing its logical columns.
 * Any other column of the member — one the advertisement maps through a computed
 * (non-invertible) expression, one carrying an authored inverse, one the lens never mentions
 * at all — gets whatever an insert that omits it gets. That is correct for an INSERT, where
 * the row is new, and wrong for a move, where the row already had a value there: the move
 * would silently replace it with a base default.
 *
 * So an omitted column is admitted only when it is genuinely free to be absent — nullable,
 * no declared default — or generated (recomputed from what the move does write). This is the
 * same discipline `assertNoUnassignedValueColumnWiden` applies to an optional member's
 * materialize insert, for the same reason, and it fires only on a statement that re-keys.
 */
function assertMoveCoversMemberColumns(
	view: MutableViewLike,
	member: DecompositionMember,
	schema: TableSchema,
	targetColumns: readonly string[],
): void {
	const covered = new Set(targetColumns.map(c => c.toLowerCase()));
	for (const col of schema.columns) {
		if (col.generated || covered.has(col.name.toLowerCase())) continue;
		if (!col.notNull && col.defaultValue === null) continue;
		raiseMutationDiagnostic({
			reason: 'unsupported-decomposition-update',
			column: col.name,
			table: view.name,
			message: `cannot update logical table '${view.name}': this update re-derives the row-derived shared key and moves the row, but member '${member.relationId}' column '${col.name}' is not reachable from the logical row (it is NOT NULL or declares a default, so re-inserting the row at the new key would overwrite its stored value with a base default)`,
			suggestion: `Map '${col.name}' to a logical column of '${view.name}' through the advertisement, or declare it nullable with no default.`,
		});
	}
}
