import type * as AST from '../parser/ast.js';
import type {
	TableSchema,
	RowConstraintSchema,
	UniqueConstraintSchema,
	ForeignKeyConstraintSchema,
	PrimaryKeyColumnDefinition,
} from './table.js';
import type { MappingAdvertisement, StorageShape } from '../vtab/mapping-advertisement.js';
import type { ConstraintObligation, LensBasisSnapshot } from './lens-prover.js';
import type { InclusionDependency } from '../planner/nodes/plan-node.js';

/**
 * Lens layer — per-logical-table mapping slots.
 *
 * A logical schema (`Schema.kind === 'logical'`) declares tables as pure design
 * (columns + logical constraints, no module / index / storage). At
 * `apply schema X` the lens compiler ({@link ./lens-compiler.ts}) aligns each
 * logical table against a basis schema and produces an inlined effective view
 * body — the query processor then sees an ordinary view (registered via
 * `Schema.addView`), so reads ride the standard view-resolution path and writes
 * ride view-updateability with zero new runtime.
 *
 * The {@link LensSlot} is the home for the logical-table spec (columns / types /
 * constraints) that a `ViewSchema` cannot carry. The override / prover tickets
 * consume the slot; this ticket only populates and stores it.
 *
 * See `docs/lens.md` for the full design.
 */

/** A resolved reference to the basis schema a lens slot aligns against. */
export interface SchemaRef {
	/** Schema name of the basis schema (lowercased, as stored in the manager). */
	schemaName: string;
}

/**
 * A logical constraint carried verbatim from the logical declaration onto the
 * compiled view body. The prover ticket routes these to enforcement; this
 * ticket only stores them. Reuses the existing constraint-schema shapes rather
 * than re-modelling (see `docs/lens-constraints.md`).
 */
export type LogicalConstraint =
	| { kind: 'primaryKey'; columns: ReadonlyArray<PrimaryKeyColumnDefinition> }
	| { kind: 'check'; constraint: RowConstraintSchema }
	| { kind: 'unique'; constraint: UniqueConstraintSchema }
	| { kind: 'foreignKey'; constraint: ForeignKeyConstraintSchema }
	/**
	 * A logical column's NOT NULL declaration, collected as an ordinary member of
	 * the obligation list so the write-enforcement pipeline sees it like any other
	 * constraint class (it was previously never collected — a lens write could
	 * persist NULL into a `not null` logical column). Only collected when no total
	 * default supplies the value ({@link buildLogicalConstraints}).
	 */
	| { kind: 'notNull'; columnIndex: number; columnName: string };

/**
 * Where one logical column's effective-body mapping came from, in logical
 * declaration order. Consumed by the `quereus_effective_lens` TVF.
 *
 * - `override` — the column is covered by the `declare lens` override body.
 * - `default`  — gap-filled by the default name-based mapper.
 */
export interface LensColumnProvenance {
	logicalColumn: string;
	source: 'override' | 'default';
	/**
	 * When a resolved primary-storage advertisement backs this logical column, the
	 * member `relationId` that backs it. For the synthesized decomposition body it is
	 * the member that body reads the column from — explicit mapping, EAV pivot or
	 * name-match — recorded by the same resolution that builds the projection
	 * (`compileDecompositionBody`). For an override over an advertisement it is the
	 * explicit mapping's member, else the sole EAV pivot member
	 * (`annotateProvenanceWithAdvertisement`). `undefined` ⇒ no advertisement backs
	 * it. Surfaced by `quereus_effective_lens`.
	 */
	advertisedBy?: string;
	/**
	 * The basis column of member {@link advertisedBy} that the synthesized
	 * decomposition body projects unchanged as this logical column. Set only for that
	 * body (never for an override) and only when the backing expression is a plain
	 * column reference — not for an EAV-backed column or a computed mapping. The prover
	 * reads it to demote `lens.nullability-mismatch` on an optional member's
	 * declared-NOT-NULL column (docs/lens-prover.md § Coverage checklist).
	 */
	memberColumn?: string;
}

/**
 * The per-logical-table mapping slot. Populated at lens-compile time
 * (the `apply schema X` step for a logical schema).
 */
export interface LensSlot {
	/**
	 * The logical spec: columns + constraints, built from the declared
	 * `CreateTableStmt`. `vtabModule` is undefined and `isLogical` is true —
	 * a logical table is a design, not a module-backed relation.
	 */
	logicalTable: TableSchema;
	/** The basis schema this slot aligns against. */
	defaultBasis: SchemaRef;
	/**
	 * The authored override body from `declare lens for X over Y { view T as ... }`,
	 * when one covers this logical table. `undefined` for a purely default-mapped
	 * table. The effective {@link compiledBody} is composed from this override
	 * (covered columns) ⊕ default-mapper gap-fill (uncovered columns).
	 */
	override?: AST.SelectStmt;
	/** The effective body — default mapper, or override ⊕ gap-fill. */
	compiledBody: AST.SelectStmt;
	/**
	 * Per-logical-column provenance, in declaration order. Surfaced by the
	 * `quereus_effective_lens` introspection TVF.
	 */
	columnProvenance: ReadonlyArray<LensColumnProvenance>;
	/**
	 * The logical spec's constraints, verbatim. The prover ({@link ./lens-prover.ts})
	 * classifies each into an {@link ConstraintObligation} stored on
	 * {@link obligations}; this list is the raw input it consumes.
	 */
	attachedConstraints: ReadonlyArray<LogicalConstraint>;
	/**
	 * Per-constraint enforcement classification, produced by `proveLens` and
	 * recorded by `recordLensVerdict` (at deploy, and again whenever the basis the
	 * proof read has changed). `undefined` before the prover runs. 1:1 with
	 * {@link attachedConstraints} in order. Plan-time consumers read it through
	 * `currentLensVerdict` (`lens-prover.ts`), which re-proves a stale slot first.
	 */
	obligations?: ReadonlyArray<ConstraintObligation>;
	/**
	 * Whether the logical table is read-only — its primary key is not
	 * reconstructible at the lens boundary, so reads work but any mutation errors
	 * at the lens (`planner/mutation/single-source.ts` `analyzeView` raises). Set
	 * with {@link obligations} and read the same way; `undefined`/`false` ⇒ writable.
	 * See `docs/lens-prover.md` § Coverage checklist (Key reconstructibility).
	 */
	readOnly?: boolean;
	/**
	 * The basis catalog records the proof behind {@link obligations} / {@link readOnly}
	 * read, by identity — what `currentLensVerdict` compares against the catalog to
	 * decide whether the verdict still matches the basis. `undefined` before the
	 * prover runs.
	 */
	provedAgainst?: LensBasisSnapshot;
	/**
	 * The primary-storage advertisement resolved for this logical table — what the
	 * storage module (or the `quereus.lens.decomp.*` basis tags) says about how the
	 * table is stored, *whatever body the lens ended up with*. Resolved + validated
	 * by the lens compiler's `resolveAdvertisement`. `undefined` ⇒ nothing advertised
	 * this table, or the body addresses the advertisement's whole-row relation (see
	 * `docs/lens-default-mapper.md` § The whole-row relation).
	 *
	 * Read at compile time (a sparse override's gap-fill and its conflict check,
	 * {@link ./lens-compiler.ts}), to classify the advertised members in the
	 * deployment snapshot (`deriveSurrogateMemberKeys`), and for introspection
	 * (`quereus_effective_lens`'s `advertised_member` / `advertisement_anchor`).
	 * Nothing that plans a write or proves the slot may read it for the **shape of
	 * the body**: an override's body is whatever the author wrote, and the
	 * advertisement does not describe it. That is {@link decomposition}.
	 */
	advertisement?: MappingAdvertisement;
	/**
	 * The storage shape of the synthesized member join, set exactly when
	 * {@link compiledBody} is the body `compileDecompositionBody` built from the
	 * primary-storage advertisement (so: an advertisement, and no override).
	 * Undefined for every other body — full and sparse overrides, the name-matched
	 * default, and a table addressed through its whole-row relation. Everything that
	 * plans a write or proves the slot reads the body's shape from here, never from
	 * {@link advertisement}.
	 */
	readonly decomposition?: StorageShape;
	/**
	 * Auxiliary access-path advertisements for this logical table (nd-tree, vector,
	 * covering structures). Stored here; consumed by the read-path planner consumer
	 * (`lens-access-shape-path-selection`): `planner/building/lens-auxiliary-access.ts`
	 * wires a `LensAuxiliaryAccessNode` marker carrying the routable subset onto the
	 * inlined-view boundary, and `planner/rules/access/rule-lens-auxiliary-access.ts`
	 * routes a matching outer-query predicate through the auxiliary structure.
	 */
	auxiliaryAccess?: ReadonlyArray<MappingAdvertisement>;
	/**
	 * Existence-anchor inclusion dependencies injected from a primary-storage
	 * advertisement (`lens-multi-source-ind-injection`): one IND per mandatory,
	 * non-anchor, non-EAV decomposition member, asserting the existence **anchor's**
	 * shared-key tuple is included in that member's key — `anchor.key ⊆ member.key`,
	 * total (`IndTarget.kind:'relation'`, `cols` = anchor key indices,
	 * `target.relationId` = the member). This is the totality direction
	 * `presence:'mandatory'` ("every logical row has it") guarantees, and the exact
	 * existence fact the anchor-rooted inner join's no-row-loss obligation needs; the
	 * converse (`member ⊆ anchor`) is intentionally not asserted (no stated property
	 * guarantees member→anchor referential integrity). Threads the mandatory-existence
	 * fact to the prover via the slot rather than seeding it at the member scan (which
	 * would not reach the prover — the body is planned before the slot is committed).
	 * Only computed for the synthesized-decomposition body — the slots that carry a
	 * {@link decomposition} — never for a hand-authored override or the single-source
	 * default body. See docs/lens-default-mapper.md § The module
	 * mapping advertisement and docs/optimizer-fd.md § Inclusion Dependency Tracking
	 * (Wave 3). Absent when the slot carries no {@link decomposition} (nothing
	 * advertised the table, or the body is not the synthesized member join), or the
	 * decomposition has only optional members / an empty (singleton) key.
	 */
	readonly injectedInds?: ReadonlyArray<InclusionDependency>;
}

/**
 * How one basis relation backs a logical table under a deployed lens: every
 * `(basisColumn → logicalColumn)` pair it supplies, including shared join-key
 * columns threaded across the decomposition's members (so a split member that
 * carries the key — but does not project it — is still backfillable). Captured in
 * the per-deploy {@link LensTableSnapshot} (see `docs/lens-deployment.md` § The deployed
 * basis representation).
 */
export interface LensRelationBacking {
	/**
	 * Stable relation id — the advertisement member `relationId` when an
	 * advertisement backs this relation, else `schema.table` (lowercased). Used to
	 * group columns into basis relations and to detect surrogate members.
	 */
	relationId: string;
	/** The concrete basis relation (original case). */
	basisRelation: { schema: string; table: string };
	/**
	 * `basisColumn` (original case) → `logicalColumn` (original case, as the prior
	 * get-body spells it — what the backfill selects from the prior-get subquery).
	 */
	columns: ReadonlyArray<{ basisColumn: string; logicalColumn: string }>;
	/**
	 * Basis columns of this member that an engine-generated skeleton insert *must*
	 * supply a value for: `notNull && defaultValue === null && !generated` (original
	 * case). A skeleton that omits any of these (because it is not reconstructible
	 * from the prior get-body) would fail an unguarded NOT NULL constraint, so the
	 * classifier nulls the SQL out rather than emit an un-runnable insert. Captured
	 * from the member's full {@link TableSchema} in `deriveRelationBacking`, so it
	 * also covers required columns the lens maps to *no* logical column (an omitted
	 * column never appears in {@link columns}). See `docs/lens-deployment.md` § Classification — re-decomposition vs needs-data.
	 */
	requiredBasisColumns: readonly string[];
}

/**
 * The per-logical-table record inside a {@link LensDeploymentSnapshot}: enough
 * to re-read the prior `get` over the prior basis and to diff the basis
 * decomposition against the next deploy.
 */
export interface LensTableSnapshot {
	/** Logical table name (original declaration case). */
	logicalTable: string;
	/**
	 * The compiled `get` body deployed for this table — `prior_lens.get(prior_basis)`.
	 * Stored as the AST (the snapshot is in-memory, alongside the declared-schema
	 * ASTs); `astToString(getBody)` recovers the SQL the backfill wraps as a
	 * subquery. Held by reference to the slot's `compiledBody`, which is never
	 * mutated after deploy.
	 */
	getBody: AST.SelectStmt;
	/** Logical columns, declaration order (original case). */
	logicalColumns: readonly string[];
	/** basis-relation key (`schema.table`, lowercased) → how it backs the table. */
	relationBacking: ReadonlyMap<string, LensRelationBacking>;
	/**
	 * When a surrogate-keyed decomposition advertisement backs this table, the
	 * basis-relation keys (`schema.table`, lowercased) of the surrogate members this
	 * table's body actually reads — every member for the synthesized member join, and
	 * for an authored override only the ones its body names as a source
	 * (`deriveSurrogateMemberKeys`). Used to defer an unsound multi-member surrogate
	 * split (threading one surrogate across members is
	 * `lens-multi-source-put-fanout`'s concern), and folded into `@quereus/sync`'s
	 * directly-mapped set so a member backing the table indirectly is not an eviction
	 * candidate. Absent for a logical-tuple key / name-match, or when the body reads
	 * no such member.
	 */
	surrogateMemberKeys?: ReadonlySet<string>;
}

/**
 * The persisted, hash-coded record of one logical schema's lens deployment over
 * its basis — the "deployed basis representation" `docs/lens-deployment.md`
 * requires. Captured by `deployLogicalSchema` on each successful `apply schema X`
 * and rotated (previous ← current) so the prior deploy survives one re-apply,
 * letting the backfill differ diff `previous → current`.
 */
export interface LensDeploymentSnapshot {
	/** Basis schema name this deploy aligned against. */
	basisSchemaName: string;
	/**
	 * `computeSchemaHash` of the basis declared schema at deploy time. The
	 * migration-safety record: a later deploy / introspection can confirm the
	 * basis still matches the one last deployed against, and a mismatch is a
	 * diagnosable "basis drifted out-of-band" condition.
	 */
	basisHash: string;
	/** Lowercased logical table name → its snapshot. */
	tables: ReadonlyMap<string, LensTableSnapshot>;
}

/**
 * Collects the logical spec's constraints into the verbatim
 * {@link LogicalConstraint} list stored on the lens slot. The primary key is
 * always included (even the empty / singleton key — see `docs/lens-default-mapper.md`); the prover decides how to realize each.
 */
export function buildLogicalConstraints(logicalTable: TableSchema): LogicalConstraint[] {
	const result: LogicalConstraint[] = [];
	result.push({ kind: 'primaryKey', columns: logicalTable.primaryKeyDefinition });
	for (const c of logicalTable.checkConstraints) {
		result.push({ kind: 'check', constraint: c });
	}
	for (const c of logicalTable.uniqueConstraints ?? []) {
		result.push({ kind: 'unique', constraint: c });
	}
	for (const c of logicalTable.foreignKeys ?? []) {
		result.push({ kind: 'foreignKey', constraint: c });
	}
	logicalTable.columns.forEach((col, i) => {
		// A NOT NULL declaration is an obligation only when no total default fills
		// the value — the same condition the prover's read-side conformance check
		// (`checkTypeAndNullability`) uses. NOTE: an explicit NULL written to a
		// defaulted NOT NULL column is therefore not lens-enforced (the default is
		// not substituted for an explicit NULL); revisit if that write shape shows up.
		if (col.notNull && col.defaultValue === null) {
			result.push({ kind: 'notNull', columnIndex: i, columnName: col.name });
		}
	});
	return result;
}
