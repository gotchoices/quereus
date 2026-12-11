import type * as AST from '../parser/ast.js';

/**
 * Module mapping advertisement protocol — the typed surface a virtual-table
 * module exposes to tell the lens default mapper how a set of *its* basis
 * relations jointly back one logical table (columnar split / EAV / column-family
 * / nd-tree). See `docs/lens-default-mapper.md`.
 *
 * The advertisement is load-bearing in both directions of the lens:
 * - **`get`** — the join fan-out shape + which basis relation backs each logical
 *   column (drives the n-way read body).
 * - **`put`** — the same fan-out + the shared key, so an insert reaches every
 *   member and a surrogate is evaluated once and threaded.
 *
 * This module defines the descriptor only. Resolution / validation / slot
 * storage lives in `schema/lens-compiler.ts`; the n-way join synthesis + put
 * fan-out that *consume* a resolved advertisement land in the follow-up ticket
 * `lens-multi-source-decomposition`.
 *
 * The two facets ({@link StorageShape}, {@link AccessShape}) are **separate and
 * need not be symmetric** (accommodation #1): *storage shape* drives `put`,
 * *access shape* drives `get` planning. An nd-tree's storage shape is a
 * surrogate-keyed insert path identical to the column stores beside it, while
 * its access shape is spatial predicates over a coordinate tuple.
 */

/** How a set of a module's basis relations decomposes one logical table. */
export interface MappingAdvertisement {
	/**
	 * Stable symbolic id, unique within the basis schema. This is the existence
	 * anchor's `relationId` — the target an injected IND (`IndTarget.kind:'relation'`,
	 * reserved by `optimizer-inclusion-dependency-foundation`) points at. Minted by
	 * the module (dedicated) or by the tag builder (generic) from the anchor
	 * relation. The contract `id === storage.anchorRelationId` is validated by the
	 * resolver, so the INDs `lens-multi-source-decomposition` injects and the join
	 * it builds agree on which relation is the existence anchor.
	 */
	readonly id: string;
	/**
	 * Logical table this decomposition backs, matched case-insensitively by the
	 * resolver against the logical declaration.
	 */
	readonly logicalTable: string;
	/**
	 * `primary-storage` drives write fan-out (at most one per logical table —
	 * accommodation #5); `auxiliary-access` is a read-path-only structure (nd-tree,
	 * covering MV, vector index).
	 */
	readonly role: 'primary-storage' | 'auxiliary-access';
	/** Drives put (and the get join). Required on `primary-storage`. */
	readonly storage?: StorageShape;
	/**
	 * Drives read-path selection. Defined + stored here; consumed by the read-path
	 * planner consumer (`lens-access-shape-path-selection`,
	 * `planner/rules/access/rule-lens-auxiliary-access.ts`), which routes a matching
	 * outer-query predicate through the auxiliary structure.
	 */
	readonly access?: AccessShape;
}

/** The write/storage facet: drives `put` fan-out and the `get` join skeleton. */
export interface StorageShape {
	/**
	 * The existence anchor (accommodation #4): preserved side for outer joins of
	 * value-only members, the delete source for "the logical row ceases to exist",
	 * and the relation a covering MV joins back through. Named explicitly — never
	 * reverse-engineered from outer-join structure. Must be one of {@link members}.
	 */
	readonly anchorRelationId: string;
	/** Every basis relation in the decomposition, including the anchor. */
	readonly members: readonly DecompositionMember[];
	readonly sharedKey: SharedKey;
	/**
	 * The basis table that presents the SAME rows whole — one row per logical row,
	 * one column per logical column — beside the per-column / per-family members.
	 * A columnar store that keeps `store.t` beside `t__col_id`, `t__col_v`, ... names
	 * `store.t` here. An empty `schema` means the basis schema, as for a member's
	 * {@link DecompositionMember.relation}.
	 *
	 * Setting it states three things (docs/lens-default-mapper.md § The whole-row relation):
	 *
	 * 1. The relation is an ordinary table that accepts `insert`, `update` and
	 *    `delete`. The engine checks the catalog side of this at deploy and relies
	 *    on it: every write through the default lens is DML on this table.
	 * 2. Every logical column the advertisement maps is a column of the relation, by
	 *    name (case-insensitive). The relation may have more columns. Validated; the
	 *    engine relies on it to compile the body.
	 * 3. The relation presents the decomposition's rows: once a transaction has
	 *    committed, the relation and the member join return the same rows, and a
	 *    write to the relation is reflected in the members. Keeping this is the
	 *    module's own business — the default lens never reads the members of such a
	 *    table, so it does not depend on the two sides agreeing *inside* an open
	 *    transaction. It matters to whatever else reads the members: a hand-written
	 *    override naming them, an auxiliary structure over the same rows, a direct
	 *    query.
	 *
	 * **Consequence for the default lens.** A logical table whose advertisement names
	 * one and which has no `view T as ...` override is compiled as the name-matched
	 * projection over this relation — `select <logical columns> from <relation>` — for
	 * reads AND for writes, and its slot carries no advertisement. The members are not
	 * used by its default lens, so per-column reads are given up for that table and
	 * the table is proved exactly as a name-matched lens over a table is (a logical
	 * NOT NULL over a nullable column of the relation is an error, not an advisory).
	 * In exchange, the write is ordinary DML: the relation's own CHECK / NOT NULL
	 * rules, defaults, materialized-view maintenance, change capture, foreign-key
	 * checks and actions, conflict clauses and RETURNING all apply.
	 *
	 * Read only from the logical table's single `primary-storage` advertisement — the
	 * one that drives the write path. An `auxiliary-access` advertisement describes a
	 * read-path structure the planner chooses among, so a `rowRelation` on one is
	 * neither validated nor used.
	 *
	 * Only a module's own `getMappingAdvertisements` can set this; there is no
	 * `quereus.lens.decomp.*` tag form. A tag-declared decomposition's members are
	 * separately stored tables of a generic module with no second table presenting
	 * their rows, so statement 3 would be false.
	 */
	readonly rowRelation?: BasisRelationRef;
}

/** A reference to a concrete basis relation (schema + table). */
export interface BasisRelationRef {
	readonly schema: string;
	readonly table: string;
}

/** One basis relation participating in a decomposition. */
export interface DecompositionMember {
	/** Member's symbolic id (the anchor's equals {@link StorageShape.anchorRelationId}). */
	readonly relationId: string;
	readonly relation: BasisRelationRef;
	/**
	 * `mandatory` ⇒ inner-joined onto the anchor (every logical row has it);
	 * `optional` ⇒ outer-joined (a logical row may lack it). "Every logical row has
	 * it" is the `anchor.key ⊆ member.key` totality the existence-anchor IND encodes
	 * (`computeExistenceAnchorInds` in `schema/lens-compiler.ts`) — the property the
	 * producer relies on to discharge the anchor-rooted inner join's no-row-loss
	 * obligation.
	 */
	readonly presence: 'mandatory' | 'optional';
	/**
	 * logical-column-name -> the basis expression on THIS relation backing it. A
	 * member may back many columns (column-family), one (columnar), or none beyond
	 * identity (pure existence anchor). EAV members use {@link attributePivot}
	 * instead.
	 */
	readonly columns: readonly LogicalColumnMapping[];
	/**
	 * EAV / triple-store member: logical columns are rows keyed by an attribute
	 * literal, not basis columns. Defined for completeness; the resolver validates
	 * its shape, the synthesis ticket builds the pivot.
	 */
	readonly attributePivot?: AttributePivot;
}

/** Binds one logical column to a basis expression on a member relation. */
export interface LogicalColumnMapping {
	readonly logicalColumn: string;
	readonly basisExpr: AST.Expression;
}

/**
 * The key that stitches the decomposition's members together (the equi-join in
 * `get`, the threaded identity in `put`).
 */
export interface SharedKey {
	/**
	 * Accommodation #3 — a **coverage fact**, derived from whether the shared-key
	 * column is also a logical column. It is not a generation policy: the engine no
	 * longer invents a key. Both kinds source the threaded value from ordinary
	 * column-default / supplied-value machinery and propagate it across the fan-out
	 * via the equivalence class (`docs/vu-mutation-context.md` § Mutation Context):
	 * - `surrogate`: a substrate-managed key distinct from any logical column. The
	 *   value comes from the **anchor's shared-key column `default`**, evaluated once
	 *   per produced row at the envelope (evaluate-once-and-thread). A basis author
	 *   composes a per-row allocator with `mutation_ordinal()`; the engine chooses no
	 *   ID policy of its own. The anchor's key column must therefore declare a
	 *   `default` (validated at deploy time).
	 * - `logical-tuple`: the shared key IS the logical PK, arriving mapped (supplied)
	 *   from the logical layer; it threads with no generation.
	 */
	readonly kind: 'surrogate' | 'logical-tuple';
	/**
	 * Per-member key columns the equi-join uses (a surrogate may be spelled
	 * differently across relations). Keyed by member `relationId`.
	 */
	readonly keyColumnsByRelation: ReadonlyMap<string, readonly string[]>;
}

/**
 * Extensible (accommodation #2) — string-typed with built-in constants, NOT a
 * closed enum, so vector-similarity / full-text / time-series forms land without
 * re-litigating the type. Built-ins enumerated; `string & {}` keeps it open.
 */
export type AccessForm = 'equality' | 'range' | 'prefix' | 'contains' | 'intersects' | 'knn' | (string & {});

/** The read/access facet: which predicate forms the decomposition serves. */
export interface AccessShape {
	/**
	 * Which predicate forms this decomposition serves efficiently over which
	 * columns (or coordinate tuple). The nd-tree case is
	 * `{ columns: ['x','y','z'], forms: ['range','contains','knn'] }`.
	 */
	readonly served: readonly { readonly columns: readonly string[]; readonly forms: readonly AccessForm[] }[];
}

/** EAV / triple-store pivot: three basis columns carrying identity, name, value. */
export interface AttributePivot {
	/** basis column = logical row identity. */
	readonly entityColumn: string;
	/** basis column = logical column name. */
	readonly attributeColumn: string;
	/** basis column = the value. */
	readonly valueColumn: string;
}
