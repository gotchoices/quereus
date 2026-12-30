import { implicitIndexNameForColumns, type SchemaCatalog, type CatalogTable, type CatalogView, type CatalogIndex, type CatalogAssertion } from './catalog.js';
import type * as AST from '../parser/ast.js';
import type { SqlValue } from '../common/types.js';
import { createTableToString, createViewToString, createMaterializedViewToString, createIndexToString, createAssertionToString, columnDefToString, quoteIdentifier, expressionToString, tagsBodyToString, tableConstraintsToString, constraintBodyToCanonicalString, createIndexBodyToCanonicalString, indexedColumnBareName, viewDefinitionToCanonicalString, astToString } from '../emit/ast-stringify.js';
import { computeBodyHash, normalizeBackingModuleName, canonicalBackingModuleArgs } from './view.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import { createLogger } from '../common/logger.js';
import { validateReservedTags, type TagDiagnostic } from './reserved-tags.js';
import { raiseReservedTagDiagnostics } from './reserved-tags-policy.js';
import { checkReadsColumnBare, collectTableRefsInAst, contextVariableNames, NO_CONTEXT_VARIABLES, renameColumnInAst, renameColumnInCheckExpression, renameTableInAst, tableReferencedInAst, objectRefKey, singleSchemaObjectRefResolver } from './rename-rewriter.js';
import type { ResolveColumnInSource, ResolveObjectRef, TableRenameOpts } from './rename-rewriter.js';
import { orderDependenciesFirst, orderDependentsFirst } from './dependency-order.js';
import { Parser } from '../parser/parser.js';
import { cloneExpr, cloneQueryExpr } from '../planner/mutation/scope-transform.js';
import { normalizeCollationName } from '../util/comparison.js';
import { inferType } from '../types/registry.js';
import { resolveDefaultCollation, disambiguateAutoConstraintName, mintTableCheckConstraintName } from './table.js';
import { extractColumnLevelCheckConstraints, mintForeignKeyConstraintName, mintUniqueConstraintName } from './constraint-builder.js';
import type { ColumnSchema } from './column.js';
import type { ColumnNormalizer } from './create-normalization.js';

const log = createLogger('schema:differ');
const warnLog = log.extend('warn');

/** Reserved tag namespace prefix used for differ-recognized hints. */
const QUEREUS_TAG_PREFIX = 'quereus.';

export type RenamePolicy = 'allow' | 'require-hint' | 'deny';

export type RenameKind = 'table' | 'view' | 'index' | 'constraint';

export interface RenameOp {
	kind: RenameKind;
	oldName: string;
	newName: string;
}

export interface ColumnRenameOp {
	oldName: string;
	newName: string;
}

/**
 * A create-bucket entry: the DDL text (what `diff schema` shows and what an error
 * names) paired with the AST it was rendered from, so `apply schema` can execute
 * the statement without re-lexing the text it just produced.
 */
export interface MigrationCreate {
	readonly sql: string;
	readonly ast: AST.Statement;
	/**
	 * A view or maintained create only: the lowercased names its body names, plus the views reached
	 * from them through declared view bodies. `generateMigrationPlan` orders creates by this, and it
	 * has no catalog when it runs for `diff schema`, so the walk has to happen while the diff is
	 * computed. Absent on a hand-built diff, where the planner falls back to the names in the body.
	 */
	readonly viewReach?: readonly string[];
}

/**
 * One statement of a migration. `sql` is always present — it is the preview text
 * and the text an error names. `ast` is present when the step was built from a
 * statement AST rather than a template string; the apply path executes it directly
 * and falls back to parsing `sql` when it is absent.
 *
 * `undo` / `irreversible` are present only when {@link generateMigrationPlan} was
 * given the pre-apply catalog. They let an executor unwind a partially applied
 * plan: run the steps that succeeded in reverse, executing each step's `undo`.
 * Two rules make an undo correct, and every arm of the planner honours both:
 *
 * 1. **Spell the target the way the forward step spelled it.** The unwind runs in
 *    reverse, so when step K's undo runs every step after K has already been taken
 *    back and the catalog is in the state K left it in. An `ALTER TABLE t …` step
 *    after the table renames — and its undo — name the post-rename table; the drops
 *    that can precede the renames, and theirs, name the pre-rename one.
 * 2. **Forward-apply the renames in force to anything taken from the pre-apply
 *    catalog.** A restored constraint / view / assertion / derivation body, a column
 *    default or the old primary key is spelled with pre-rename names in the catalog;
 *    by rule 1 the renames that precede the step are still in force when its undo
 *    runs, so they are applied forward to the body before it is emitted (through the
 *    rewriters the live rename propagation uses, so the two cannot drift).
 */
export interface MigrationStep {
	readonly sql: string;
	readonly ast?: AST.Statement;
	/**
	 * DDL that puts the catalog back the way it was before this step ran, in the
	 * order it must be executed. An empty array means the step changed nothing to
	 * undo (an `IF EXISTS` drop whose target was already absent). Absent means undo
	 * was not requested — no pre-apply catalog was passed.
	 */
	readonly undo?: readonly string[];
	/**
	 * Set instead of `undo` when the step destroys something no DDL can put back —
	 * `DROP TABLE`, `DROP COLUMN` and `ALTER COLUMN … SET DATA TYPE` discard stored
	 * values, and restoring the catalog entry without them would be worse than a
	 * partial apply. Also set when the pre-apply catalog lacks what the restore
	 * needs. The string is the human-readable reason, used verbatim in the
	 * executor's diagnostic.
	 */
	readonly irreversible?: string;
	/**
	 * Set together with `irreversible` by exactly the three steps that discard stored
	 * data — a `DROP TABLE` of a table that exists, a `DROP COLUMN`, and an
	 * `ALTER COLUMN … SET DATA TYPE` — and never by an `irreversible` that only reports a
	 * catalog entry lacking what its restore needs. Present only when the plan was built
	 * with the pre-apply catalog. The apply-time `allow_destructive` gate reads it.
	 */
	readonly destroys?: DestroyedData;
}

/**
 * What a migration step destroys: the stored data no statement can put back. Names
 * are spelled as the step spells them — after the plan's renames, as declared.
 */
export type DestroyedData =
	| { readonly kind: 'table'; readonly table: string }
	| { readonly kind: 'column' | 'retype'; readonly table: string; readonly column: string };

/**
 * Represents the difference between a declared schema and actual database state
 */
export interface SchemaDiff {
	tablesToCreate: MigrationCreate[];
	tablesToDrop: string[];
	tablesToAlter: TableAlterDiff[];
	/**
	 * Tables whose declared module differs from the module they live in (see
	 * {@link declaredTableModule}) — a destructive migration realized as
	 * drop+recreate, there being no in-place move primitive. The DROP rides
	 * {@link tablesToDrop}; the recreate rides {@link tablesToCreate}. A plain
	 * table's rows are lost; a maintained table (`maintained: true`) is
	 * re-materialized from its body as a new incarnation. Recorded separately for
	 * the apply-time `allow_destructive` gate and for diagnostics: `diff schema`
	 * surfaces the DDL unconditionally (read-only preview), while `apply schema`
	 * refuses unless acknowledged. `fromModule` / `toModule` are normalized labels
	 * (`name` or `name(args)`). See `docs/sql-ddl.md` § Semantics and Features, "What a declaration pins".
	 */
	moduleMigrations: Array<{ name: string; fromModule: string; toModule: string; maintained: boolean }>;
	viewsToCreate: MigrationCreate[];
	viewsToDrop: string[];
	indexesToCreate: MigrationCreate[];
	indexesToDrop: string[];
	assertionsToCreate: MigrationCreate[];
	assertionsToDrop: string[];
	/**
	 * In-place metadata-tag changes on name-matched views / indexes (whole-set
	 * replacement; `tags: {}` clears). These take the new `ALTER … SET TAGS`
	 * primitive rather than a drop+recreate. A maintained table is a TABLE now, so
	 * its tag-only change rides `TableAlterDiff.tableTagsChange` (`ALTER TABLE …
	 * SET TAGS`) — there is no separate materialized-view tag bucket.
	 */
	viewTagsChanges: Array<{ name: string; tags: Record<string, SqlValue> }>;
	indexTagsChanges: Array<{ name: string; tags: Record<string, SqlValue> }>;
	/** Renames detected via `quereus.id` / `quereus.previous_name` hints. */
	renames: RenameOp[];
	/**
	 * Logical-schema lens attaches: declared logical tables not yet registered
	 * as a lens body. Only populated for a logical declared schema. Carries no
	 * migration DDL — the lens compiler attaches at apply time, not via DDL.
	 */
	lensToAttach: string[];
	/**
	 * Logical-schema lens detaches: registered lens bodies absent from the
	 * declaration. A logical removal detaches the lens and **never** drops basis
	 * storage (see `docs/lens-deployment.md`) — so this is emitted *instead of*
	 * a basis-table drop.
	 */
	lensToDetach: string[];
	/**
	 * The {@link tablesToDrop} / {@link viewsToDrop} names (spelled as there) this plan removes for
	 * good while no rule of the declared schema still reaches them, so every rule that reaches one
	 * in the catalog is dropped or rewritten later in the plan. `apply schema` lets their drops past
	 * the expression guard for rules on tables in this schema. Empty unless that holds for EVERY
	 * such drop; see {@link dropsReleasedByDeclaration}. Not rendered by `diff schema`.
	 */
	releasedDrops: string[];
	/**
	 * True when the plan removes for good a table or view the declared schema may still refer to:
	 * one it does not release (see {@link releasedDrops}), or one a declared foreign key names. The plan
	 * then runs `DROP CONSTRAINT` in stage 2 of the table alters, after the object drops, so a rule the
	 * declaration changes still holds its old body when the object's drop is judged, and refuses it
	 * before any rows are lost. Absent means false.
	 */
	removalsStillReferenced?: boolean;
}

export interface ColumnAttributeChange {
	columnName: string;
	/** Desired NOT NULL setting. Omitted = no change. */
	notNull?: boolean;
	/** Desired declared (logical) data type. Omitted = no change. */
	dataType?: string;
	/**
	 * Desired DEFAULT expression.
	 *   undefined = no change
	 *   null      = drop existing default
	 *   Expression = set to given expression
	 */
	defaultValue?: AST.Expression | null;
	/**
	 * Desired collation (canonical, e.g. `'NOCASE'`) when the declared column's
	 * COLLATE differs from actual. Omitted = no change. Absent and `'BINARY'` are
	 * treated as equal (no spurious diff). Emitted as `SET COLLATE <name>`.
	 */
	collation?: string;
	/**
	 * Set only when a retype (`dataType`) and a DEFAULT change (`defaultValue`) land on the
	 * same column AND the column currently has a DEFAULT. `SET DATA TYPE` folds the column's
	 * EXISTING default against the new type and rejects one that cannot convert, so the
	 * outgoing default — which this migration replaces anyway — must be dropped first or it
	 * vetoes the retype (`text default 'abc'` → `integer default 0`).
	 */
	dropStaleDefaultFirst?: true;
	/**
	 * Desired metadata tag set (whole-set replacement) when the declared column
	 * tags differ from actual. Omitted = no change; `{}` = clear all tags.
	 * `quereus.previous_name` is excluded from the drift comparison but kept verbatim
	 * in the emitted set; `quereus.id` is compared like any other tag (see
	 * {@link DRIFT_EXEMPT_TAG_KEYS}).
	 */
	tags?: Record<string, SqlValue>;
}

export interface TableAlterDiff {
	tableName: string;
	columnsToAdd: string[];
	columnsToDrop: string[];
	columnsToAlter: ColumnAttributeChange[];
	/** Column renames discovered via `quereus.id` / `quereus.previous_name` on declared columns. */
	columnsToRename: ColumnRenameOp[];
	/**
	 * Lowercased post-rename names of the tables and views this table's added columns refer to, plus
	 * the views those views reach. The plan runs this table's column and key changes after their
	 * changes or creates. Carried here because `diff schema` plans with no catalog. Omitted when there
	 * are none. A table that only {@link addedColumnPreferredReads} would name is listed there instead.
	 */
	addedColumnReads?: string[];
	/**
	 * Lowercased post-rename names of the tables this table's added columns name only in inline
	 * foreign keys whose listed columns that table already has. The plan prefers to run this table's
	 * column and key changes after theirs, and gives way when another table's {@link addedColumnReads},
	 * or a new view or maintained table's preference for the tables its body names, needs the other
	 * order. Omitted when there are none.
	 */
	addedColumnPreferredReads?: string[];
	/**
	 * Lowercased post-rename names of the tables its dropped columns' DEFAULT and generated
	 * expressions read.
	 * The plan drops this table's columns before theirs. Omitted when there are none.
	 */
	droppedColumnReads?: string[];
	/** Constraint renames discovered via tag hints (user-named CHECK / UNIQUE / FK). */
	constraintsToRename?: ColumnRenameOp[];
	/**
	 * User-named constraints to remove via `DROP CONSTRAINT <name>`: those present
	 * in the actual catalog but absent from the declaration (and not consumed by a
	 * rename), PLUS the old side of a **body change** — a name-matched constraint
	 * whose canonical body drifted is realized as drop-old + add-new (it pairs with
	 * an entry in {@link constraintsToAdd}).
	 */
	constraintsToDrop?: string[];
	/**
	 * Declared user-named constraints to install via `ALTER TABLE … ADD
	 * <constraint-fragment>`: those absent from the actual catalog (and not a rename
	 * target), PLUS the new side of a **body change** (paired with a
	 * {@link constraintsToDrop} entry under the old name). Each entry is the full
	 * constraint DDL fragment (`constraint <name> check (...)` with any tags) the
	 * `ADD` primitive consumes. ADD applies a CHECK in place; a UNIQUE / FOREIGN
	 * KEY add routes through the module's `addConstraint`, re-validating existing
	 * rows (so a body-change recreate re-validates against the new rule).
	 */
	constraintsToAdd?: string[];
	primaryKeyChange?: {
		oldPkColumns: string[];
		newPkColumns: Array<{ name: string; direction?: 'asc' | 'desc' }>;
	};
	/**
	 * Desired table-level metadata tag set (whole-set replacement) when the declared
	 * table tags differ from actual. Omitted = no change; `{}` = clear all tags.
	 */
	tableTagsChange?: Record<string, SqlValue>;
	/**
	 * Per named table-level constraint whose declared tags drifted from actual.
	 * Whole-set replacement; `tags: {}` clears. Keyed by the DECLARED (post-rename)
	 * name — a constraint this diff also renames is included, and its SET TAGS runs
	 * after the RENAME CONSTRAINT.
	 */
	constraintTagsChanges?: Array<{ constraintName: string; tags: Record<string, SqlValue> }>;
	/**
	 * Maintained-table (derivation) transition. Attach or re-attach a derivation:
	 * `alter table … set maintained [(cols)] as <body>` (any `with defaults (…)` rides
	 * inside the body). Emitted LATE (after table creates/alters), where the target's
	 * final shape and the body's sources must already exist. Set on: a fresh attach
	 * (declared maintained, live plain) and a re-attach (both maintained, body
	 * drift). On a same-shape re-attach this is the only op (content reconcile /
	 * refresh — no recreate).
	 *
	 * `columns` carries the DECLARED rename list verbatim: the names array for an
	 * explicit maintained form (`mv (a, c)` / `maintained (a, c) as`) — rendered as the
	 * `(cols)` form so the verb positionally renames the body and reshapes the backing
	 * — or `undefined` for an implicit/sugar-without-list MV, where the verb stays
	 * implicit (the body's natural names follow). The differ never synthesizes or
	 * compares renames; it hands the verb the authored list and the verb does the
	 * reshape (and re-records `derivation.columns`).
	 */
	setMaintained?: { columns?: ReadonlyArray<string>; select: AST.QueryExpr };
	/**
	 * Detach a derivation: `alter table … drop maintained` (the table keeps its
	 * rows and becomes writable). Emitted EARLY (before table alters/drops) — a
	 * detach must precede column ops on the table and may precede a drop of its
	 * former source. Set on: a detach (declared plain, live maintained) and the
	 * reshape leg of a re-attach with a concurrent shape change (detach → column
	 * ops → {@link setMaintained}).
	 */
	dropMaintained?: boolean;
	/**
	 * When {@link tableTagsChange} is set on a table that is STILL maintained at the
	 * point the alter block's SET TAGS runs (live-maintained and NOT detached early
	 * in this same diff), the tag edit must go through `ALTER MATERIALIZED VIEW …
	 * SET TAGS` rather than `ALTER TABLE … SET TAGS`: the TABLE verb fires
	 * `table_modified`, not `materialized_view_modified`, so a store-backed catalog
	 * would never re-persist the maintained-table entry — and the runtime ALTER
	 * TABLE handler rejects a tag action on a maintained table outright. A detach
	 * (or re-attach reshape leg) runs its `drop maintained` EARLY, so by tag time
	 * the table is plain and the ordinary ALTER TABLE path applies (flag absent).
	 */
	maintainedTags?: boolean;
}

/** Kind label as it appears in the duplicate-declaration diagnostic. */
type DeclaredObjectKind = 'table' | 'view' | 'materialized view' | 'index' | 'assertion';

/** A name declared twice inside one `declare schema` block. */
interface DuplicateDeclaredName {
	/** The name as written on the SECOND declaration. */
	name: string;
	/** Kind of the second declaration. */
	kind: DeclaredObjectKind;
	/** Kind of the first declaration — equal to `kind` for a same-kind duplicate. */
	priorKind: DeclaredObjectKind;
	/** Owning table of each declaration; indexes only, for the index diagnostic. */
	firstTable?: string;
	secondTable?: string;
}

/** One recorded declaration, for collision reporting. */
interface DeclaredNameEntry {
	kind: DeclaredObjectKind;
	/** Owning table — indexes only. */
	table?: string;
}

/**
 * First name collision in declaration order, or undefined. Pure — never throws,
 * so the caller decides when to raise (the physical path defers to the
 * reserved-tag diagnostics first).
 *
 * Three namespaces, matching what the engine enforces imperatively:
 *   - `table` / `view` / `materialized view` share ONE namespace (`Schema.addView`
 *     rejects a view whose name a table holds, and `SchemaManager.createTable` the
 *     mirror case), so a cross-kind clash here would emit DDL that can never apply
 *     — it half-applies and then throws deep in the migration loop.
 *   - `index` — its own namespace, unique per schema (SCH-001). An index sharing a
 *     table's name is legal and stays legal.
 *   - `assertion` — its own namespace; likewise free to share a table's name.
 *
 * Only the FIRST collision is reported, matching the surrounding structural
 * conflicts (rename resolution, tag diagnostics stop at their first raise point).
 */
function findDuplicateDeclaredName(items: readonly AST.DeclareItem[]): DuplicateDeclaredName | undefined {
	// table / view / materialized view all land in `sharedObjects`.
	const sharedObjects = new Map<string, DeclaredNameEntry>();
	const indexes = new Map<string, DeclaredNameEntry>();
	const assertions = new Map<string, DeclaredNameEntry>();

	/** First-write-wins record; returns the collision when the name is taken. */
	const record = (
		registry: Map<string, DeclaredNameEntry>,
		name: string,
		entry: DeclaredNameEntry,
	): DuplicateDeclaredName | undefined => {
		const key = name.toLowerCase();
		const prior = registry.get(key);
		if (prior) {
			return {
				name,
				kind: entry.kind,
				priorKind: prior.kind,
				firstTable: prior.table,
				secondTable: entry.table,
			};
		}
		registry.set(key, entry);
		return undefined;
	};

	for (const item of items) {
		let duplicate: DuplicateDeclaredName | undefined;
		switch (item.type) {
			case 'declaredTable':
				duplicate = record(sharedObjects, item.tableStmt.table.name, { kind: 'table' });
				break;
			case 'declaredView':
				duplicate = record(sharedObjects, item.viewStmt.view.name, { kind: 'view' });
				break;
			case 'declaredMaterializedView':
				duplicate = record(sharedObjects, item.viewStmt.view.name, { kind: 'materialized view' });
				break;
			case 'declaredIndex':
				duplicate = record(indexes, item.indexStmt.index.name, { kind: 'index', table: item.indexStmt.table.name });
				break;
			case 'declaredAssertion':
				duplicate = record(assertions, item.assertionStmt.name.name, { kind: 'assertion' });
				break;
			// NOTE: `declareIgnored` (domain / collation / import) is skipped — the parser
			// keeps it as an opaque snippet with no parsed name, so there is nothing to key
			// on. If any of those becomes first-class, it needs its own namespace decision
			// here. `declaredSeed` is keyed by target table, guarded in schema-declarative.ts.
		}
		if (duplicate) return duplicate;
	}
	return undefined;
}

/** Renders the diagnostic for a duplicate declared name. */
function duplicateDeclaredNameError(dup: DuplicateDeclaredName, schemaName: string): QuereusError {
	const { name, kind, priorKind, firstTable, secondTable } = dup;
	if (kind !== priorKind) {
		// Cross-kind is only reachable inside the shared table/view/MV namespace,
		// so both labels take the article "a". Kinds read in declaration order.
		return new QuereusError(
			`'${name}' is declared as both a ${priorKind} and a ${kind} in schema '${schemaName}'`,
			StatusCode.ERROR,
		);
	}
	if (kind === 'index') {
		// Pinned wording — documented in docs/sql-vtab.md § 6.3 and SCH-001.
		return new QuereusError(
			`Index '${name}' is declared more than once in schema '${schemaName}'`
				+ ` (on '${firstTable}' and '${secondTable}') — index names are unique per schema`,
			StatusCode.ERROR,
		);
	}
	const label = kind.charAt(0).toUpperCase() + kind.slice(1);
	return new QuereusError(
		`${label} '${name}' is declared more than once in schema '${schemaName}'`,
		StatusCode.ERROR,
	);
}

/** English plural of a differ kind noun — `index` is the only irregular one here. */
function pluralKind(noun: string): string {
	return noun === 'index' ? 'indexes' : `${noun}s`;
}

/**
 * The shared duplicate-`quereus.id` wording, so the declared-side refusal
 * ({@link assertDeclaredIdsUnique}) and the stored-side throw ({@link resolveRenames})
 * differ only in which side they name. `ownerTable` is the owning table for the
 * per-table kinds (columns, constraints): that state is unrecoverable until a tag is
 * dropped by hand, so the message has to say WHERE, not just which two objects.
 */
function duplicateQuereusIdError(args: {
	/** Which catalog the two holders were found in: the declaration, or the live catalog. */
	side: 'declared' | 'stored';
	noun: string;
	id: string;
	first: string;
	second: string;
	ownerTable?: string;
}): QuereusError {
	const { side, noun, id, first, second, ownerTable } = args;
	const kind = side === 'declared' ? `declared ${pluralKind(noun)}` : pluralKind(noun);
	const owner = ownerTable ? ` of table '${ownerTable}'` : '';
	const where = side === 'declared' ? '' : ' in actual catalog';
	return new QuereusError(
		`Duplicate quereus.id '${id}' on ${kind} '${first}' and '${second}'${owner}${where}`,
		StatusCode.ERROR,
	);
}

/**
 * Throws when two declared objects of ONE kind carry the same `quereus.id`.
 *
 * Rename pairing resolves an id to at most one object, so a declaration carrying
 * one id twice within a kind has no meaning — and applying it would store the
 * duplicate on both objects, after which `resolveRenames` throws on EVERY later
 * diff and the state cannot be left by fixing the declaration. Refusing up front
 * keeps the catalog reachable.
 *
 * Deliberately NOT inside {@link resolveRenames}: that is never called for the
 * columns or constraints of a table the diff creates, and it returns early under
 * `rename_policy = 'deny'` — exactly the fresh-create cases that could otherwise
 * store a duplicate. The check runs under every policy, `'deny'` included: `'deny'`
 * ignores hints for pairing but the tags are still stored, and a later apply under
 * another policy would hit the stored-side throw.
 *
 * Ids are read through {@link readQuereusHint}, so trimmed and case-sensitive —
 * the same way rename pairing reads them.
 */
function assertDeclaredIdsUnique(
	noun: 'table' | 'view' | 'index' | 'column' | 'constraint',
	entries: Iterable<{ name: string; tags?: Readonly<Record<string, SqlValue>> }>,
	ownerTable?: string,
): void {
	const byId = new Map<string, string>();
	for (const entry of entries) {
		const id = readQuereusHint(entry.tags, 'id');
		if (!id) continue;
		const first = byId.get(id);
		if (first !== undefined) {
			throw duplicateQuereusIdError({ side: 'declared', noun, id, first, second: entry.name, ownerTable });
		}
		byId.set(id, entry.name);
	}
}

/**
 * Runs {@link assertDeclaredIdsUnique} over every kind one declaration can store an
 * id on: tables (materialized views included — they are normalized into the table
 * category and pair against the stored table map), views, indexes, and per table its
 * columns and user-named constraints. Separate kinds are separate namespaces, so a
 * table and one of its own columns may share an id.
 */
function assertDeclarationIdsUnique(
	declaredTables: ReadonlyMap<string, AST.DeclaredTable>,
	declaredViews: ReadonlyMap<string, AST.DeclaredView>,
	declaredIndexes: ReadonlyMap<string, AST.DeclaredIndex>,
	schemaName: string,
): void {
	assertDeclaredIdsUnique('table', [...declaredTables.values()].map(
		d => ({ name: d.tableStmt.table.name, tags: d.tableStmt.tags })));
	assertDeclaredIdsUnique('view', [...declaredViews.values()].map(
		d => ({ name: d.viewStmt.view.name, tags: d.viewStmt.tags })));
	assertDeclaredIdsUnique('index', [...declaredIndexes.values()].map(
		d => ({ name: d.indexStmt.index.name, tags: d.indexStmt.tags })));
	for (const declaredTable of declaredTables.values()) {
		const owner = declaredTable.tableStmt.table.name;
		assertDeclaredIdsUnique('column', declaredTable.tableStmt.columns, owner);
		// `() => false` — "no column is new" — yields every user-named constraint,
		// table-level and inline: the whole set the declaration could store an id on.
		// NOTE: a second `collectDeclaredConstraints` pass per declared table
		// (`computeTableAlterDiff` runs its own, with a different `isAddedColumn`
		// predicate that depends on column-rename resolution, so the two cannot share a
		// result), and each pass canonicalizes every constraint body. Measured at 4% of
		// `diff schema` over 150 tables x 8 constraints (14.4 ms vs 13.8 ms with this
		// call removed), so it is left reusing the shared collector; if large-schema
		// diffing ever shows up as slow, collect names and tags here without the body
		// render instead.
		assertDeclaredIdsUnique(
			'constraint',
			collectDeclaredConstraints(declaredTable, schemaName, () => false).named.values(),
			owner,
		);
	}
}

/**
 * Computes the difference between declared schema and actual catalog
 */
export function computeSchemaDiff(
	declaredSchema: AST.DeclareSchemaStmt,
	actualCatalog: SchemaCatalog,
	policy: RenamePolicy = 'allow',
	/**
	 * Session `default_collation` used to resolve an omitted COLLATE on the *declared*
	 * side, matching how the CREATE path resolves it for a fresh `apply`. Defaults to
	 * `'BINARY'` so direct callers (and the existing test suite, which runs under the
	 * BINARY session default) keep byte-for-byte identical diffs. The emitters thread
	 * the live `default_collation` session option.
	 */
	defaultCollation: string = 'BINARY',
	/**
	 * What the module holding a table would make of its declared columns at create, for an
	 * omitted COLLATE the module fills itself (see {@link resolveDeclaredCollations}). The
	 * emitters bind `normalizeColumnsForCreate` to the live database. Omitted ⇒ every module
	 * is taken to create columns as declared.
	 */
	normalizeColumns: ColumnNormalizer = table => table.columns,
): SchemaDiff {
	const diff: SchemaDiff = {
		tablesToCreate: [],
		tablesToDrop: [],
		tablesToAlter: [],
		moduleMigrations: [],
		viewsToCreate: [],
		viewsToDrop: [],
		indexesToCreate: [],
		indexesToDrop: [],
		assertionsToCreate: [],
		assertionsToDrop: [],
		viewTagsChanges: [],
		indexTagsChanges: [],
		renames: [],
		lensToAttach: [],
		lensToDetach: [],
		releasedDrops: [],
	};

	// Logical schema: the per-table diff is attach/detach-lens, never
	// create/drop-table. A logical schema's actual catalog views ARE its lens
	// bodies (a logical schema has no user views), so compare declared logical
	// tables against the registered views. Basis storage is untouched.
	const targetSchemaName = actualCatalog.schemaName;

	if (declaredSchema.isLogical) {
		// Raise here rather than deferring to the physical raise point below: the
		// logical path returns before any tag validation, and `computeLogicalSchemaDiff`
		// dedupes declared table names into a Set — so a duplicate would silently
		// collapse into one attach with the first declaration lost.
		const duplicate = findDuplicateDeclaredName(declaredSchema.items);
		if (duplicate) throw duplicateDeclaredNameError(duplicate, targetSchemaName);
		return computeLogicalSchemaDiff(declaredSchema, actualCatalog, diff);
	}

	// Extract schema-level default module settings
	const defaultVtabModule = declaredSchema.using?.defaultVtabModule;
	const defaultVtabArgs = declaredSchema.using?.defaultVtabArgs;

	// Build maps of declared items
	const declaredTables = new Map<string, AST.DeclaredTable>();
	const declaredViews = new Map<string, AST.DeclaredView>();
	const declaredMaterializedViews = new Map<string, AST.DeclaredMaterializedView>();
	const declaredIndexes = new Map<string, AST.DeclaredIndex>();
	const declaredAssertions = new Map<string, AST.DeclaredAssertion>();

	// Reserved-tag shape/site validation flows through the SAME typed registry
	// (`validateReservedTags`) as the lens-compile / mutation / advertisement
	// paths — there is no second differ-local allow-list. Severity is unified:
	// an unknown / mis-sited / malformed `quereus.*` key is a hard error here too
	// (Decision 2 of the ticket), so a physical-schema typo fails `apply`/`diff`
	// loudly instead of silently soft-warning. We accumulate every declared
	// object's diagnostics across the whole schema, then raise once — BEFORE the
	// throw-y rename resolution below, so a tag typo surfaces deterministically
	// rather than being masked by a rename conflict. Sites per Decision 3:
	// table → physical-table (also the basis-table/advertisement position),
	// column → physical-column, view / materialized view → view-ddl,
	// index → physical-index, table constraint (named or not) → physical-constraint.
	// Assertions carry no `tags` field (no site). The rename hints
	// (quereus.id / quereus.previous_name) are first-class specs valid at each of
	// these physical sites; an MV's hint is honoured like a table's — a declared
	// materialized view is normalized into the table category below and renamed
	// through the same resolution.
	const tagDiagnostics: TagDiagnostic[] = [];
	// Every `declared*` map below is keyed schema-wide by lowercased name, so a
	// repeated declaration would silently last-writer-wins and half-apply the
	// declaration. `findDuplicateDeclaredName` (called right after the tag
	// diagnostics are raised) rejects that up front — see SCH-003.
	for (const item of declaredSchema.items) {
		switch (item.type) {
			case 'declaredTable':
				declaredTables.set(item.tableStmt.table.name.toLowerCase(), item);
				tagDiagnostics.push(...validateReservedTags(item.tableStmt.tags, 'physical-table'));
				for (const col of item.tableStmt.columns) {
					tagDiagnostics.push(...validateReservedTags(col.tags, 'physical-column'));
				}
				for (const c of item.tableStmt.constraints ?? []) {
					// Validate every table constraint's tags, named or not. A table-level
					// constraint consumes a trailing `WITH TAGS` unconditionally (the
					// parser only defers it to the column for *unnamed inline column*
					// constraints), so an unnamed table constraint CAN carry a reserved
					// tag — gating validation on `c.name` would leave a typo there as a
					// silent no-op, the exact escape the unified hard-error posture
					// exists to close. Rename detection still keys off named constraints
					// only; this is validation-only and harmless on unnamed ones.
					tagDiagnostics.push(...validateReservedTags(c.tags, 'physical-constraint'));
				}
				// Inline *named* column constraints carry their own trailing `WITH TAGS`
				// on `cc.tags` at the SAME physical-constraint site as a table-level
				// constraint (the parser lifts a trailing tag onto the constraint only
				// when it is named; an unnamed inline constraint defers its tags to the
				// column, so `cc.tags` is undefined there and validateReservedTags returns
				// [] — a harmless no-op, no `cc.name` guard needed). Validate regardless of
				// constraint *kind* (validation is independent of the lifecycle lift that
				// handles only check/unique/fk) so a typo'd or mis-sited reserved key on
				// e.g. `qty integer constraint chk check (qty>0) with tags (...)` fails
				// here too. Appended LAST (after the table-level constraint loop) so the
				// accumulated diagnostic order is identical to the direct CREATE path:
				// table → columns → table-constraints → column-constraints.
				for (const col of item.tableStmt.columns) {
					for (const cc of col.constraints ?? []) {
						tagDiagnostics.push(...validateReservedTags(cc.tags, 'physical-constraint'));
					}
				}
				break;
			case 'declaredView':
				declaredViews.set(item.viewStmt.view.name.toLowerCase(), item);
				tagDiagnostics.push(...validateReservedTags(item.viewStmt.tags, 'view-ddl'));
				break;
			case 'declaredMaterializedView':
				declaredMaterializedViews.set(item.viewStmt.view.name.toLowerCase(), item);
				tagDiagnostics.push(...validateReservedTags(item.viewStmt.tags, 'view-ddl'));
				break;
			case 'declaredIndex':
				declaredIndexes.set(item.indexStmt.index.name.toLowerCase(), item);
				tagDiagnostics.push(...validateReservedTags(item.indexStmt.tags, 'physical-index'));
				break;
			case 'declaredAssertion':
				declaredAssertions.set(item.assertionStmt.name.name.toLowerCase(), item);
				break;
		}
	}
	raiseReservedTagDiagnostics(tagDiagnostics, {
		log: (d) => warnLog('reserved tag advisory (%s) on %s: %s', d.reason, d.site, d.message),
	});

	// Raised AFTER the tag diagnostics so a reserved-tag typo still surfaces first
	// (the same deterministic order the tag/rename split has).
	const duplicateDeclaration = findDuplicateDeclaredName(declaredSchema.items);
	if (duplicateDeclaration) throw duplicateDeclaredNameError(duplicateDeclaration, targetSchemaName);

	// Normalize every declared `materialized view` into the TABLE category: a
	// declared table whose `maintained` clause carries the body (no declared
	// columns — the body owns the shape). This is what dissolves the standalone MV
	// comparison: a maintained table is now compared per name against a declared
	// table or maintained clause in ONE category, so a table↔maintained transition
	// becomes an attach/detach alter, never a cross-category drop+create. The
	// original `declaredMaterializedViews` map is retained for the CREATE branch
	// (a fresh maintained table renders the `create materialized view` sugar, since
	// a column-less `create table … maintained as` has no parseable DDL).
	for (const [name, declaredMv] of declaredMaterializedViews) {
		// No clobber check needed: `findDuplicateDeclaredName` above shares ONE
		// namespace across table / view / materialized view, so a declared table of
		// this name has already raised.
		declaredTables.set(name, materializedViewToDeclaredTable(declaredMv));
	}

	// Must run AFTER the materialized-view normalization above: MVs pair against the
	// stored TABLE map, so they share the table kind's id namespace.
	assertDeclarationIdsUnique(declaredTables, declaredViews, declaredIndexes, targetSchemaName);

	// Build maps of actual items
	const actualTables = new Map(actualCatalog.tables.map(t => [t.name.toLowerCase(), t]));
	const actualViews = new Map(actualCatalog.views.map(v => [v.name.toLowerCase(), v]));
	// Exclude *exposed implicit covering indexes* (`CatalogIndex.implicit` — the
	// secondary BTree backing a UNIQUE constraint tagged
	// `quereus.expose_implicit_index`). The catalog surfaces them for introspection
	// (`schema()` / `index_info()`), but their lifecycle belongs to the originating
	// UNIQUE constraint (the named-constraint diff path), NOT to `CREATE/DROP INDEX`.
	// Filtering here keeps them out of ALL three downstream index consumers in one
	// place — rename resolution, the create/body loop, and the orphan-drop loop — so a
	// converged schema with an exposed implicit index diffs empty (no phantom
	// `DROP INDEX IF EXISTS`). See `catalog.ts` `CatalogIndex.implicit`.
	const actualIndexes = new Map(
		actualCatalog.indexes.filter(i => !i.implicit).map(i => [i.name.toLowerCase(), i]),
	);

	// Resolve renames per-kind. Each call returns:
	//   - rename ops (oldName -> newName)
	//   - matched pairs (declaredKey -> actual): for the alter-diff loop later
	//   - consumedActuals: actuals that are now spoken-for by a rename and must
	//     not be dropped
	const tableRenames = resolveRenames<AST.DeclaredTable, CatalogTable>({
		kind: 'table',
		declared: declaredTables,
		actual: actualTables,
		getDeclaredName: d => d.tableStmt.table.name,
		getActualName: a => a.name,
		getDeclaredTags: d => d.tableStmt.tags,
		getActualTags: a => a.tags,
		policy,
	});
	diff.renames.push(...tableRenames.renames);

	const viewRenames = resolveRenames<AST.DeclaredView, CatalogView>({
		kind: 'view',
		declared: declaredViews,
		actual: actualViews,
		getDeclaredName: d => d.viewStmt.view.name,
		getActualName: a => a.name,
		getDeclaredTags: d => d.viewStmt.tags,
		getActualTags: a => a.tags,
		policy,
	});
	diff.renames.push(...viewRenames.renames);

	const indexRenames = resolveRenames<AST.DeclaredIndex, CatalogIndex>({
		kind: 'index',
		declared: declaredIndexes,
		actual: actualIndexes,
		getDeclaredName: d => d.indexStmt.index.name,
		getActualName: a => a.name,
		getDeclaredTags: d => d.indexStmt.tags,
		getActualTags: a => a.tags,
		policy,
	});
	diff.renames.push(...indexRenames.renames);

	// Pre-pass: resolve every name-matched declared table's column renames, keyed by
	// declared (new) table name (lowercased). This gives the per-table alter loop
	// cross-table visibility of a *parent* table's column renames, so the FK branch
	// of `reconciledDeclaredBody` can inverse-rename an FK's referenced PARENT column
	// (its `foreignKey.table` carries the parent's declared name at diff time — the
	// same lookup key). A self-referential FK falls out for free: the parent is the
	// current table, so `map.get(currentTable)` matches `diff.columnsToRename`. Pure
	// creates (no matched actual) contribute nothing. NOTE: this re-resolves the
	// current table's renames a second time (once here, once in its own
	// `computeTableAlterDiff`); see `resolveColumnRenames` for why that's accepted.
	// The same pass records which declared columns each table already has
	// (`existingColumnsByTable`), so an added column's inline foreign key naming only
	// those can merely prefer to follow its parent (see `recordCrossTableReads`). A
	// table the plan drops and recreates — one moving to another module
	// (`moduleMoves`) — has none.
	// And it settles every declared table's collations (`declaredCollationsByTable`), so the
	// column comparison and the index comparison read one answer.
	const declaredCollationsByTable = new Map<string, DeclaredCollations>();
	const columnRenamesByTable = new Map<string, ColumnRenameOp[]>();
	const existingColumnsByTable = new Map<string, ReadonlySet<string>>();
	const moduleMoves = new Map<string, ModuleMove>();
	for (const [name, declaredTable] of declaredTables) {
		const matchedActual = tableRenames.pairs.get(name);
		if (!matchedActual) {
			declaredCollationsByTable.set(name, collationsAsDeclared(declaredTable, defaultCollation));
			continue;
		}
		const declaredModule = declaredTableModule(declaredTable.tableStmt, declaredMaterializedViews.has(name), targetSchemaName, defaultVtabModule, defaultVtabArgs);
		const move = tableModuleMove(declaredModule, declaredTable.tableStmt.maintained !== undefined, matchedActual);
		if (move) moduleMoves.set(name, move);
		const { renames, pairs } = resolveColumnRenames(declaredTable, matchedActual, policy);
		if (renames.length > 0) {
			columnRenamesByTable.set(name, renames.map(r => ({ oldName: r.oldName, newName: r.newName })));
		}
		if (pairs.size > 0 && !move) existingColumnsByTable.set(name, new Set(pairs.keys()));
		declaredCollationsByTable.set(name, resolveDeclaredCollations(declaredTable, matchedActual, pairs, targetSchemaName, defaultCollation, normalizeColumns));
	}

	// Declared-side column-existence resolver for the scope-aware seeded column
	// rewrites in the reconcilers (the optional `ResolveColumnInSource` arg of
	// `renameColumnInCheckExpression`). The forward rename propagation passes a
	// live schemaManager lookup (see `rewriteTableForColumnRename` in
	// runtime/emit/alter-table.ts); the diff side has no live catalog for the
	// post-rename world, so it answers from the DECLARED column sets instead:
	// the inverse walk's match target (`oldCol`) is the rename's NEW column
	// name, and the question being answered is "in the declared world, does
	// this inner FROM source expose that name (so the unqualified ref binds
	// there, not to the owning seed)?". The walk's real-table sources carry OLD
	// table names once the inverse table-rename pass has pre-normalized
	// qualifiers, hence the old→new table-name mapping before the declared
	// lookup: a table no rename touched misses the find and passes through.
	// Cross-schema sources answer false (the catalog is single-schema) —
	// conservative where the forward path's live lookup could say yes; worst
	// case a benign drop+recreate. A VIEW source answers false for the same
	// reason and in the same direction: `buildColumnSourceResolver` reads a live
	// view's published columns, but the declared world here holds only table
	// column sets. This is the ONE place a hand-rolled answer is correct rather
	// than a stale copy of that builder — there is no live catalog to ask.
	const targetSchemaLower = targetSchemaName.toLowerCase();
	const resolveDeclaredColumn: ResolveColumnInSource = (schema, table, column) => {
		if (schema !== targetSchemaLower) return false;
		const declaredName = tableRenames.renames.find(r => r.oldName.toLowerCase() === table)?.newName.toLowerCase() ?? table;
		const dt = declaredTables.get(declaredName);
		return dt?.tableStmt.columns.some(c => c.name.toLowerCase() === column) ?? false;
	};

	// A maintained create and a view create both record the views their bodies reach through these.
	const declaredViewBodies: ViewBodies = new Map([...declaredViews].map(([name, view]) => [name, view.viewStmt.select]));
	const freshCreate = (name: string, tableStmt: AST.CreateTableStmt): MigrationCreate =>
		freshTableCreate(name, tableStmt, declaredMaterializedViews, declaredViewBodies, targetSchemaName, defaultVtabModule, defaultVtabArgs);

	// Tables: creates / alters. `dropSet` accumulates the destructive
	// module moves here (the live table must be dropped) AND the
	// orphan drops below — both flow through `orderDropsByFKDependency` together.
	// `moduleRecreates` counts those module-move drop+create pairs so the
	// require-hint guard can exclude them (a deliberate recreate of a matched
	// object, not an ambiguous unhinted rename — mirroring viewRecreates /
	// indexRecreates).
	const dropSet = new Set<string>();
	let moduleRecreates = 0;
	// Declared (lowercased) names of the tables a module move recreates: their
	// indexes go with the `DROP TABLE`, so the index loop recreates every matched one.
	const tablesRecreatedByModuleMove = new Set<string>();
	for (const [name, declaredTable] of declaredTables) {
		const tableStmt = declaredTable.tableStmt;
		const matchedActual = tableRenames.pairs.get(name);
		if (matchedActual) {
			const move = moduleMoves.get(name);
			if (move) {
				// Destructive module move: drop the live table (via the shared drop
				// ordering) and recreate it in the declared module (a maintained body
				// re-materializes; a plain table's rows are lost). The recreate subsumes
				// any concurrent column / constraint / body / tag op, so no alter diff is
				// computed for this table. Gated at apply (allow_destructive); surfaced
				// unconditionally by `diff schema`.
				//
				// Rename-coincident case: when the same apply BOTH renames this table
				// (hinted match, `matchedActual.name !== name`) AND moves its module, the
				// table RENAME op is preserved in `diff.renames` (dependents over the old
				// name retarget via the ALTER … RENAME primitive — see
				// reconciledDeclaredViewDefinition). At apply that rename runs FIRST,
				// moving the live table to the NEW declared name, so the drop must
				// target the NEW name `name` — dropping the old `matchedActual.name` would
				// no-op (it was just renamed away) and the recreate, which renders under
				// `name`, would then collide ("already exists"). For a plain name match the
				// two names are identical.
				const dropName = matchedActual.name.toLowerCase() !== name ? name : matchedActual.name.toLowerCase();
				dropSet.add(dropName);
				tablesRecreatedByModuleMove.add(name);
				diff.tablesToCreate.push(freshCreate(name, tableStmt));
				diff.moduleMigrations.push({ name: tableStmt.table.name, ...move, maintained: tableStmt.maintained !== undefined });
				moduleRecreates++;
				continue;
			}
			// Either a rename match or a name-based match — compute alter diff against the matched actual.
			// Thread the table renames (all `kind: 'table'` from this resolver), the
			// schema name, and the cross-table column-rename map so the constraint body
			// comparison can reconcile a renamed local column / FK-parent-table /
			// FK-referenced-parent-column against the actual (pre-rename) catalog body.
			const alterDiff = computeTableAlterDiff(declaredTable, matchedActual, policy, tableRenames.renames, targetSchemaName, columnRenamesByTable, existingColumnsByTable, resolveDeclaredColumn, defaultCollation, declaredCollationsByTable.get(name)!);
			// If this was a rename, set the alter target to the new name (post-rename)
			if (matchedActual.name.toLowerCase() !== name) {
				alterDiff.tableName = tableStmt.table.name;
			}
			if (
				alterDiff.columnsToAdd.length > 0
				|| alterDiff.columnsToDrop.length > 0
				|| alterDiff.columnsToAlter.length > 0
				|| alterDiff.columnsToRename.length > 0
				|| (alterDiff.constraintsToRename?.length ?? 0) > 0
				|| (alterDiff.constraintsToDrop?.length ?? 0) > 0
				|| (alterDiff.constraintsToAdd?.length ?? 0) > 0
				|| alterDiff.primaryKeyChange
				|| alterDiff.tableTagsChange !== undefined
				|| (alterDiff.constraintTagsChanges?.length ?? 0) > 0
				|| alterDiff.setMaintained !== undefined
				|| alterDiff.dropMaintained === true
			) {
				diff.tablesToAlter.push(alterDiff);
			}
		} else {
			diff.tablesToCreate.push(freshCreate(name, tableStmt));
		}
	}

	// Tables: drops (skip those consumed by a rename). The module-move drops added
	// above stay in `dropSet`; the orphan drops join them here.
	for (const [name] of actualTables) {
		if (tableRenames.consumedActuals.has(name)) continue;
		if (!declaredTables.has(name)) dropSet.add(name);
	}
	diff.tablesToDrop = orderDropsByFKDependency(dropSet, actualTables);

	// Views: creates / drops / definition-change recreates / hinted-rename
	// recreates / in-place tag changes.
	// A matched view (name- OR rename-matched) whose canonical definition drifted
	// (explicit column list, body, or the `insert defaults` clause — see
	// `viewDefinitionToCanonicalString`) drops+recreates: a plain view is
	// data-less, so the recreate is free, and it carries the declared tags — so a
	// definition change SUPPRESSES any separate SET TAGS (the same mutual
	// exclusion the MV/index paths use). The declared definition is compared raw
	// first; on mismatch a rename-RECONCILED render (every in-diff table/column
	// rename inverse-applied NEW→OLD — see `reconciledDeclaredViewDefinition`)
	// re-compares, so a dependent view over a source renamed in this same diff
	// does not churn a spurious recreate. Reconciliation is for the comparison
	// only: a recreate runs after RENAME COLUMN (see `pushTableAlters`), so it
	// executes the declared statement as written. A RENAME-matched view (hinted via
	// quereus.id / quereus.previous_name) resolves to drop(actual old name) +
	// create(declared new name) whether or not its definition changed — its
	// `kind: 'view'` rename op is metadata only (no ALTER VIEW … RENAME TO
	// primitive), so the convergence DDL must come from these buckets. The recreate
	// carries the declared tags, so a rename + tag drift converges through it and
	// the in-place SET TAGS branch below never double-emits (renames `continue` past
	// it). A pure name match whose definition is unchanged but tags drifted still
	// takes the in-place `ALTER VIEW … SET TAGS`.
	let viewRecreates = 0; // deliberate drop+create pairs, excluded from the require-hint counts
	for (const [name, declaredView] of declaredViews) {
		const matchedActual = viewRenames.pairs.get(name);
		if (!matchedActual) {
			diff.viewsToCreate.push(viewCreate(applyViewSchemaDefault(declaredView.viewStmt, targetSchemaName), declaredViewBodies, targetSchemaName));
			continue;
		}
		const stmt = declaredView.viewStmt;
		// The body string carries any trailing `with defaults (…)` clause, so the
		// canonical definition (and its rename-reconciled form) covers defaults drift.
		let definitionDrifted = viewDefinitionToCanonicalString(stmt.columns, stmt.select) !== matchedActual.definition;
		if (definitionDrifted && (tableRenames.renames.length > 0 || columnRenamesByTable.size > 0)) {
			definitionDrifted = reconciledDeclaredViewDefinition(stmt.columns, stmt.select, tableRenames.renames, columnRenamesByTable, targetSchemaName, resolveDeclaredColumn) !== matchedActual.definition;
		}
		if (definitionDrifted && matchedActual.select) {
			// Last resort: the live body may differ only by the rename
			// propagation's own artifacts (a pin qualifier / a FROM alias) —
			// absorbing them must not read as an edit, or the recreate would
			// undo the pin (see `absorbRenameArtifacts`).
			definitionDrifted = !declaredViewMatchesModuloRenameArtifacts(
				stmt.columns, stmt.select, matchedActual.select,
				canonical => canonical === matchedActual.definition,
				tableRenames.renames, columnRenamesByTable, targetSchemaName, resolveDeclaredColumn);
		}
		if (definitionDrifted || matchedActual.name.toLowerCase() !== name) {
			diff.viewsToDrop.push(matchedActual.name);
			diff.viewsToCreate.push(viewCreate(applyViewSchemaDefault(stmt, targetSchemaName), declaredViewBodies, targetSchemaName));
			viewRecreates++;
			continue;
		}
		if (tagsDrifted(stmt.tags, matchedActual.tags)) {
			diff.viewTagsChanges.push({ name: stmt.view.name, tags: desiredTagSet(stmt.tags) });
		}
	}
	for (const [name] of actualViews) {
		if (viewRenames.consumedActuals.has(name)) continue;
		if (!declaredViews.has(name)) diff.viewsToDrop.push(name);
	}
	followDeclaredViewsInAddedColumnReads(diff.tablesToAlter, declaredViewBodies, targetSchemaName);

	// (Maintained tables are no longer compared here. They are normalized into the
	// table category above, so the unified table loop recognizes a body change as a
	// re-attach (`set maintained as`), a table↔maintained transition as an
	// attach/detach, and an undeclared live maintained table as a `drop table` —
	// see `computeTableAlterDiff` / `applyMaintainedTransition`. A module change on
	// a same-kind name-match IS detected (see `tableModuleMove`) and routed to a
	// destructive drop+recreate in the table loop above — gated at apply on
	// `allow_destructive`.)

	// Indexes: creates / drops / body-change recreates / hinted-rename recreates /
	// in-place tag changes.
	// A name-matched index whose canonical body drifted (UNIQUE-ness, column
	// set/order/direction, partial WHERE) drops+recreates — the same drop+recreate
	// shape MVs use, since an index has no in-place "redefine" primitive. The
	// recreate carries the declared tags, so a body change SUPPRESSES any separate
	// SET TAGS for that index (mutually exclusive per object, mirroring the MV
	// precedence above). A RENAME-matched index (hinted) resolves to drop(actual
	// old name) + create(declared new name) whether or not its body changed — the
	// `kind: 'index'` rename op is metadata only (no ALTER INDEX … RENAME TO
	// primitive), so the convergence DDL must come from these buckets; the
	// rebuild cost on a pure rename is the documented tradeoff. A body-UNCHANGED
	// hinted rename recreates under the declared name verbatim (index creates run
	// after the table-alter block, so post-rename column names resolve); the
	// recreate carries the declared tags, so the
	// in-place SET TAGS branch below never double-emits (renames `continue` past
	// it). A pure name match whose body is unchanged but tags drifted still takes
	// the in-place `ALTER INDEX … SET TAGS`.
	let indexRecreates = 0; // deliberate drop+create pairs, excluded from the require-hint counts
	for (const [name, declaredIndex] of declaredIndexes) {
		const matchedActual = indexRenames.pairs.get(name);
		if (!matchedActual) {
			const effectiveStmt = applyIndexDefaults(declaredIndex.indexStmt, targetSchemaName);
			diff.indexesToCreate.push(indexCreate(effectiveStmt));
			continue;
		}
		// Body comparison (canonical: name / tags excluded; per-column collation
		// included via both-sides pre-resolution). Schema qualification does not affect
		// the body render, so compare the raw declared stmt. The declared side resolves
		// each column's effective collation against its table's declared collations (so an
		// inherited/BINARY collation that is unchanged does not churn, while a real
		// collation change recreates), then inverse-applies the index table's in-diff
		// column renames so a same-named index over a column renamed in this same diff
		// matches the actual (pre-rename) body instead of churning a spurious
		// drop+recreate (the column rename rides the table-alter channel). The rename
		// lookup is keyed by the index's *declared* (post-rename) table name — exactly
		// how `columnRenamesByTable` is keyed — so a table renamed in the same diff still
		// resolves its column renames. ALL in-diff table renames are threaded too, so
		// both a table-qualified self-reference and a cross-table reference in the
		// partial WHERE predicate reconcile alongside the column renames (the own-table
		// rename's remaining special role — seeding the column rewrites — is resolved
		// inside declaredIndexCanonicalBody). The drop targets the actual
		// (pre-rename) name and the recreate carries the declared (post-rename) name, so
		// a genuine body change on a rename-matched index resolves to a correct
		// drop+recreate that supersedes the no-op rename op.
		const declaredTableKey = declaredIndex.indexStmt.table.name.toLowerCase();
		const indexColRenames = columnRenamesByTable.get(declaredTableKey) ?? [];
		const declaredBody = declaredIndexCanonicalBody(declaredIndex.indexStmt, declaredCollationsByTable.get(declaredTableKey), indexColRenames, tableRenames.renames, targetSchemaName);
		// A module move drops the index's table and recreates it, so an
		// unchanged index needs the same drop+recreate a body change gets — the
		// `DROP INDEX IF EXISTS` is then a no-op behind the `DROP TABLE`.
		if (declaredBody !== matchedActual.definition || tablesRecreatedByModuleMove.has(declaredTableKey)) {
			diff.indexesToDrop.push(matchedActual.name);
			const effectiveStmt = applyIndexDefaults(declaredIndex.indexStmt, targetSchemaName);
			diff.indexesToCreate.push(indexCreate(effectiveStmt));
			indexRecreates++;
			continue;
		}
		if (matchedActual.name.toLowerCase() !== name) {
			// Hinted rename, body unchanged → drop(old) + recreate(declared). The
			// create runs after the table-alter block, so it names the declared
			// (post-rename) columns as written — no inverse reconciliation.
			diff.indexesToDrop.push(matchedActual.name);
			diff.indexesToCreate.push(indexCreate(applyIndexDefaults(declaredIndex.indexStmt, targetSchemaName)));
			indexRecreates++;
			continue;
		}
		// Body unchanged → in-place tag change (pure name match only — renames `continue` above).
		// NOTE: on a module that keeps its own index catalog, `alter index … set tags` is
		// catalog-only until `feat-index-tag-verbs-reach-the-owning-module` lands, so an id
		// declared on an existing index re-emits one SET TAGS on the first apply after each
		// reopen. It converges within a session and loses nothing (a hinted index rename is
		// drop + recreate with or without a stored id).
		if (tagsDrifted(declaredIndex.indexStmt.tags, matchedActual.tags)) {
			diff.indexTagsChanges.push({ name: declaredIndex.indexStmt.index.name, tags: desiredTagSet(declaredIndex.indexStmt.tags) });
		}
	}
	for (const [name] of actualIndexes) {
		if (indexRenames.consumedActuals.has(name)) continue;
		if (!declaredIndexes.has(name)) diff.indexesToDrop.push(name);
	}

	// Apply 'require-hint' policy: any unhinted name change is an error rather
	// than a silent drop+create. A body-change OR hinted-rename recreate counts as
	// both a create and a drop, which would falsely trip the unhinted-rename guard
	// — so exclude those from the view/index counts (the constraint path does the
	// same with its pure counts): both are deliberate drop+create pairs of a
	// matched object, not an ambiguous unhinted rename. A module move is the
	// table-side analogue (matched-object recreate, not a rename), so subtract
	// `moduleRecreates` from both table counts.
	if (policy === 'require-hint') {
		enforceRequireHint('table', diff.tablesToCreate.length - moduleRecreates, diff.tablesToDrop.length - moduleRecreates);
		enforceRequireHint('view', diff.viewsToCreate.length - viewRecreates, diff.viewsToDrop.length - viewRecreates);
		enforceRequireHint('index', diff.indexesToCreate.length - indexRecreates, diff.indexesToDrop.length - indexRecreates);
	}

	// Assertions (no rename support — names are explicitly part of the contract).
	// A name-matched assertion whose CHECK body drifted drops+recreates — an
	// assertion has no in-place "redefine" primitive, same shape as index/view
	// body drift above. Bodies are compared via the canonical (name/schema-free)
	// `definition` field so both sides run the same `expressionToString` over
	// ASTs from the same parser: an unchanged body renders byte-identical.
	// Identifiers are NOT case-folded (same policy as the view/MV bodies above):
	// a case-only edit churns a drop+recreate, which is cheap here — an assertion
	// recreate re-plans a query, it does not rebuild a structure or rescan rows.
	// NOTE: no rename reconciliation here (unlike the view/index loops above), and
	// none is needed for the well-formed case: `alter table … rename` DOES rewrite
	// an assertion's stored CHECK expression (see `assertion-rename-helpers.ts`), and
	// `apply schema` runs renames before assertion creates, so the re-diff compares
	// new-name against new-name and converges. On the FIRST diff a table renamed in
	// the same round still makes an otherwise-unchanged assertion body look drifted
	// and churns a spurious-but-correct drop+recreate (the DDL applies cleanly). The
	// converse — renaming a table while LEAVING the declared body on the old name —
	// converges the diff, and the recreate then FAILS loudly at apply with
	// `Cannot create assertion '<name>': Table '<old>' not found`, because
	// `CREATE ASSERTION` now plans its body at build time. That is the intended
	// outcome: the migration stops instead of leaving the database unwritable.
	const actualAssertions = new Map(actualCatalog.assertions.map(a => [a.name.toLowerCase(), a]));

	// An unchanged assertion naming an object this same migration DROPS must still
	// be dropped and recreated around it — otherwise the DROP is refused by the
	// runtime guard (`assertNoAssertionDependsOn`) and the migration dies. The live
	// cases are a redefined view and a table whose module changed:
	// each emits a drop plus a recreate under the same name, so the assertion's target
	// comes back and the recreate (emitted last) succeeds. When the object is
	// genuinely gone, the recreate fails loudly with the build-time error above
	// rather than silently bricking every write.
	//
	// Dropped COLUMNS deliberately have NO equivalent here, and this predicate must not
	// widen to them. `runDropColumn` now refuses to drop a column an assertion body still
	// names (`assertNoAssertionNamesColumn`), and the three declaration shapes work out:
	// one that removes the column AND drops the assertion already emits `DROP ASSERTION`
	// ahead of the table-alter block; one that removes the column and EDITS the body off
	// it already churns a drop-old + recreate-last on body drift; and one that removes the
	// column while leaving an unchanged body naming it is self-inconsistent and must fail.
	// Widening would not rescue that third case — it would drop the assertion, drop the
	// column, then fail on the recreate (`CREATE ASSERTION` plans its body at build time),
	// i.e. the same abort with a worse message and the assertion already gone. Refusing at
	// the column drop, naming the assertion, with nothing applied, is the intended outcome.
	//
	// A body that reaches a dropped object through views or maintained tables counts only
	// when this plan recreates that object, because the runtime guard follows those bodies
	// too. An object that is really going away stays refused at its drop: letting the
	// assertion go first would fail at its recreate instead, and by then a `DROP TABLE`
	// has destroyed rows and made the plan unrestorable.
	//
	// NOTE: one AST walk per declared assertion per dropped object. Trivial at the
	// handful-of-each scale schemas have today; if a large schema ever drops many
	// objects at once, index the assertion bodies by referenced name instead of
	// re-walking per pair.
	const droppedInThisDiff = [...diff.tablesToDrop, ...diff.viewsToDrop];
	// Declared world is single-schema, so the single-schema resolver reproduces
	// exactly what the forward walkers resolve for these bodies.
	const resolveDeclaredRef = singleSchemaObjectRefResolver(targetSchemaName);
	const declaredBodies = declaredReachBodies(declaredViewBodies, declaredTables);
	const reachesRecreatedObject = recreatedObjectReachProbe(diff, declaredBodies, actualViews, actualTables, targetSchemaName);
	const namesDroppedObject = (check: AST.Expression): boolean =>
		reachesRecreatedObject(check) || droppedInThisDiff.some(dropped => tableReferencedInAst(
			check, dropped, resolveDeclaredRef, objectRefKey(targetSchemaName, dropped)));

	for (const [name, declaredAssertion] of declaredAssertions) {
		const matchedActual = actualAssertions.get(name);
		const declaredBody = expressionToString(declaredAssertion.assertionStmt.check);
		// The raw compare, then the rename-artifact-tolerant one: a live body the
		// rename propagation pinned (`from k` → `from main.k`) must not read as an
		// edit — the recreate would plan the bare declared name against the
		// post-rename catalog and silently re-bind it (see `absorbRenameArtifacts`).
		// Assertions have no in-diff rename reconciliation to compose with, so the
		// absorb runs over a plain clone.
		const bodyMatches = matchedActual !== undefined
			&& (declaredBody === matchedActual.definition
				|| declaredCheckMatchesModuloRenameArtifacts(
					declaredAssertion.assertionStmt.check, matchedActual, targetSchemaName));
		if (bodyMatches && !namesDroppedObject(declaredAssertion.assertionStmt.check)) continue;
		// Drift on a name match: drop the old one first (creates run later, see
		// `generateMigrationDDL`), then recreate from the declaration.
		if (matchedActual) diff.assertionsToDrop.push(matchedActual.name);
		diff.assertionsToCreate.push(assertionCreate(
			applyAssertionSchemaDefault(declaredAssertion.assertionStmt, targetSchemaName)));
	}

	for (const [name] of actualAssertions) {
		if (!declaredAssertions.has(name)) {
			diff.assertionsToDrop.push(name);
		}
	}

	diff.releasedDrops = dropsReleasedByDeclaration(diff, declaredTables, declaredBodies, actualTables, targetSchemaName);
	if (removalsStillReferenced(diff, declaredTables, targetSchemaName)) diff.removalsStillReferenced = true;
	return diff;
}

/**
 * Computes the diff for a **logical** declared schema. The per-table unit is
 * attach/detach-lens, not create/drop-table:
 *   - a declared logical table not currently registered → attach,
 *   - a registered lens body absent from the declaration → detach.
 *
 * Crucially, this never populates `tablesToDrop` — a logical removal detaches
 * the lens and leaves basis storage intact (see `docs/lens-deployment.md`).
 * Physical buckets stay empty; `generateMigrationDDL` emits nothing for a
 * logical diff (attach/detach happens in the lens compiler at apply time).
 */
function computeLogicalSchemaDiff(
	declaredSchema: AST.DeclareSchemaStmt,
	actualCatalog: SchemaCatalog,
	diff: SchemaDiff,
): SchemaDiff {
	const declaredLogical = new Set<string>();
	for (const item of declaredSchema.items) {
		if (item.type === 'declaredTable') {
			declaredLogical.add(item.tableStmt.table.name.toLowerCase());
		}
	}
	// In a logical schema, registered views are exclusively lens bodies.
	const actualLens = new Set(actualCatalog.views.map(v => v.name.toLowerCase()));

	for (const name of declaredLogical) {
		if (!actualLens.has(name)) diff.lensToAttach.push(name);
	}
	for (const name of actualLens) {
		if (!declaredLogical.has(name)) diff.lensToDetach.push(name);
	}
	return diff;
}

/**
 * Generic resolver: pair declared and actual objects by name first, then by
 * `quereus.id` and `quereus.previous_name` tag hints to detect renames.
 *
 * Returns:
 *   - `renames`: ordered RenameOps to perform.
 *   - `pairs`:  map from lowercased *declared* name to the matched actual,
 *               for use by alter-diff (covers both name-matched and rename-matched).
 *   - `consumedActuals`: lowercase actual names that are spoken-for by a rename
 *                       (so the drop loop skips them).
 */
function resolveRenames<D, A>(args: {
	kind: RenameKind;
	/** Object noun for error messages; defaults to `kind`. */
	noun?: string;
	/**
	 * Owning table, for the per-table kinds (columns, constraints). Named in the
	 * duplicate-id message: that state is unrecoverable until a tag is dropped by
	 * hand, so the message has to say WHERE, not just which two objects.
	 */
	ownerTable?: string;
	declared: Map<string, D>;
	/**
	 * Lowercased names declared outside `declared` that still claim its namespace
	 * (a named constraint inline on an added column); a rename source among them
	 * conflicts just as one in `declared` does.
	 */
	alsoDeclared?: ReadonlySet<string>;
	actual: Map<string, A>;
	getDeclaredName: (d: D) => string;
	getActualName: (a: A) => string;
	getDeclaredTags: (d: D) => Readonly<Record<string, SqlValue>> | undefined;
	getActualTags: (a: A) => Readonly<Record<string, SqlValue>> | undefined;
	policy: RenamePolicy;
}): {
	renames: RenameOp[];
	pairs: Map<string, A>;
	consumedActuals: Set<string>;
} {
	const { kind, declared, actual, getDeclaredName, getActualName, getDeclaredTags, getActualTags, policy } = args;
	const noun = args.noun ?? kind;

	const renames: RenameOp[] = [];
	const pairs = new Map<string, A>();
	const consumedActuals = new Set<string>();

	// Under 'deny' policy, skip rename detection entirely — only name matches.
	if (policy === 'deny') {
		for (const [dn] of declared) {
			const nameMatch = actual.get(dn);
			if (nameMatch) pairs.set(dn, nameMatch);
		}
		return { renames, pairs, consumedActuals };
	}

	// Build (id → actual) index for quick stable-id lookup.
	const actualById = new Map<string, A>();
	for (const [, a] of actual) {
		const id = readQuereusHint(getActualTags(a), 'id');
		if (id) {
			const first = actualById.get(id);
			if (first !== undefined) {
				// NOTE: only imperative DDL can store one id on two objects of a kind — the
				// declarative path refuses it up front (assertDeclaredIdsUnique). Every diff
				// fails here until one tag is removed by hand
				// (alter … drop tags ("quereus.id")); if hosts reach this, validate
				// uniqueness in the tag verbs.
				throw duplicateQuereusIdError({
					side: 'stored',
					noun,
					id,
					first: getActualName(first),
					second: getActualName(a),
					ownerTable: args.ownerTable,
				});
			}
			actualById.set(id, a);
		}
	}

	// Iterate declared in insertion order. For each declared:
	//   - hintMatch: actual resolved by quereus.id (preferred) or previous_name
	//   - nameMatch: actual sharing the declared's name
	//   If both exist and refer to *different* actuals → conflict (always error,
	//   independent of policy beyond 'deny').
	for (const [dn, d] of declared) {
		const tags = getDeclaredTags(d);
		const declaredId = readQuereusHint(tags, 'id');
		const prevNamesRaw = readQuereusHint(tags, 'previous_name');

		let hintMatch: A | undefined;
		let hintMatchKey: string | undefined;
		if (declaredId) {
			const byId = actualById.get(declaredId);
			if (byId) {
				hintMatch = byId;
				hintMatchKey = getActualName(byId).toLowerCase();
			}
		}
		if (!hintMatch && prevNamesRaw) {
			const candidates = prevNamesRaw
				.split(',')
				.map(s => s.trim().toLowerCase())
				.filter(s => s.length > 0);
			for (const cand of candidates) {
				if (cand === dn) continue; // self-reference is never a rename source
				const byPrev = actual.get(cand);
				if (byPrev) {
					hintMatch = byPrev;
					hintMatchKey = cand;
					break;
				}
			}
		}

		const nameMatch = actual.get(dn);
		const hintIsSelf = hintMatch && hintMatchKey === dn;

		// Conflict: declared name AND hint each resolve to *distinct* existing actuals.
		if (nameMatch && hintMatch && !hintIsSelf) {
			throw new QuereusError(
				`Rename conflict for ${noun} '${getDeclaredName(d)}': declared name and quereus.previous_name/id resolve to different existing objects ('${dn}' vs '${hintMatchKey}')`,
				StatusCode.ERROR,
			);
		}

		if (nameMatch) {
			pairs.set(dn, nameMatch);
			continue;
		}
		if (hintMatch && !hintIsSelf) {
			// The rename source's name is also declared, so that declared object
			// name-matches the very actual this rename moves away. Refused rather than
			// honoured (rename, then create under the freed name): a hint left beside a
			// reused old name makes every later diff throw the conflict above, and the
			// reconcile passes rely on no old name being declared.
			if (declared.has(hintMatchKey!) || args.alsoDeclared?.has(hintMatchKey!)) {
				throw new QuereusError(
					`Rename conflict for ${noun} '${getDeclaredName(d)}': its rename source '${getActualName(hintMatch)}' is also declared as a new ${noun}; apply the rename first, then remove the quereus.previous_name/id hint and declare '${getActualName(hintMatch)}' in a later apply`,
					StatusCode.ERROR,
				);
			}
			if (consumedActuals.has(hintMatchKey!)) {
				throw new QuereusError(
					`Rename conflict for ${noun} '${getDeclaredName(d)}': old object '${hintMatchKey}' already consumed by another rename`,
					StatusCode.ERROR,
				);
			}
			renames.push({ kind, oldName: getActualName(hintMatch), newName: getDeclaredName(d) });
			pairs.set(dn, hintMatch);
			consumedActuals.add(hintMatchKey!);
		}
		// Else: create path (caller emits CREATE)
	}

	return { renames, pairs, consumedActuals };
}

/**
 * Read a `quereus.<key>` tag value as a string. Returns undefined if not present
 * or non-string.
 */
function readQuereusHint(
	tags: Readonly<Record<string, SqlValue>> | undefined,
	key: 'id' | 'previous_name',
): string | undefined {
	if (!tags) return undefined;
	const fullKey = QUEREUS_TAG_PREFIX + key;
	const v = tags[fullKey];
	if (typeof v !== 'string') return undefined;
	const trimmed = v.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function enforceRequireHint(kind: string, creates: number, drops: number): void {
	if (creates > 0 && drops > 0) {
		throw new QuereusError(
			`rename_policy = 'require-hint': ${kind} drops and creates both present (${drops} drop / ${creates} create); add 'quereus.previous_name' or 'quereus.id' to hint renames, or use 'allow' / 'deny'.`,
			StatusCode.ERROR,
		);
	}
}

/**
 * Builds the fresh-create step for a declared table — shared by the create branch
 * and the destructive module move's recreate, so both land the table in the
 * declared module through one renderer. A maintained
 * table declared via the `materialized view` sugar renders that sugar (its
 * column-less normalized table form has no parseable `create table` DDL); a
 * declared-shape maintained table and a plain table render the `create table …`
 * form (carrying any `maintained as` clause).
 *
 * The returned {@link MigrationCreate} pairs the rendered text with the SAME
 * post-qualification statement it was rendered from, so `apply schema` executes
 * exactly what `diff schema` previews.
 */
function freshTableCreate(
	name: string,
	tableStmt: AST.CreateTableStmt,
	declaredMaterializedViews: ReadonlyMap<string, AST.DeclaredMaterializedView>,
	declaredViewBodies: ViewBodies,
	targetSchemaName: string,
	defaultVtabModule: string | undefined,
	defaultVtabArgs: string | undefined,
): MigrationCreate {
	const declaredMv = declaredMaterializedViews.get(name);
	if (declaredMv) {
		const mvStmt = applyViewSchemaDefault(declaredMv.viewStmt, targetSchemaName);
		return { sql: createMaterializedViewToString(mvStmt), ast: mvStmt, viewReach: bodyReach(mvStmt.select, declaredViewBodies, targetSchemaName) };
	}
	const effectiveStmt = applyTableDefaults(tableStmt, targetSchemaName, defaultVtabModule, defaultVtabArgs);
	const create = { sql: createTableToString(effectiveStmt), ast: effectiveStmt };
	return effectiveStmt.maintained ? { ...create, viewReach: bodyReach(effectiveStmt.maintained.select, declaredViewBodies, targetSchemaName) } : create;
}

/**
 * Pairs a view create's rendered DDL with the exact (already schema-qualified)
 * statement it was rendered from. Taking one statement
 * and rendering it here — rather than accepting a pre-rendered string — is what
 * makes text/AST disagreement unrepresentable.
 */
function viewCreate(stmt: AST.CreateViewStmt, declaredViewBodies: ViewBodies, schemaName: string): MigrationCreate {
	return { sql: createViewToString(stmt), ast: stmt, viewReach: bodyReach(stmt.select, declaredViewBodies, schemaName) };
}

/**
 * {@link MigrationCreate.viewReach} of a create whose body is `body`. Only view bodies are followed:
 * planning a read of a maintained table does not plan that table's body.
 */
function bodyReach(body: AST.QueryExpr, declaredViewBodies: ViewBodies, schemaName: string): string[] {
	return [...withViewsReached(objectsNamedIn(body, schemaName), declaredViewBodies, schemaName)];
}

/** The index analogue of {@link viewCreate}. */
function indexCreate(stmt: AST.CreateIndexStmt): MigrationCreate {
	return { sql: createIndexToString(stmt), ast: stmt };
}

/** The assertion analogue of {@link viewCreate}. */
function assertionCreate(stmt: AST.CreateAssertionStmt): MigrationCreate {
	return { sql: createAssertionToString(stmt), ast: stmt };
}

/**
 * Qualifies a view / materialized-view create statement's own name with the
 * target schema (when not `main` and not already qualified), so the rendered
 * DDL lands the object in the declared schema rather than whatever schema is
 * current at apply time. The table analogue is {@link applyTableDefaults}.
 * Shared with `catalog.ts`'s baseline DDL emission, which needs the same rule.
 */
export function applyViewSchemaDefault<T extends AST.CreateViewStmt | AST.CreateMaterializedViewStmt>(
	stmt: T,
	targetSchemaName: string | undefined,
): T {
	if (!targetSchemaName || targetSchemaName === 'main' || stmt.view.schema) return stmt;
	return {
		...stmt,
		view: {
			...stmt.view,
			schema: targetSchemaName,
		},
	};
}

/**
 * The assertion analogue of {@link applyViewSchemaDefault}: qualifies a
 * `create assertion` statement's name with the target schema (when not `main`
 * and not already qualified), so the rendered DDL lands the assertion in the
 * declared schema rather than whatever schema is current at apply time.
 * Shared with `catalog.ts`'s declared-DDL emission.
 */
export function applyAssertionSchemaDefault(
	stmt: AST.CreateAssertionStmt,
	targetSchemaName: string | undefined,
): AST.CreateAssertionStmt {
	if (!targetSchemaName || targetSchemaName === 'main' || stmt.name.schema) return stmt;
	return {
		...stmt,
		name: {
			...stmt.name,
			schema: targetSchemaName,
		},
	};
}

/**
 * Applies schema-level defaults (schema name, default vtab module) to a table statement
 */
function applyTableDefaults(
	tableStmt: AST.CreateTableStmt,
	targetSchemaName: string,
	defaultVtabModule?: string,
	defaultVtabArgs?: string
): AST.CreateTableStmt {
	let result = tableStmt;

	// Apply schema name if not main and not already specified
	if (targetSchemaName && targetSchemaName !== 'main' && !tableStmt.table.schema) {
		result = {
			...result,
			table: {
				...result.table,
				schema: targetSchemaName
			}
		};
	}

	// Apply default vtab module if table doesn't have an explicit one
	if (!tableStmt.moduleName && defaultVtabModule) {
		let parsedArgs: Record<string, SqlValue> = {};
		if (defaultVtabArgs) {
			try {
				parsedArgs = JSON.parse(defaultVtabArgs) as Record<string, SqlValue>;
			} catch (e) {
				throw new QuereusError(
					`Invalid JSON in schema default vtab args for table '${tableStmt.table.name}': ${(e as Error).message}`,
					StatusCode.ERROR,
					e as Error
				);
			}
		}
		result = {
			...result,
			moduleName: defaultVtabModule,
			moduleArgs: parsedArgs
		};
	}

	return result;
}

/**
 * Applies schema name to an index statement and its table reference
 */
function applyIndexDefaults(
	indexStmt: AST.CreateIndexStmt,
	targetSchemaName: string
): AST.CreateIndexStmt {
	let result = indexStmt;

	// Apply schema name to the index if not main and not already specified
	if (targetSchemaName && targetSchemaName !== 'main') {
		// Apply schema to the index name
		if (!indexStmt.index.schema) {
			result = {
				...result,
				index: {
					...result.index,
					schema: targetSchemaName
				}
			};
		}
		// Apply schema to the table reference
		if (!indexStmt.table.schema) {
			result = {
				...result,
				table: {
					...result.table,
					schema: targetSchemaName
				}
			};
		}
	}

	return result;
}

/**
 * Reads an index column's EXPLICIT per-column collation as-written, covering both
 * indexed-column forms: the plain `col.collation` and the parser's collate-folded
 * form (`col COLLATE x`, whose collation lives on `col.expr.collation`). Returns
 * undefined when the column carries no explicit COLLATE — it then inherits the
 * table column's collation (see {@link resolveDeclaredCollations}).
 */
function explicitIndexColumnCollation(col: AST.IndexedColumn): string | undefined {
	if (col.collation) return col.collation;
	if (col.expr?.type === 'collate') return col.expr.collation;
	return undefined;
}

/**
 * Renders the canonical body of a DECLARED index, pre-resolving each column's
 * effective collation the same way the engine does at create/import time
 * (`buildIndexSchema` / `importIndex`): explicit index COLLATE, else the declared
 * table column's collation (`tableCollations`, see {@link resolveDeclaredCollations}),
 * else BINARY — normalized. The resolved value is placed
 * on a normalized plain-form {@link AST.IndexedColumn} (`{ name, collation,
 * direction }`) so {@link createIndexBodyToCanonicalString} reads it off
 * `col.collation`, matching the actual side's lift (`indexToCanonicalDDL`). Because
 * both sides feed an identically-resolved collation, an unchanged inherited/BINARY
 * collation renders identically (no churn) while a genuine collation change diverges
 * (drop+recreate).
 *
 * A genuine expression-index column (no resolvable bare name) is passed through
 * untouched — there is no column collation to resolve and the renderer falls back to
 * `expressionToString`. `tableCollations` is undefined for an index on a table the
 * declaration does not have, and then falls back to explicit-or-BINARY.
 *
 * **Column-rename reconciliation.** `colRenames` are the in-diff column renames of
 * the index's table (keyed by the declared/new table name in `computeSchemaDiff`'s
 * pre-pass). The actual catalog body still renders the *pre-rename* column names at
 * diff time, while the declared side renders the *new* names — so a same-named index
 * over a column renamed in this same diff would otherwise churn a spurious
 * drop+recreate. To reconcile, each resolved bare name is inverse-mapped from its NEW
 * name back to its OLD name (case-insensitive) so a pure rename matches the actual
 * body (no churn) while a genuine body edit layered on the rename still differs
 * (recreate). The indexed-column list carries bare names (no qualifiers) and the body
 * excludes the `on <table>` reference, so a *table* rename alone never churns the
 * column list — but the partial WHERE predicate CAN embed table names: the index
 * table as a qualifier (`where t.active = 1`) or, in principle, another table
 * inside a subquery — so ALL in-diff table renames (`tableRenames`) are
 * reconciled there (see below). The cross-table case is currently unreachable
 * end-to-end (the memory backend rejects subqueries — and any cross-table ref —
 * in partial-index predicates at create time, so no actual catalog index can
 * carry one), but the all-renames scope is kept for symmetry with the forward
 * rewriter and future backends.
 *
 * **Ordering is load-bearing**: the effective collation is resolved from the *new*
 * (declared) column name FIRST — `tableCollations` is keyed by the new
 * name — and only THEN is the emitted name inverse-renamed to its old form. Reversing
 * this would look up the declared column's collation under the old name and miss it.
 *
 * The partial-index `where` predicate is reconciled the same way the constraint CHECK
 * path is: EVERY in-diff table rename is inverse-rewritten NEW→OLD first (via
 * {@link renameTableInAst} — the exact inverse of the forward rewriter the executed
 * rename migration runs over ALL tables, so the diff-side reconcile and the migration
 * cannot drift), THEN each renamed column is inverse-rewritten NEW→OLD via
 * {@link renameColumnInCheckExpression} seeded with the OLD table name (qualifiers
 * are pre-normalized to OLD by that point; unqualified refs resolve via the seed
 * either way). The index table's OWN rename retains one special role: it supplies
 * that seed. Sequential inverse application of multiple renames is order-independent
 * because `resolveRenames` makes chains/swaps unrepresentable — no inverse output
 * (oldName) can match another inverse input (newName). This keeps a partial index
 * over a renamed column AND/OR a qualified self-reference under a renamed table from
 * churning, while a genuine predicate edit layered on either rename still differs
 * (recreate). `schemaName` is the default schema for both rewriters. The TABLE
 * rewriter is scope-aware (an alias- or CTE-bound qualifier is not a table
 * reference and is skipped, forward and inverse alike); known accepted edge
 * (symmetric with the forward path): the COLUMN rewriter stays scope-naive about
 * a subquery-source alias that happens to equal a renamed table's name — worst
 * case a spurious (valid) recreate.
 */
function declaredIndexCanonicalBody(
	indexStmt: AST.CreateIndexStmt,
	tableCollations: DeclaredCollations | undefined,
	colRenames: ReadonlyArray<ColumnRenameOp>,
	tableRenames: ReadonlyArray<RenameOp>,
	schemaName: string,
): string {
	const columns: AST.IndexedColumn[] = indexStmt.columns.map(col => {
		const bareName = indexedColumnBareName(col);
		if (!bareName) return col;
		// Collation resolves on the DECLARED (new) name — see the ordering note above.
		const effective = normalizeCollationName(
			explicitIndexColumnCollation(col) || tableCollations?.get(bareName.toLowerCase()) || 'BINARY',
		);
		// THEN inverse-rename the emitted name to its old (actual-catalog) form.
		const oldName = colRenames.find(r => r.newName.toLowerCase() === bareName.toLowerCase())?.oldName ?? bareName;
		return { name: oldName, collation: effective, direction: col.direction };
	});
	// Reconcile the partial-WHERE predicate: inverse-rewrite EVERY in-diff table
	// rename NEW→OLD first (self-qualifier or a cross-table reference in a
	// subquery alike — mirroring the forward rewriter's all-tables walk), then
	// each renamed column NEW→OLD, over a clone (the rewriters mutate in place;
	// indexStmt backs the recreate DDL). Skip the clone when nothing can match.
	// The column rewrites are seeded with the OLD table name because the
	// qualifier pass has already normalized qualified refs to it (with no own-
	// table rename, OLD == declared, so the seed is unchanged).
	let where = indexStmt.where;
	if (where && (colRenames.length > 0 || tableRenames.length > 0)) {
		const clone = cloneExpr(where);
		const resolveRef = singleSchemaObjectRefResolver(schemaName);
		for (const r of tableRenames) {
			// Inverse: references to the declared NEW name resolve back to its key.
			// Single-schema world: a bare name always resolves back to this schema,
			// so `resolveAfter === resolve` and no qualification ever fires.
			renameTableInAst(clone, {
				oldName: r.newName, newName: r.oldName, schemaName,
				resolve: resolveRef, resolveAfter: resolveRef,
			});
		}
		// The index's OWN table rename retains one special role: seeding the
		// column rewrites with that table's OLD name (matched by the declared/
		// NEW table name, exactly the lookup the call site used to do).
		const ownRename = tableRenames.find(
			r => r.newName.toLowerCase() === indexStmt.table.name.toLowerCase(),
		);
		const seedTableName = ownRename?.oldName ?? indexStmt.table.name;
		for (const r of colRenames) {
			// Row-image mode 'none', mirroring the forward predicate rewrite: a
			// partial-index predicate has no written-row context.
			renameColumnInCheckExpression(clone, seedTableName, r.newName, r.oldName,
				resolveRef, objectRefKey(schemaName, seedTableName), 'none');
		}
		where = clone;
	}
	return createIndexBodyToCanonicalString({ ...indexStmt, columns, where });
}

/**
 * Renders the declared view definition's canonical string with the in-diff
 * renames inverse-applied — each renamed identifier rewritten from its declared
 * NEW name back to the ACTUAL (pre-rename) name the catalog still carries at
 * diff time. The view analogue of {@link reconciledDeclaredBody} (constraints)
 * and {@link declaredIndexCanonicalBody}: comparing this against the actual
 * definition distinguishes a *pure source rename* (matches after reconciliation
 * → no recreate; the rename ops alone converge the view at apply, via the live
 * rename propagation) from a *genuine definition edit* (still differs →
 * drop+recreate). Callers short-circuit the raw-equal compare and call this
 * only on mismatch with renames present.
 *
 * The explicit column list names the VIEW's own output columns — stable
 * identity untouched by source renames — so it passes through unchanged; the
 * body (including its trailing `with defaults (…)` clause) reconciles via
 * {@link inverseRenamedViewParts} with ALL in-diff table renames threaded.
 */
function reconciledDeclaredViewDefinition(
	columns: ReadonlyArray<string> | undefined,
	select: AST.QueryExpr,
	tableRenames: ReadonlyArray<RenameOp>,
	/** Declared (new) table name (lowercased) → that table's column renames. */
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	schemaName: string,
	/** Declared-side column-existence resolver for the seeded defaults-expr rewrites (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
): string {
	const reconciledSelect = inverseRenamedViewParts(select, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn);
	return viewDefinitionToCanonicalString(columns, reconciledSelect);
}

/**
 * Core inverse-rename pass shared by {@link reconciledDeclaredViewDefinition}
 * and {@link declaredViewMatchesModuloRenameArtifacts}: clones the declared
 * select and `insert defaults` clause (the rewriters mutate in place; the
 * declared stmt backs the declared-schema store / recreate DDL) and rewrites the
 * in-diff renames NEW→OLD.
 *
 * Reconciled body: inverse table renames over the select clone for ALL threaded
 * renames FIRST — so both a direct FROM reference and a cross-table reference in
 * a subquery normalize to OLD names — THEN each renamed table's column renames
 * NEW→OLD, seeded with that table's OLD name (qualifiers are pre-normalized to
 * OLD by the table pass; with no own-table rename the seed is the DECLARED name,
 * which is also its old one).
 * Sequential inverse application is order-independent: `resolveRenames` makes
 * chains/swaps unrepresentable, so no inverse output (oldName) can match another
 * inverse input (newName).
 *
 * The trailing `with defaults (…)` clause now rides inside `select`
 * ({@link AST.SelectStmt.defaults}), so the scope-aware body walks descend it
 * directly: each entry's `expr` inverse-renames in the select's FROM scope frame
 * and each entry's `column` target rides the same synthetic-probe rewrite as a
 * `with inverse` target, so the body reconciliation here covers the defaults for
 * free. The `resolveDeclaredColumn` resolver is threaded into that body walk so
 * an unqualified ref inside a defaults-expr subquery that binds a like-named
 * column on its own FROM is NOT false-captured by the enclosing FROM seed
 * (declared-side parity with the forward live-lookup walk; see `computeSchemaDiff`).
 */
function inverseRenamedViewParts(
	select: AST.QueryExpr,
	tableRenames: ReadonlyArray<RenameOp>,
	/** Declared (new) table name (lowercased) → that table's column renames. */
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	schemaName: string,
	/** Declared-side column-existence resolver for the scope-aware body walk (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
): AST.QueryExpr {
	const selectClone = cloneQueryExpr(select);
	const resolveRef = singleSchemaObjectRefResolver(schemaName);
	for (const r of tableRenames) {
		// Single-schema world: a bare name always resolves back to this schema,
		// so `resolveAfter === resolve` and no CATALOG qualification ever fires
		// here (a CTE-shadow qualification still can — see `renameTableInAst` —
		// which is fine: the declared body needs the same spelling to mean the
		// real table, and `absorbRenameArtifacts` drops it when the actual side
		// is bare).
		//
		// NOTE: the FORWARD live rename can leave spellings in a stored body that
		// a single-schema declared form has no counterpart for, and BOTH arms of
		// its post-condition are reachable without a second schema in the diff:
		//   - the REWRITTEN reference can gain an ALIAS (`from t` → `from t2 as t`
		//     when a sibling/CTE already exposes `t2`) and, in the CTE case, a
		//     schema qualifier equal to this diff's own schema;
		//   - an UNTOUCHED reference can gain a PIN qualifier naming a LATER
		//     schema on the body's home path (`from k` → `from main.k` after
		//     `alter table temp.other rename to k`), with no rename in the
		//     re-diff at all.
		// This walk deliberately stays single-schema for resolution; the artifact
		// gap is closed at COMPARE time instead — callers run
		// `absorbRenameArtifacts` over the clone this pass returns (or over a
		// plain clone when no renames are in play) before the canonical-string /
		// hash compare, normalizing the declared side toward the actual spelling
		// exactly where the two are equivalent. Recreate DDL never absorbs: it
		// stays as-authored.
		renameTableInAst(selectClone, {
			oldName: r.newName, newName: r.oldName, schemaName,
			resolve: resolveRef, resolveAfter: resolveRef,
		});
	}
	for (const [declaredTableName, colRenames] of columnRenamesByTable) {
		const ownRename = tableRenames.find(r => r.newName.toLowerCase() === declaredTableName);
		const seedTableName = ownRename?.oldName ?? declaredTableName;
		for (const r of colRenames) {
			// 'none', mirroring the forward view-body walk: a view body is a
			// relation with no written row.
			renameColumnInAst(selectClone, seedTableName, r.newName, r.oldName,
				resolveRef, objectRefKey(schemaName, seedTableName), 'none', resolveDeclaredColumn);
		}
	}
	return selectClone;
}

/** A plain AST node object (arrays and non-plain prototypes excluded). */
function isPlainAstObject(v: unknown): v is Record<string, unknown> {
	if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

/**
 * Compare-time normalization of the spellings the LIVE rename propagation can
 * write into a stored body that a declared (single-schema) body has no
 * counterpart for — see `renameTableInAst`'s post-condition:
 *
 * - an engine-authored SCHEMA QUALIFIER pinning what a reference resolved to
 *   before a rename created a capturing name (`from k` → `from main.k`), and
 * - an engine-authored FROM ALIAS pinning the qualifier a renamed source used
 *   to expose (`from t` → `from t2 as t`).
 *
 * Walks the declared body (already a throwaway clone — the inverse pass's) and
 * the actual live body in structural lockstep and rewrites the DECLARED side
 * toward the actual spelling exactly where the two are equivalent:
 *
 * - copies an actual-side schema qualifier onto an unqualified declared
 *   reference (accept the engine pin);
 * - drops a declared-side qualifier equal to the diff's own schema when the
 *   actual side is bare (in the single-schema declared world `main.t` and `t`
 *   spell the same object — the declared form a CTE-collision body must use);
 * - drops a declared-side FROM alias equal to the source's own bare name when
 *   the actual side carries none (`from t as t` ≡ `from t`, the shape the
 *   inverse table pass leaves behind when it un-renames an aliased source).
 *
 * Sound because every caller string- or hash-compares the full canonical
 * render afterwards: a rewrite at a genuinely-edited site cannot manufacture
 * equality (every other byte still has to match), it only stops an artifact
 * from masking it. Applied ONLY to compares, never to recreate DDL renders.
 *
 * NOTE: accepted tradeoff — a declared body that merely UN-qualifies a
 * reference the live side carries qualified reads as unchanged, so apply
 * preserves the live pin (the rename series' invariant: an unedited body keeps
 * meaning what it meant). A metadata-free compare cannot distinguish that edit
 * from the engine's own pin; an author who wants the re-bound meaning says so
 * with an explicit qualifier (`temp.k`), which drifts and recreates. Revisit
 * only if pins ever gain durable provenance metadata.
 */
function absorbRenameArtifacts(declared: unknown, actual: unknown, schemaName: string): void {
	if (Array.isArray(declared) && Array.isArray(actual)) {
		const n = Math.min(declared.length, actual.length);
		for (let i = 0; i < n; i++) absorbRenameArtifacts(declared[i], actual[i], schemaName);
		return;
	}
	if (!isPlainAstObject(declared) || !isPlainAstObject(actual)) return;
	if (typeof declared.type === 'string' && declared.type === actual.type) {
		// Exactly the sites the forward walk can qualify or alias: a FROM source,
		// a DML target, a schema-qualifiable column reference. Nothing else (e.g.
		// a function name) absorbs, so an author edit elsewhere still drifts.
		if (declared.type === 'table') {
			const d = declared as unknown as AST.TableSource;
			const a = actual as unknown as AST.TableSource;
			reconcileSchemaQualifier(d.table, a.table, schemaName);
			if (d.alias !== undefined && a.alias === undefined && d.alias.toLowerCase() === d.table.name.toLowerCase()) {
				d.alias = undefined;
			}
		} else if (declared.type === 'insert' || declared.type === 'update' || declared.type === 'delete') {
			const d = declared as unknown as { table?: AST.IdentifierExpr };
			const a = actual as unknown as { table?: AST.IdentifierExpr };
			if (d.table && a.table) reconcileSchemaQualifier(d.table, a.table, schemaName);
		} else if (declared.type === 'column') {
			reconcileSchemaQualifier(declared as unknown as AST.ColumnExpr, actual as unknown as AST.ColumnExpr, schemaName);
		}
	}
	for (const key of Object.keys(declared)) {
		if (key in actual) absorbRenameArtifacts(declared[key], actual[key], schemaName);
	}
}

/** The qualifier half of {@link absorbRenameArtifacts}, shared by its three site kinds. */
function reconcileSchemaQualifier(
	declared: { schema?: string },
	actual: { schema?: string },
	schemaName: string,
): void {
	if (declared.schema === undefined && typeof actual.schema === 'string') {
		declared.schema = actual.schema;
	} else if (declared.schema !== undefined && actual.schema === undefined
		&& declared.schema.toLowerCase() === schemaName.toLowerCase()) {
		declared.schema = undefined;
	}
}

/**
 * Whether the declared view definition matches the actual one once in-diff
 * renames are inverse-applied AND the live rename propagation's artifacts are
 * absorbed ({@link absorbRenameArtifacts}). The last-resort compare behind the
 * raw and rename-reconciled ones: it is what lets a body the propagation
 * pinned (`from main.k`) or aliased (`from t2 as t`) re-diff clean against its
 * unedited declared form instead of churning a recreate that would undo the
 * pin. Requires the actual body AST (`CatalogView.select` /
 * `CatalogTable.maintained.select`); without it callers keep the strict answer.
 */
function declaredViewMatchesModuloRenameArtifacts(
	columns: ReadonlyArray<string> | undefined,
	select: AST.QueryExpr,
	actualSelect: AST.QueryExpr,
	matches: (canonical: string) => boolean,
	tableRenames: ReadonlyArray<RenameOp>,
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	schemaName: string,
	resolveDeclaredColumn: ResolveColumnInSource,
): boolean {
	const reconciled = inverseRenamedViewParts(select, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn);
	absorbRenameArtifacts(reconciled, actualSelect, schemaName);
	return matches(viewDefinitionToCanonicalString(columns, reconciled));
}

/**
 * The assertion twin of {@link declaredViewMatchesModuloRenameArtifacts}:
 * whether the declared CHECK body equals the live one once the rename
 * propagation's artifacts are absorbed. Assertions have no in-diff rename
 * reconciliation to compose with, so the absorb runs over a plain clone.
 * Returns `false` when the catalog carries no live AST (strict compare).
 */
function declaredCheckMatchesModuloRenameArtifacts(
	declaredCheck: AST.Expression,
	actual: CatalogAssertion,
	schemaName: string,
): boolean {
	if (actual.check === undefined) return false;
	const clone = cloneExpr(declaredCheck);
	absorbRenameArtifacts(clone, actual.check, schemaName);
	return expressionToString(clone) === actual.definition;
}

/**
 * The body of a declared table constraint, as the body comparison reads it.
 * `definition` is the canonical body fragment (name + tags excluded) compared
 * against the actual catalog's `definition`.
 */
interface DeclaredConstraintBody {
	definition: string;
	/**
	 * The lifted table-level constraint AST `definition` was rendered from. Kept so
	 * the body comparison can build a rename-reconciled body (see
	 * {@link reconciledDeclaredBody}) by inverse-rewriting a renamed identifier back
	 * to its actual (pre-rename) name. MUST NOT be mutated — it backs `ddl` /
	 * `definition`; reconciliation clones before rewriting.
	 */
	bodyAst: AST.TableConstraint;
}

/**
 * A declared user-named table constraint, normalized for lifecycle detection.
 * `ddl` is the full constraint fragment (`constraint <name> check (...)` with
 * tags) consumed by `ALTER TABLE … ADD <fragment>`. Its `definition` is compared
 * against the name-matched actual's to detect a name-unchanged-but-body-changed
 * constraint.
 */
interface DeclaredNamedConstraint extends DeclaredConstraintBody {
	name: string;
	tags?: Readonly<Record<string, SqlValue>>;
	ddl: string;
}

/**
 * A declared CHECK / UNIQUE / FOREIGN KEY with no user-addressable name — none
 * written, or a reserved `_`-prefixed one (the catalog's `unnamedConstraints`
 * side of the same split). Identified by its body alone; see
 * {@link diffUnnamedConstraints}.
 */
interface DeclaredUnnamedConstraint extends DeclaredConstraintBody {
	/** The `_`-prefixed name the declaration wrote, if any. */
	name?: string;
	/** Owning column of a column-level clause — a CHECK there is named `_check_<column>`, as CREATE TABLE names it. */
	column?: string;
}

/**
 * Converts a column-level constraint into the equivalent table-level
 * {@link AST.TableConstraint}, so it can be stringified into an `ADD CONSTRAINT`
 * fragment and diffed (by name, or by body when unnamed) alongside table-level
 * constraints. Returns undefined for constraint kinds that are not
 * lifecycle-managed table constraints (NOT NULL / NULL / DEFAULT / COLLATE /
 * GENERATED / PRIMARY KEY).
 */
function columnConstraintToTableConstraint(columnName: string, cc: AST.ColumnConstraint): AST.TableConstraint | undefined {
	switch (cc.type) {
		case 'check':
			if (!cc.expr) return undefined;
			return { type: 'check', name: cc.name, expr: cc.expr, operations: cc.operations, onConflict: cc.onConflict, tags: cc.tags };
		case 'unique':
			return { type: 'unique', name: cc.name, columns: [{ name: columnName }], onConflict: cc.onConflict, tags: cc.tags };
		case 'foreignKey':
			if (!cc.foreignKey) return undefined;
			return { type: 'foreignKey', name: cc.name, columns: [{ name: columnName }], foreignKey: cc.foreignKey, tags: cc.tags };
		default:
			return undefined;
	}
}

/**
 * Gathers a declared table's CHECK / UNIQUE / FOREIGN KEY constraints — both
 * table-level and column-level — split the way the catalog splits them:
 * *user-named* ones keyed by lowercased name, and the rest (no name, or a
 * reserved `_`-prefixed one) as a list in declaration order. PRIMARY KEY is
 * excluded (handled by `primaryKeyChange`). On a user-name collision the first
 * wins (a duplicate user constraint name is a separate validation concern).
 *
 * A column-level clause on a column `isAddedColumn` reports is skipped: `ADD
 * COLUMN` renders the column's clauses inline (`columnDefToString`), so collecting
 * it here would ADD the constraint a second time. Its user name still claims the
 * table's constraint namespace, so it is reported in `onAddedColumns` (see the
 * `alsoDeclared` argument of {@link resolveRenames}). A TABLE-level constraint over
 * a new column is not carried by `ADD COLUMN` and is collected as usual.
 *
 * `schemaName` is the schema this table is being diffed under (the differ runs
 * per schema — it is the CHILD schema for any FK declared here). It is threaded
 * into the canonical-body render so an FK's explicit own-schema qualifier folds
 * out symmetrically with the actual-catalog side (see
 * {@link constraintBodyToCanonicalString}); a genuine cross-schema parent stays a
 * body-change channel.
 */
function collectDeclaredConstraints(
	declaredTable: AST.DeclaredTable,
	schemaName: string,
	isAddedColumn: (lowerName: string) => boolean,
): { named: Map<string, DeclaredNamedConstraint>; unnamed: DeclaredUnnamedConstraint[]; onAddedColumns: Set<string> } {
	const named = new Map<string, DeclaredNamedConstraint>();
	const unnamed: DeclaredUnnamedConstraint[] = [];
	const onAddedColumns = new Set<string>();
	const add = (tc: AST.TableConstraint, column?: string): void => {
		const definition = constraintBodyToCanonicalString(tc, schemaName);
		if (!isUserConstraintName(tc.name)) {
			unnamed.push({ name: tc.name, column, definition, bodyAst: tc });
			return;
		}
		const lower = tc.name.toLowerCase();
		if (named.has(lower)) return;
		named.set(lower, { name: tc.name, tags: tc.tags, ddl: tableConstraintsToString([tc]), definition, bodyAst: tc });
	};
	for (const c of declaredTable.tableStmt.constraints ?? []) {
		if (c.type !== 'primaryKey') add(c);
	}
	for (const col of declaredTable.tableStmt.columns) {
		const added = isAddedColumn(col.name.toLowerCase());
		for (const cc of col.constraints ?? []) {
			const tc = columnConstraintToTableConstraint(col.name, cc);
			if (!tc) continue;
			if (!added) add(tc, col.name);
			else if (isUserConstraintName(tc.name)) onAddedColumns.add(tc.name.toLowerCase());
		}
	}
	return { named, unnamed, onAddedColumns };
}

/** A user-chosen constraint name — present and not a reserved `_`-prefixed auto name. */
function isUserConstraintName(name: string | undefined): name is string {
	return !!name && !name.startsWith('_');
}

/**
 * Inverse-applies the in-diff column renames to a constraint's column list: maps
 * each `{ name }` entry from its NEW name back to its OLD name (case-insensitive).
 * Used to reconcile a UNIQUE column set / an FK's local (child) column set against
 * the actual catalog body, which still renders the pre-rename names at diff time.
 * Mutates the supplied (already-cloned) array in place.
 */
function inverseRenameConstraintColumns(
	columns: Array<{ name: string; direction?: 'asc' | 'desc' }> | undefined,
	colRenames: ReadonlyArray<ColumnRenameOp>,
): void {
	if (!columns) return;
	for (const col of columns) {
		const lower = col.name.toLowerCase();
		const r = colRenames.find(cr => cr.newName.toLowerCase() === lower);
		if (r) col.name = r.oldName;
	}
}

/**
 * String-list variant of {@link inverseRenameConstraintColumns}: inverse-applies
 * column renames to a bare `string[]` (an FK's referenced PARENT column list,
 * which is `string[]` rather than `{ name }[]`), mapping each entry from its NEW
 * name back to its OLD name (case-insensitive). Used to reconcile an FK whose
 * *parent* table renamed a referenced column — the parent's column renames are
 * threaded in from `computeSchemaDiff`'s pre-pass. Mutates the supplied
 * (already-cloned) array in place; an undefined / elided list is a no-op (so a
 * `references parent` with no column list never synthesizes one).
 */
function inverseRenameStringColumns(
	columns: string[] | undefined,
	colRenames: ReadonlyArray<ColumnRenameOp>,
): void {
	if (!columns) return;
	for (let i = 0; i < columns.length; i++) {
		const lower = columns[i].toLowerCase();
		const r = colRenames.find(cr => cr.newName.toLowerCase() === lower);
		if (r) columns[i] = r.oldName;
	}
}

/**
 * Renders the declared constraint's canonical body with the in-diff renames
 * inverse-applied — i.e. each renamed identifier rewritten from its NEW name
 * back to the ACTUAL (pre-rename) name the catalog still carries at diff time.
 * Comparing this against `actual.definition` lets the body-change detector
 * distinguish a *pure rename* (bodies match after reconciliation → no churn) from
 * a *genuine body edit* (still differ → drop+recreate). A body edit layered on a
 * rename survives the reconciliation, so the existing rename-vs-body precedence is
 * preserved.
 *
 * Reconciles only what each kind needs (surgical clone, never the whole tree):
 *   - CHECK:  inverse table renames on ALL in-diff renamed tables FIRST —
 *             mirroring the forward path (`rewriteTableForTableRename` walks
 *             every table's CHECKs), so both a qualified self-reference and a
 *             cross-table reference inside a subquery reconcile — then inverse
 *             column renames, in two passes mirroring the forward
 *             `rewriteTableForColumnRename` branch split: the OWNING table's
 *             renames via the seeded CHECK rewriter (OLD-table seed — correct
 *             unconditionally, since qualifiers are pre-normalized to OLD by
 *             the qualifier pass — plus the declared-side scope resolver, so
 *             an unqualified inner-subquery ref binding to a like-named column
 *             on its own FROM source is not falsely captured by the seed),
 *             then OTHER tables' renames via the plain scope-aware walk (no
 *             seed, no resolver — exactly the forward non-owning branch).
 *             Within each pass, sequential inverse application is
 *             order-independent: `resolveRenames` makes rename chains/swaps
 *             unrepresentable, so no inverse output (oldName) can match
 *             another inverse input (newName). BETWEEN the passes order
 *             matters — owning first (see the cross-table loop's comment).
 *   - UNIQUE: inverse column renames on the column list.
 *   - FK:     inverse column renames on the LOCAL (child) column list, inverse
 *             column renames on the referenced PARENT column list (via the parent
 *             table's column renames, keyed by the declared parent name in
 *             `columnRenamesByTable`), AND inverse table renames on the referenced
 *             parent `foreignKey.table`. A parent-table rename and a parent-column
 *             rename in the same diff reconcile together: look up the parent's
 *             column renames by the *new* parent name first, then rewrite the
 *             table name back to its old form.
 */
function reconciledDeclaredBody(
	d: DeclaredConstraintBody,
	colRenames: ReadonlyArray<ColumnRenameOp>,
	tableRenames: ReadonlyArray<RenameOp>,
	tableName: string,
	schemaName: string,
	/** Declared (new) table name (lowercased) → that table's column renames; for the FK parent-column reconcile. */
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	/** Declared-side column-existence resolver for the seeded CHECK rewrites (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
	/** The declared table's mutation-context variables (`contextVariableNames`): a CHECK's read of one is no column or table reference. */
	contextVariables: ReadonlySet<string>,
): string {
	const tc = d.bodyAst;
	switch (tc.type) {
		case 'check': {
			if (!tc.expr) return d.definition;
			// cloneExpr: the rewriters mutate in place; bodyAst backs ddl/definition.
			const clone: AST.TableConstraint = { ...tc, expr: cloneExpr(tc.expr) };
			const resolveRef = singleSchemaObjectRefResolver(schemaName);
			// Qualifiers first: any qualified reference in the declared CHECK carries
			// a NEW table name (a self-reference after the owning table's rename, or a
			// cross-table reference inside a subquery after THAT table's rename);
			// inverse-rewrite every in-diff rename to its OLD name so the body matches
			// the actual catalog and the OLD-seeded column rewrites below see the
			// owning table's OLD qualifier. Sequential in-place application is safe:
			// `resolveRenames` makes chains and swaps unrepresentable (every newName is
			// absent from the actual catalog while every oldName is present), so no
			// rename's inverse output can match another's inverse input — order is
			// immaterial and equivalent to simultaneous substitution.
			for (const r of tableRenames) {
				// rowImageContext, matching the forward propagation's CHECK arm: a bare
				// `new.` / `old.` in a CHECK names the row image, so the inverse
				// reconcile must leave it alone exactly as the forward rewrite does —
				// otherwise a table renamed to/from `new` would churn the constraint.
				// Single-schema world: a bare name always resolves back to this schema,
				// so `resolveAfter === resolve` and no qualification ever fires.
				renameTableInAst(clone.expr!, {
					oldName: r.newName, newName: r.oldName, schemaName,
					resolve: resolveRef, resolveAfter: resolveRef,
				}, { rowImageContext: { contextVariables } });
			}
			const ownKey = objectRefKey(schemaName, tableName);
			for (const r of colRenames) {
				// The forward RENAME COLUMN leaves a bare read of a mutation-context variable
				// alone, so no live body renames into a declared bare read of the column when
				// its OLD name is a variable: there the bare old name reads the variable. The
				// inverse would still spell it that way and falsely match the live body.
				if (contextVariables.has(r.oldName.toLowerCase())
					&& checkReadsColumnBare(clone.expr!, tableName, r.newName, resolveRef, ownKey, contextVariables, resolveDeclaredColumn)) {
					return d.definition;
				}
				// Inverse: rewrite the declared NEW column name back to its OLD name.
				// The declared-side resolver keeps the seeded walk scope-aware — an
				// unqualified ref inside a subquery whose own FROM source exposes the
				// NEW name (in the declared world) binds there, not to the owning
				// seed, so it is NOT inverse-rewritten — mirroring the forward seeded
				// call in `rewriteTableForColumnRename` (owning-table branch). Row-image
				// mode 'own' mirrors that branch too: this CHECK's `new.`/`old.` names
				// the owning table's row image, so an owning-column inverse follows it.
				renameColumnInCheckExpression(clone.expr!, tableName, r.newName, r.oldName,
					resolveRef, ownKey, { kind: 'own', contextVariables }, resolveDeclaredColumn);
			}
			// Cross-table column renames: a subquery in this CHECK may reference
			// ANOTHER table whose column was renamed in this same diff; the forward
			// propagation rewrites those refs via the plain scope-aware walk (no seed
			// frame, no resolver — `rewriteTableForColumnRename`'s non-owning branch),
			// so the inverse uses the same walker: an unqualified ref only rewrites
			// when the renamed table sits in an enclosing FROM frame, which is exactly
			// right for subquery references. The map key is the DECLARED (new) table
			// name; the qualifier pass above already rewrote the clone's references to
			// OLD names, so map the walk's table seed back. The owning table's entry
			// is skipped — its renames are `colRenames`, handled by the seeded loop
			// above (`tableName` is the ACTUAL/old owning name, so the comparison
			// holds even when the owning table was itself renamed). ORDER MATTERS:
			// owning-seeded inverse FIRST. With the reverse order, a compound diff
			// (owning `qty→cap` + referenced `lim.cap→capacity`) has this loop turn
			// the inner `capacity` back into `cap`, which the owning inverse then
			// falsely captures; owning-first leaves the inner ref spelled `capacity`
			// (no match) until this loop fixes it.
			for (const [declaredTableName, renames] of columnRenamesByTable) {
				const ownRename = tableRenames.find(r => r.newName.toLowerCase() === declaredTableName);
				const seedTableName = ownRename?.oldName ?? declaredTableName;
				if (seedTableName.toLowerCase() === tableName.toLowerCase()) continue;
				for (const r of renames) {
					// 'foreign', mirroring the forward non-owning branch: this CHECK is
					// written-row context of the OWNING table, so a bare `new.`/`old.`
					// here is not a reference to the cross-renamed table.
					renameColumnInAst(clone.expr!, seedTableName, r.newName, r.oldName,
						resolveRef, objectRefKey(schemaName, seedTableName), { kind: 'foreign', contextVariables });
				}
			}
			return constraintBodyToCanonicalString(clone);
		}
		case 'unique': {
			const clone: AST.TableConstraint = { ...tc, columns: tc.columns?.map(c => ({ ...c })) };
			inverseRenameConstraintColumns(clone.columns, colRenames);
			return constraintBodyToCanonicalString(clone);
		}
		case 'foreignKey': {
			const clone: AST.TableConstraint = {
				...tc,
				columns: tc.columns?.map(c => ({ ...c })),
				foreignKey: tc.foreignKey
					? { ...tc.foreignKey, columns: tc.foreignKey.columns ? [...tc.foreignKey.columns] : undefined }
					: tc.foreignKey,
			};
			// Local (child) columns live on THIS table → inverse column rename.
			inverseRenameConstraintColumns(clone.columns, colRenames);
			if (clone.foreignKey) {
				// Referenced PARENT columns → inverse column rename via the parent
				// table's renames, looked up by the DECLARED (new) parent name —
				// BEFORE the table inverse-rename below rewrites that name to its old
				// form. Absent from the map (e.g. a freshly created parent) ⇒ no-op.
				const parentLower = clone.foreignKey.table.toLowerCase();
				const parentColRenames = columnRenamesByTable.get(parentLower);
				if (parentColRenames) inverseRenameStringColumns(clone.foreignKey.columns, parentColRenames);
				// Parent table reference → inverse table rename (newTable → oldTable).
				// The parent SCHEMA is NOT a rename channel (renames are within-schema),
				// so `foreignKey.schema` rides the clone untouched; the canonical render
				// folds an own-schema qualifier out against `schemaName` (the child schema).
				const tr = tableRenames.find(r => r.newName.toLowerCase() === parentLower);
				if (tr) clone.foreignKey = { ...clone.foreignKey, table: tr.oldName };
			}
			return constraintBodyToCanonicalString(clone, schemaName);
		}
		default:
			return d.definition;
	}
}

type CatalogUnnamedConstraint = CatalogTable['unnamedConstraints'][number];

interface UnnamedConstraintDiffContext {
	/** Declared (post-rename) table name — spelled into minted FK names, as CREATE TABLE spells them. */
	tableName: string;
	/** Schema the table is diffed under, for messages. */
	schemaName: string;
	/** A declared body as the actual catalog spells it: the in-diff renames inverse-applied (identity without renames). */
	reconcile: (d: DeclaredUnnamedConstraint) => string;
	/** Lowercased names of the declared user-named constraints — all present once the named lifecycle has run. */
	declaredNames: readonly string[];
	/** Names the named lifecycle drops (before any ADD), freeing them for a mint. */
	namedDrops: readonly string[];
	/** Declared names of the columns this diff adds. */
	addedColumns: readonly string[];
	/** Lowercased names of the columns this diff drops. */
	droppedColumns: ReadonlySet<string>;
}

/**
 * Constraint lifecycle for CHECK / UNIQUE / FOREIGN KEY constraints with no
 * user-addressable name (see `CatalogTable.unnamedConstraints`). With no name to
 * key on, identity is the canonical body: declared and actual are matched as a
 * multiset — each declared constraint consumes one actual with the same
 * (rename-reconciled) body, so two identical unnamed CHECKs are two entries.
 *
 *   - declared, unmatched → ADD under a minted reserved name (see
 *     {@link mintUnnamedConstraintName}), so the result is unnamed-class on the
 *     next diff and droppable by name;
 *   - actual, unmatched   → DROP by its stored auto-name. Every engine path stores
 *     an unnamed constraint under one (CREATE TABLE, rehydrate and every ALTER
 *     mint it), so a constraint stored with NO name only comes from a module that
 *     builds its `TableSchema` by hand. No statement removes such a one: skipped
 *     when a dropped column takes it along (DROP COLUMN prunes a UNIQUE / FK over
 *     the column), otherwise refused here — the alternative is the silent no-op
 *     that leaves an upgraded database enforcing a rule a fresh one does not.
 *
 * NOTE: tags on an unnamed constraint are not diffed — the declaration carries no
 * name to key a tag edit on. A tag-only edit to an unnamed constraint is a no-op;
 * name the constraint to manage its tags.
 */
function diffUnnamedConstraints(
	declared: ReadonlyArray<DeclaredUnnamedConstraint>,
	actualTable: CatalogTable,
	ctx: UnnamedConstraintDiffContext,
): { adds: string[]; drops: string[] } {
	const unmatchedActual = [...(actualTable.unnamedConstraints ?? [])];
	const unmatchedDeclared: DeclaredUnnamedConstraint[] = [];
	for (const d of declared) {
		const body = ctx.reconcile(d);
		// Among same-body actuals, keep the one with no stored name: of a pair, it is
		// the one no DROP can reach, so leaving the other unmatched stays droppable.
		let at = unmatchedActual.findIndex(a => a.definition === body && a.name === undefined);
		if (at < 0) at = unmatchedActual.findIndex(a => a.definition === body);
		if (at >= 0) unmatchedActual.splice(at, 1);
		else unmatchedDeclared.push(d);
	}

	const drops: string[] = [];
	const undroppable: CatalogUnnamedConstraint[] = [];
	for (const a of unmatchedActual) {
		if (a.name !== undefined) drops.push(a.name);
		else if (!prunedByColumnDrop(a, ctx.droppedColumns)) undroppable.push(a);
	}
	// Unreachable for an engine-built table (see above); kept while the schema types still
	// permit a nameless constraint (backlog: debt-constraint-schema-name-required).
	if (undroppable.length > 0) {
		throw new QuereusError(
			`Cannot drop unnamed constraint ${undroppable.map(a => `'${a.definition}'`).join(', ')} from table '${ctx.schemaName}.${actualTable.name}': `
				+ `it is no longer declared, but it was created without a name, so no statement can drop it. `
				+ `Keep declaring it, or rebuild the table; name constraints (constraint <name> …) to keep them droppable.`,
			StatusCode.ERROR,
		);
	}

	const taken = constraintNamesAtAddTime(actualTable, ctx, drops);
	const checkOrdinal = countActualChecks(actualTable);
	const adds = unmatchedDeclared.map(d =>
		tableConstraintsToString([{ ...d.bodyAst, name: mintUnnamedConstraintName(d, ctx.tableName, checkOrdinal, taken) }]));
	return { adds, drops };
}

/** True when DROP COLUMN removes `a` on its own: it prunes a UNIQUE / FK over a dropped column (a CHECK instead blocks the drop). */
function prunedByColumnDrop(a: CatalogUnnamedConstraint, droppedColumns: ReadonlySet<string>): boolean {
	return a.kind !== 'check' && (a.bodyAst?.columns ?? []).some(c => droppedColumns.has(c.name.toLowerCase()));
}

/** CHECKs on the actual table — where an unnamed table-level CHECK's `_check_<n>` ordinal starts. */
function countActualChecks(actualTable: CatalogTable): number {
	return (actualTable.namedConstraints ?? []).filter(c => c.bodyAst?.type === 'check').length
		+ (actualTable.unnamedConstraints ?? []).filter(c => c.kind === 'check').length;
}

/**
 * The lowercased constraint names a minted name must avoid at the point the
 * `ADD CONSTRAINT` steps run (after every DROP / RENAME CONSTRAINT and ADD COLUMN
 * of the table — see the stage order in `pushTableAlters`): the live names
 * minus the dropped ones, plus every declared user name (each exists by then),
 * plus — over-approximated — what `ADD COLUMN` mints for an inline clause on a new
 * column. A UNIQUE stored with no name at all (only a hand-built module schema — the
 * engine stores every unnamed one as `_uc_<cols>`) contributes its derived
 * backing-structure name instead: a UNIQUE added under that name would collide with it.
 *
 * NOTE: that derived name uses the PRE-rename column names, but a RENAME COLUMN in the
 * same diff moves a nameless UNIQUE's structure to `_uc_<new cols>` before the ADDs run.
 * A mint can only hit the moved name through a `_`-joined spelling clash, and the engine
 * refuses that ADD loudly; the arm goes away with the nameless state
 * (debt-constraint-schema-name-required).
 */
function constraintNamesAtAddTime(actualTable: CatalogTable, ctx: UnnamedConstraintDiffContext, unnamedDrops: readonly string[]): Set<string> {
	const taken = new Set<string>();
	for (const c of actualTable.namedConstraints ?? []) taken.add(c.name.toLowerCase());
	for (const c of actualTable.unnamedConstraints ?? []) {
		if (c.name !== undefined) taken.add(c.name.toLowerCase());
		else if (c.kind === 'unique') taken.add(uniqueBackingName(c.bodyAst?.columns ?? []).toLowerCase());
	}
	for (const name of [...ctx.namedDrops, ...unnamedDrops]) taken.delete(name.toLowerCase());
	for (const name of ctx.declaredNames) taken.add(name);
	for (const col of ctx.addedColumns) {
		taken.add(`_check_${col}`.toLowerCase());
		taken.add(`_fk_${ctx.tableName}_${col}`.toLowerCase());
		taken.add(uniqueBackingName([{ name: col }]).toLowerCase());
	}
	return taken;
}

/** The structure name an unnamed UNIQUE over `columns` is backed by. */
function uniqueBackingName(columns: ReadonlyArray<{ name: string }>): string {
	return implicitIndexNameForColumns(undefined, columns.map(c => c.name));
}

/**
 * The reserved `_`-prefixed name an unnamed constraint is ADDed under — reserved so
 * the result stays in the unnamed class (body-matched, stable on re-diff), named so
 * it can be dropped and its ADD undone. Each is the engine's own mint for the
 * declaration's shape, so a fresh CREATE and an upgrade name it alike:
 *   - the `_`-name the declaration wrote, if any (disambiguated `_<N>`);
 *   - column-level CHECK → `_check_<column>` (disambiguated `_<N>`);
 *   - table-level CHECK  → `_check_<n>`, `n` from the table's CHECK count, bumped
 *     until free (`mintTableCheckConstraintName`; each mint registers in `taken`,
 *     so the next one bumps past it);
 *   - FOREIGN KEY → `_fk_<table>_<cols>`, UNIQUE → `_uc_<cols>` (the shared mints).
 * Every one is disambiguated against — and registered into — `taken`.
 */
function mintUnnamedConstraintName(d: DeclaredUnnamedConstraint, tableName: string, checkOrdinal: number, taken: Set<string>): string {
	const tc = d.bodyAst;
	if (d.name !== undefined) return disambiguateAutoConstraintName(d.name, taken);
	const columnNames = (tc.columns ?? []).map(c => c.name);
	switch (tc.type) {
		case 'check':
			return d.column === undefined
				? mintTableCheckConstraintName(checkOrdinal, taken)
				: disambiguateAutoConstraintName(`_check_${d.column}`, taken);
		case 'foreignKey':
			return mintForeignKeyConstraintName(tableName, columnNames, taken);
		default:
			return mintUniqueConstraintName(columnNames, taken);
	}
}

/**
 * Resolves a declared table's column renames against its matched actual catalog
 * table — the map-building + {@link resolveRenames} step shared by both the
 * `computeSchemaDiff` pre-pass (which keeps only `.renames`, keyed by declared
 * table name, so the FK branch of {@link reconciledDeclaredBody} can inverse-
 * rename a parent's referenced column cross-table) and {@link computeTableAlterDiff}
 * (which uses the full `{ renames, pairs, consumedActuals }` for add/drop/alter).
 * The current table's renames are therefore resolved twice per diff — once in the
 * pre-pass and once in its own alter-diff. Accepted: `resolveRenames` over a
 * table's columns is O(columns) with no I/O, and threading the full result through
 * the loop for a micro-optimization would widen the blast radius.
 */
function resolveColumnRenames(
	declaredTable: AST.DeclaredTable,
	actualTable: CatalogTable,
	policy: RenamePolicy,
): { renames: RenameOp[]; pairs: Map<string, CatalogTable['columns'][number]>; consumedActuals: Set<string> } {
	const declaredColumns = new Map<string, AST.ColumnDef>();
	for (const col of declaredTable.tableStmt.columns) {
		declaredColumns.set(col.name.toLowerCase(), col);
	}
	const actualColumns = new Map<string, CatalogTable['columns'][number]>();
	for (const col of actualTable.columns) {
		actualColumns.set(col.name.toLowerCase(), col);
	}
	return resolveRenames<AST.ColumnDef, CatalogTable['columns'][number]>({
		kind: 'constraint', // unused for ColumnRenameOp; kind only flows into RenameOp not surfaced here
		noun: 'column',
		ownerTable: actualTable.name,
		declared: declaredColumns,
		actual: actualColumns,
		getDeclaredName: d => d.name,
		getActualName: a => a.name,
		getDeclaredTags: d => d.tags,
		getActualTags: a => a.tags,
		policy,
	});
}

function computeTableAlterDiff(
	declaredTable: AST.DeclaredTable,
	actualTable: CatalogTable,
	policy: RenamePolicy,
	/** Table renames detected in this same diff (used to reconcile FK parent-table refs). */
	tableRenames: ReadonlyArray<RenameOp>,
	/** Schema name — the default schema for the CHECK column-rename rewriter. */
	schemaName: string,
	/**
	 * Declared (new) table name (lowercased) → that table's column renames, for the
	 * cross-table FK referenced-parent-column reconcile in {@link reconciledDeclaredBody}.
	 */
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	/** Declared (new) table name (lowercased) → its declared columns (lowercased) that already exist. */
	existingColumnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
	/** Declared-side column-existence resolver for the scope-aware CHECK reconcile (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
	/** Session `default_collation`, which an added column with no COLLATE gets. */
	defaultCollation: string,
	/** This table's {@link resolveDeclaredCollations}. */
	declaredCollations: DeclaredCollations,
): TableAlterDiff {
	const diff: TableAlterDiff = {
		// Default to actual's name; caller may override to declared name when this is a rename target.
		tableName: actualTable.name,
		columnsToAdd: [],
		columnsToDrop: [],
		columnsToAlter: [],
		columnsToRename: [],
	};

	const declaredMaintained = declaredTable.tableStmt.maintained;
	const liveMaintained = actualTable.maintained;

	// MV-sugar / implicit maintained form: the body owns the shape, so the differ
	// stays PLAN-FREE — it never derives or compares this table's columns /
	// constraints / PK. A genuine shape mismatch surfaces at apply's attach shape
	// check (the sited, authoritative check), not here. Only table tags and the
	// derivation transition matter. (The declared-shape table form carries columns
	// and falls through to the full comparison below.)
	if (declaredMaintained && declaredTable.tableStmt.columns.length === 0) {
		if (tagsDrifted(declaredTable.tableStmt.tags, actualTable.tags)) {
			diff.tableTagsChange = desiredTagSet(declaredTable.tableStmt.tags);
		}
		applyMaintainedTransition(diff, declaredMaintained, liveMaintained, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn);
		markMaintainedTagRoute(diff, liveMaintained);
		return diff;
	}

	// Detect column renames first so subsequent add/drop/alter operate on the
	// post-rename column set.
	const colRenames = resolveColumnRenames(declaredTable, actualTable, policy);
	for (const r of colRenames.renames) {
		diff.columnsToRename.push({ oldName: r.oldName, newName: r.newName });
	}

	// Find columns to add (store full column definition for DDL generation).
	// Emit an EXPLICIT resolved COLLATE when the declared column omits one and the
	// session `default_collation` resolves to a non-BINARY collation for its type
	// (see {@link withResolvedAddColumnCollation}) — keeps the migration both
	// self-contained (lands the same collation under any executing session default)
	// and idempotent (matches the catalog column the engine's ADD COLUMN now creates).
	const addedColumnDefs = declaredTable.tableStmt.columns.filter(c => !colRenames.pairs.has(c.name.toLowerCase()));
	for (const col of addedColumnDefs) {
		diff.columnsToAdd.push(columnDefToString(withResolvedAddColumnCollation(col, defaultCollation)));
	}

	// Find columns to drop (skip those consumed by a rename)
	const declaredColumnNames = new Set(declaredTable.tableStmt.columns.map(c => c.name.toLowerCase()));
	for (const col of actualTable.columns) {
		const ln = col.name.toLowerCase();
		if (colRenames.consumedActuals.has(ln)) continue;
		if (!declaredColumnNames.has(ln)) {
			diff.columnsToDrop.push(col.name);
		}
	}

	// Detect attribute changes for surviving columns (matched declared/actual pair)
	for (const col of declaredTable.tableStmt.columns) {
		const matched = colRenames.pairs.get(col.name.toLowerCase());
		if (!matched) continue;
		const change = computeColumnAttributeChange(col, matched, declaredCollations.get(col.name.toLowerCase())!);
		if (change) {
			diff.columnsToAlter.push(change);
		}
	}

	const declaredContextVariables = contextVariableNames(declaredTable.tableStmt.contextDefinitions);
	recordCrossTableReads(diff, addedColumnDefs, declaredContextVariables, actualTable, tableRenames, schemaName, existingColumnsByTable);

	// Apply require-hint to columns within this table
	if (policy === 'require-hint') {
		enforceRequireHint(`column (${actualTable.name})`, diff.columnsToAdd.length, diff.columnsToDrop.length);
	}

	// Constraint lifecycle (CHECK / UNIQUE / FOREIGN KEY) by name: rename / drop /
	// add. We gather declared *user-named* constraints from BOTH the table-level
	// `constraints` list AND column-level constraints carrying an explicit name
	// (e.g. `qty int constraint chk_qty check (qty > 0)`) — the actual catalog's
	// `namedConstraints` already merges both. PRIMARY KEY constraints are excluded
	// (PK changes flow through `primaryKeyChange`). Unnamed and auto-prefixed (`_`)
	// ones are matched by body instead, after the named lifecycle below (see
	// `diffUnnamedConstraints`), mirroring the catalog's named / unnamed split.
	const declaredConstraints = collectDeclaredConstraints(declaredTable, schemaName, lower => !colRenames.pairs.has(lower));
	const declaredNamedConstraints = declaredConstraints.named;
	const actualNamedConstraints = new Map<string, CatalogTable['namedConstraints'][number]>();
	for (const c of actualTable.namedConstraints ?? []) {
		actualNamedConstraints.set(c.name.toLowerCase(), c);
	}
	const constraintRenames = resolveRenames<DeclaredNamedConstraint, CatalogTable['namedConstraints'][number]>({
		kind: 'constraint',
		ownerTable: actualTable.name,
		declared: declaredNamedConstraints,
		alsoDeclared: declaredConstraints.onAddedColumns,
		actual: actualNamedConstraints,
		getDeclaredName: d => d.name,
		getActualName: a => a.name,
		getDeclaredTags: d => d.tags,
		getActualTags: a => a.tags,
		policy,
	});
	// Adds / drops / body-change recreates. A declared constraint is matched (by
	// name or by rename hint) to at most one actual via `constraintRenames.pairs`:
	//   - no match           → create (ADD declared fragment)
	//   - match, same body    → no-op here (rename, if any, handled below; tags below)
	//   - match, body changed → drop the old + add the declared (drop+recreate); a
	//                           constraint body change has no in-place "redefine"
	//                           primitive, and re-creation re-validates existing rows
	//                           against the new rule.
	// Precedence: when a constraint was rename-matched AND its body changed, prefer
	// the drop+recreate (under the declared name/def) and SUPPRESS the RENAME — one
	// coherent op, and the new body must re-validate regardless.
	const constraintsToAdd: string[] = [];
	const constraintsToDrop: string[] = [];
	const renamesSuppressedByBodyChange = new Set<string>(); // declared lower-names
	const bodyChangedNames = new Set<string>();              // declared lower-names recreated
	// Counts that feed the `require-hint` guard: only a PURE create + PURE drop
	// (the unhinted-rename shape) trips it. A same-constraint body-change drop+add
	// is a deliberate recreate, not an ambiguous rename, so it is excluded here.
	let pureCreateCount = 0;
	let pureDropCount = 0;

	for (const [lower, d] of declaredNamedConstraints) {
		const matchedActual = constraintRenames.pairs.get(lower);
		if (!matchedActual) {
			constraintsToAdd.push(d.ddl); // create (name- or rename-unmatched)
			pureCreateCount++;
			continue;
		}
		// Body comparison. The actual side (`matchedActual.definition`) renders the
		// PRE-rename identifier names (a column/parent-table rename has not landed at
		// diff time); the declared side uses the NEW names. So a string mismatch that
		// is purely a renamed identifier — already emitted as a rename in this same
		// diff — must NOT churn a drop+recreate. Short-circuit the common no-rename
		// case (raw strings equal) first; only then reconcile the declared body back
		// to the old names and re-compare. A genuine body edit still differs after
		// reconciliation, so the drop+recreate (and its rename-suppression) is kept.
		if (
			d.definition !== matchedActual.definition &&
			reconciledDeclaredBody(d, diff.columnsToRename, tableRenames, actualTable.name, schemaName, columnRenamesByTable, resolveDeclaredColumn, declaredContextVariables) !== matchedActual.definition
		) {
			constraintsToDrop.push(matchedActual.name); // drop old
			constraintsToAdd.push(d.ddl);               // add new (declared name + tags)
			bodyChangedNames.add(lower);
			if (matchedActual.name.toLowerCase() !== lower) renamesSuppressedByBodyChange.add(lower);
		}
	}

	// Renames, minus any subsumed by a same-constraint body change.
	const effectiveConstraintRenames = constraintRenames.renames.filter(
		r => !renamesSuppressedByBodyChange.has(r.newName.toLowerCase()),
	);
	if (effectiveConstraintRenames.length > 0) {
		diff.constraintsToRename = effectiveConstraintRenames.map(r => ({ oldName: r.oldName, newName: r.newName }));
	}

	// Drops: actual constraint neither declared nor consumed by a rename → DROP.
	// (A rename-consumed actual whose body also changed was already dropped above;
	// it stays in `consumedActuals`, so it is skipped here — no double drop.)
	for (const [lower, a] of actualNamedConstraints) {
		if (constraintRenames.consumedActuals.has(lower)) continue;
		if (!declaredNamedConstraints.has(lower)) {
			constraintsToDrop.push(a.name);
			pureDropCount++;
		}
	}

	// Unnamed constraints are not rename candidates, so they stay out of the
	// require-hint counts.
	const unnamed = diffUnnamedConstraints(declaredConstraints.unnamed, actualTable, {
		tableName: declaredTable.tableStmt.table.name,
		schemaName,
		reconcile: d => reconciledDeclaredBody(d, diff.columnsToRename, tableRenames, actualTable.name, schemaName, columnRenamesByTable, resolveDeclaredColumn, declaredContextVariables),
		declaredNames: [...declaredNamedConstraints.keys()],
		namedDrops: constraintsToDrop,
		addedColumns: addedColumnDefs.map(c => c.name),
		droppedColumns: new Set(diff.columnsToDrop.map(c => c.toLowerCase())),
	});
	constraintsToDrop.push(...unnamed.drops);
	constraintsToAdd.push(...unnamed.adds);

	if (constraintsToAdd.length > 0) diff.constraintsToAdd = constraintsToAdd;
	if (constraintsToDrop.length > 0) diff.constraintsToDrop = constraintsToDrop;

	// Apply require-hint to constraints within this table (a PURE add + a PURE drop
	// with no rename hint is the ambiguous case the policy guards — body-change
	// recreates are excluded from the counts).
	if (policy === 'require-hint') {
		enforceRequireHint(`constraint (${actualTable.name})`, pureCreateCount, pureDropCount);
	}

	// Detect named-constraint tag drift against the constraint this diff pairs the
	// declaration to — name-matched OR rename-matched, so a constraint renamed in
	// THIS diff gets its tag change in the same plan. That is addressable: the plan
	// runs RENAME CONSTRAINT in stage 2 and every SET TAGS in stage 5 (see
	// `pushTableAlters`), and the undo journal resolves the pre-rename name
	// (`UndoRenderer.restoreConstraintTags`). Pairing by declared name alone left the
	// tags to the NEXT apply, so `diff schema` straight after `apply schema` was not
	// empty. Whole-set replacement; {@link DRIFT_EXEMPT_TAG_KEYS} excluded from the
	// compare. A constraint that is being body-change-recreated is skipped: its
	// recreate fragment already carries the declared tags, so a separate SET TAGS
	// would be redundant (and would target a constraint that no longer exists at that
	// point).
	const constraintTagsChanges: Array<{ constraintName: string; tags: Record<string, SqlValue> }> = [];
	for (const [name, declaredConstraint] of declaredNamedConstraints) {
		if (bodyChangedNames.has(name)) continue;
		const actualConstraint = constraintRenames.pairs.get(name);
		if (!actualConstraint) continue; // a create — its ADD fragment carries the declared tags
		if (tagsDrifted(declaredConstraint.tags, actualConstraint.tags)) {
			constraintTagsChanges.push({
				constraintName: declaredConstraint.name,
				tags: desiredTagSet(declaredConstraint.tags),
			});
		}
	}
	if (constraintTagsChanges.length > 0) {
		diff.constraintTagsChanges = constraintTagsChanges;
	}

	// Detect table-level tag drift (whole-set replacement; DRIFT_EXEMPT_TAG_KEYS excluded).
	if (tagsDrifted(declaredTable.tableStmt.tags, actualTable.tags)) {
		diff.tableTagsChange = desiredTagSet(declaredTable.tableStmt.tags);
	}

	// Detect PK changes
	const declaredPk = extractDeclaredPK(declaredTable);
	const actualPk = actualTable.primaryKey;

	// Inverse-rename declared PK column names (new → old) so a pure PK-column rename
	// — already emitted as RENAME COLUMN — does not also churn an ALTER PRIMARY KEY.
	// Mirrors the constraint-body reconciliation (reconciledDeclaredBody). A PK
	// references only THIS table's own columns, so `diff.columnsToRename` suffices —
	// no cross-table `columnRenamesByTable` / table renames (unlike the FK body case).
	// Clone first: inverseRenameConstraintColumns mutates in place, and declaredPk
	// backs the NEW names carried in `newPkColumns`.
	const reconciledDeclaredPk = declaredPk.map(c => ({ ...c }));
	inverseRenameConstraintColumns(reconciledDeclaredPk, diff.columnsToRename);

	if (!pkSequencesEqual(reconciledDeclaredPk, actualPk)) {
		diff.primaryKeyChange = {
			oldPkColumns: actualPk.map(pk => pk.columnName),
			newPkColumns: declaredPk, // keep NEW (declared) names for the genuine-change DDL
		};
	}

	// Derivation transition LAST, so a re-attach with a concurrent shape change can
	// observe the column / PK / constraint ops recorded above (→ detach-reshape-attach).
	applyMaintainedTransition(diff, declaredMaintained, liveMaintained, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn);
	markMaintainedTagRoute(diff, liveMaintained);

	return diff;
}

/**
 * Records what orders this table's steps against other tables' (see `pushTableAlters`).
 * A declared name is already post-rename. A catalog expression is spelled pre-rename, so its
 * names go through `tableRenames` to match the post-rename `TableAlterDiff.tableName`.
 *
 * `SET DEFAULT` makes no edge: it does not validate its expression, and a `SET NOT NULL` backfill
 * folds the default to a literal rather than evaluating it, so nothing in the plan reads what it names.
 *
 * NOTE: only a name written directly in the column definition reaches a table, so a DEFAULT reading
 * an existing view over `t` is not ordered after `t`. {@link followDeclaredViewsInAddedColumnReads}
 * follows views to views only: an edge to `t` could close a cycle with an edge `t` has to this table,
 * and a cycle drops both. If this shows up, add those as a preferred dependency.
 *
 * An inline foreign key naming only columns its parent already has makes a preferred edge
 * ({@link recordForeignKeyParent}): `u.z references t(id)` beside `t.d references u(z)` needing the
 * new `u.z` runs `u` first in either written order. Without that cycle the edge still holds, because
 * `add column z text default 'ABC' references t(d)` validates under `t.d`'s collation as it stands,
 * so it has to follow `t`'s SET COLLATE when it can.
 */
function recordCrossTableReads(
	diff: TableAlterDiff,
	addedColumns: readonly AST.ColumnDef[],
	declaredContextVariables: ReadonlySet<string>,
	actualTable: CatalogTable,
	tableRenames: ReadonlyArray<RenameOp>,
	schemaName: string,
	existingColumnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
): void {
	const added: AddedColumnReads = { required: new Set(), preferred: new Set() };
	for (const col of addedColumns) collectColumnDefReads(col, declaredContextVariables, schemaName, existingColumnsByTable, added);
	if (added.required.size > 0) diff.addedColumnReads = [...added.required];
	const preferredOnly = [...added.preferred].filter(name => !added.required.has(name));
	if (preferredOnly.length > 0) diff.addedColumnPreferredReads = preferredOnly;

	const droppedColumns = new Set(diff.columnsToDrop.map(c => c.toLowerCase()));
	const dropped = new Set<string>();
	const actualContextVariables = catalogContextVariables(actualTable);
	for (const col of actualTable.columns) {
		if (!droppedColumns.has(col.name.toLowerCase())) continue;
		if (col.defaultValue) collectExpressionReads(col.defaultValue, actualContextVariables, schemaName, dropped);
		if (col.generatedExpr) collectExpressionReads(col.generatedExpr, NO_CONTEXT_VARIABLES, schemaName, dropped);
	}
	if (dropped.size > 0) {
		diff.droppedColumnReads = [...dropped].map(name =>
			tableRenames.find(r => r.oldName.toLowerCase() === name)?.newName.toLowerCase() ?? name);
	}
}

/**
 * Adds to each table's added-column reads the views reached through the declared views it reads. An
 * existing view over a view this plan recreates cannot be planned until the recreate has run.
 */
function followDeclaredViewsInAddedColumnReads(
	alters: readonly TableAlterDiff[],
	declaredViewBodies: ViewBodies,
	schemaName: string,
): void {
	for (const alter of alters) {
		if (alter.addedColumnReads) alter.addedColumnReads = [...withViewsReached(alter.addedColumnReads, declaredViewBodies, schemaName)];
	}
}

/**
 * Views by lowercased name, each with the body to follow. A view with no body (a hand-built catalog
 * has none) can still be reached, but nothing is reached through it. A caller that follows maintained
 * tables as the drop guards do puts them here too ({@link recreatedObjectReachProbe}).
 */
type ViewBodies = ReadonlyMap<string, AST.AstNode | undefined>;

/**
 * `names`, plus every object reached from them through `viewBodies`. Only a name in that map is followed.
 *
 * NOTE: sees only `schemaName`, because the differ's catalog and declaration hold no other schema. A
 * chain that leaves through another schema's view and comes back gets no edge, so such a create can
 * run before the view it reaches. If that shows up, give the differ the other schemas' view bodies.
 */
function withViewsReached(names: Iterable<string>, viewBodies: ViewBodies, schemaName: string): Set<string> {
	const reached = new Set(names);
	// A Set iterates what is added during the walk, and visits each name once.
	for (const name of reached) {
		const body = viewBodies.get(name);
		if (!body) continue;
		for (const read of objectsNamedIn(body, schemaName)) {
			if (viewBodies.has(read)) reached.add(read);
		}
	}
	return reached;
}

/**
 * Whether an assertion body reaches an object this diff recreates, through views or maintained
 * tables. Both worlds are walked: the catalog's bodies are what the guard follows when the drop
 * runs, which matters for a maintained table re-attached off the object later in the plan, and
 * only the declared bodies know a table's new name when this plan also renames it.
 */
function recreatedObjectReachProbe(
	diff: SchemaDiff,
	declaredBodies: ViewBodies,
	actualViews: ReadonlyMap<string, CatalogView>,
	actualTables: ReadonlyMap<string, CatalogTable>,
	schemaName: string,
): (check: AST.Expression) => boolean {
	const recreated = objectsRecreatedByDiff(diff, schemaName);
	if (recreated.size === 0) return () => false;
	const catalogBodies: ViewBodies = new Map([
		...[...actualViews].map(([name, view]) => [name, view.select] as const),
		...[...actualTables].flatMap(([name, table]) => table.maintained ? [[name, table.maintained.select] as const] : []),
	]);
	return check => {
		const named = objectsNamedIn(check, schemaName);
		return [declaredBodies, catalogBodies].some(bodies =>
			[...withViewsReached(named, bodies, schemaName)].some(name => recreated.has(objectRefKey(schemaName, name))));
	};
}

/** The declared views' bodies and the declared maintained tables', which the drop guards follow alike. */
function declaredReachBodies(declaredViewBodies: ViewBodies, declaredTables: ReadonlyMap<string, AST.DeclaredTable>): ViewBodies {
	return new Map([
		...declaredViewBodies,
		...[...declaredTables].flatMap(([name, { tableStmt }]) => tableStmt.maintained ? [[name, tableStmt.maintained.select] as const] : []),
	]);
}

/**
 * {@link SchemaDiff.releasedDrops}: every table and view the diff drops without recreating, when no
 * rule the schema will hold after the plan reaches any of them. Those rules are the declared tables'
 * CHECKs, DEFAULTs and generated expressions, plus the catalog's generated expressions on every table
 * kept, because the differ never changes a generated expression. Their reach follows the declared
 * view and maintained-table bodies.
 *
 * All or nothing: one such drop that a rule still reaches releases none. The plan then fails at that
 * drop, and an earlier released `DROP TABLE` would already have destroyed its rows. Removing a table
 * and the view over it while a CHECK keeps reading the view is the case this keeps refused before
 * the rows go.
 *
 * Nothing is released either when a walk names an object in another schema, since the differ cannot
 * follow that object's body back into this one.
 *
 * NOTE: a view removed together with the generated column that reads it stays refused, because the
 * catalog's generated expressions are counted on every kept table, dropped columns included. If that
 * case shows up, skip the columns the table's alter diff drops.
 */
function dropsReleasedByDeclaration(
	diff: SchemaDiff,
	declaredTables: ReadonlyMap<string, AST.DeclaredTable>,
	declaredBodies: ViewBodies,
	actualTables: ReadonlyMap<string, CatalogTable>,
	schemaName: string,
): string[] {
	const removed = objectsRemovedByDiff(diff, schemaName);
	if (removed.length === 0) return [];
	const dropped = new Set(diff.tablesToDrop.map(name => name.toLowerCase()));
	const keptGenerated = [...actualTables].flatMap(([name, table]) => dropped.has(name)
		? []
		: table.columns.map(col => ({ expr: col.generatedExpr, contextVariables: NO_CONTEXT_VARIABLES })));
	const rules = [...declaredRuleExpressions(declaredTables), ...keptGenerated]
		.filter((rule): rule is RuleExpression => rule.expr !== undefined);
	const reached = objectsRulesReach(rules, declaredBodies, schemaName);
	if (reached === undefined || removed.some(name => reached.has(name.toLowerCase()))) return [];
	return removed;
}

/** The {@link SchemaDiff.tablesToDrop} / {@link SchemaDiff.viewsToDrop} names the diff does not create again. */
function objectsRemovedByDiff(diff: SchemaDiff, schemaName: string): string[] {
	const recreated = objectsRecreatedByDiff(diff, schemaName);
	return [...diff.tablesToDrop, ...diff.viewsToDrop].filter(name => !recreated.has(objectRefKey(schemaName, name)));
}

/**
 * {@link SchemaDiff.removalsStillReferenced}. Runs after {@link dropsReleasedByDeclaration}.
 *
 * NOTE: plan-wide, so one declared rule whose walk reaches another schema holds every constraint
 * drop, even for a removal that rule never touches: a foreign key removed together with its parent
 * is then refused as before. If that shows up, hold only the drops whose constraint the plan re-adds
 * with a body that may reach a removed object.
 */
function removalsStillReferenced(diff: SchemaDiff, declaredTables: ReadonlyMap<string, AST.DeclaredTable>, schemaName: string): boolean {
	const removed = new Set(objectsRemovedByDiff(diff, schemaName).map(name => objectRefKey(schemaName, name)));
	if (removed.size === 0) return false;
	if (diff.releasedDrops.length === 0) return true;
	return [...declaredTables.values()].some(({ tableStmt }) => foreignKeyParents(tableStmt, schemaName).some(parent => removed.has(parent)));
}

/** A written-row expression with the mutation-context variables its owning table declares (none for a generated body). */
interface RuleExpression {
	expr: AST.Expression;
	contextVariables: ReadonlySet<string>;
}

/** The CHECK (table and column level), DEFAULT and generated expressions of the declared tables. */
function declaredRuleExpressions(declaredTables: ReadonlyMap<string, AST.DeclaredTable>): Array<{ expr: AST.Expression | undefined; contextVariables: ReadonlySet<string> }> {
	return [...declaredTables.values()].flatMap(({ tableStmt }) => {
		const contextVariables = contextVariableNames(tableStmt.contextDefinitions);
		return [
			...tableStmt.columns.flatMap(col => col.constraints.flatMap(constraint => [
				{ expr: constraint.expr, contextVariables },
				{ expr: constraint.generated?.expr, contextVariables: NO_CONTEXT_VARIABLES },
			])),
			...tableStmt.constraints.map(constraint => ({ expr: constraint.expr, contextVariables })),
		];
	});
}

/**
 * The lowercased names in `schemaName` that `rules` read, directly or through `bodies`, tables
 * included; `undefined` when a rule or a body followed names an object in another schema.
 */
function objectsRulesReach(rules: readonly RuleExpression[], bodies: ViewBodies, schemaName: string): Set<string> | undefined {
	const reached = new Set<string>();
	const addReads = (node: AST.AstNode, opts?: TableRenameOpts): boolean => {
		const { inSchema, leavesSchema } = objectsNamedBySchema(node, schemaName, opts);
		for (const name of inSchema) reached.add(name);
		return !leavesSchema;
	};
	if (!rules.every(rule => addReads(rule.expr, { rowImageContext: { contextVariables: rule.contextVariables } }))) return undefined;
	// A Set iterates what is added during the walk, and visits each name once.
	for (const name of reached) {
		const body = bodies.get(name);
		if (body && !addReads(body)) return undefined;
	}
	return reached;
}

/** What an added column's `ADD COLUMN` has to follow, and what it only prefers to follow. */
interface AddedColumnReads {
	required: Set<string>;
	preferred: Set<string>;
}

/**
 * Adds the tables and views in `schemaName` that a column definition's foreign keys and expressions
 * name. `contextVariables` is the owning table's declared variables, in scope in its CHECKs and DEFAULT.
 */
function collectColumnDefReads(
	col: AST.ColumnDef,
	contextVariables: ReadonlySet<string>,
	schemaName: string,
	existingColumnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
	into: AddedColumnReads,
): void {
	for (const constraint of col.constraints) {
		if (constraint.foreignKey) recordForeignKeyParent(constraint.foreignKey, schemaName, existingColumnsByTable, into);
		if (constraint.expr) collectExpressionReads(constraint.expr, contextVariables, schemaName, into.required);
		if (constraint.generated) collectExpressionReads(constraint.generated.expr, NO_CONTEXT_VARIABLES, schemaName, into.required);
	}
}

/**
 * Adds the parent an inline foreign key in `schemaName` names. A key listing only columns the parent
 * already has does not need the parent's steps to exist, so it only prefers to follow them. A key with
 * no column list checks the parent's primary key as it stands, which the parent's `ALTER PRIMARY KEY`
 * may change, so it has to follow.
 *
 * NOTE: a preferred edge gives way to a cycle, and then the key validates the child's existing rows
 * against the parent's columns before the parent's `SET COLLATE` or `SET DATA TYPE` runs. No order
 * serves both there, short of splitting the parent's steps. It also gives way to a new view's or
 * maintained table's preference for a table its body names, which is far more often a real read; if a
 * key over a re-collated parent column shows up losing to an unneeded one, rank it above those.
 */
function recordForeignKeyParent(
	fk: AST.ForeignKeyClause,
	schemaName: string,
	existingColumnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
	into: AddedColumnReads,
): void {
	if (fk.schema && fk.schema.toLowerCase() !== schemaName.toLowerCase()) return;
	const parent = fk.table.toLowerCase();
	const existing = existingColumnsByTable.get(parent);
	const namesOnlyExisting = !!fk.columns?.length && fk.columns.every(c => existing?.has(c.toLowerCase()));
	(namesOnlyExisting ? into.preferred : into.required).add(parent);
}

/**
 * Adds the tables and views in `schemaName` that a written-row expression names, given the
 * mutation-context variables in scope there: a `context.<name>` reading one names no table.
 */
function collectExpressionReads(expr: AST.Expression, contextVariables: ReadonlySet<string>, schemaName: string, into: Set<string>): void {
	for (const name of objectsNamedIn(expr, schemaName, { rowImageContext: { contextVariables } })) into.add(name);
}

/** {@link CatalogTable.contextVariables} as the set the rename walkers take. */
function catalogContextVariables(table: CatalogTable | undefined): ReadonlySet<string> {
	return table?.contextVariables?.length ? new Set(table.contextVariables) : NO_CONTEXT_VARIABLES;
}

/** The lowercased names of the tables and views in `schemaName` that `node` names; another schema's are skipped. */
function objectsNamedIn(node: AST.AstNode, schemaName: string, opts?: TableRenameOpts): string[] {
	return objectsNamedBySchema(node, schemaName, opts).inSchema;
}

/** {@link objectsNamedIn}, plus whether `node` also names a table or view in another schema. */
function objectsNamedBySchema(node: AST.AstNode, schemaName: string, opts?: TableRenameOpts): { inSchema: string[]; leavesSchema: boolean } {
	const inSchema: string[] = [];
	let leavesSchema = false;
	for (const [key, name] of collectTableRefsInAst(node, singleSchemaObjectRefResolver(schemaName), opts)) {
		if (key === objectRefKey(schemaName, name)) inSchema.push(name);
		else leavesSchema = true;
	}
	return { inSchema, leavesSchema };
}

/**
 * Route a maintained table's tag change through `ALTER MATERIALIZED VIEW` (see
 * {@link TableAlterDiff.maintainedTags}): set the flag when a tag change exists on
 * a table that is live-maintained and NOT detached early in this same diff (so it
 * is still maintained at the moment the alter block's SET TAGS runs).
 */
function markMaintainedTagRoute(diff: TableAlterDiff, liveMaintained: CatalogTable['maintained']): void {
	if (diff.tableTagsChange !== undefined && liveMaintained && !diff.dropMaintained) {
		diff.maintainedTags = true;
	}
}

/**
 * A table's module as the differ compares it: the name through
 * {@link normalizeBackingModuleName} (lowercased, `mem` ⇒ `memory`) and the args
 * through {@link canonicalBackingModuleArgs} (sorted keys, absent or empty ⇒ ''),
 * so the spellings of one module (`using memory()` / `using mem` / `using MEMORY`)
 * never register as a move.
 */
interface ModuleIdentity {
	name: string;
	args: string;
}

/** A detected module move, as normalized labels (`name` or `name(args)`) for the diagnostic. */
interface ModuleMove {
	fromModule: string;
	toModule: string;
}

/**
 * The module a declared table item pins, or `undefined` when it pins none. The
 * table form (plain, or `table … maintained as`) takes the item's own `using`,
 * else the schema's `using (default_vtab_module …)` — exactly what
 * {@link applyTableDefaults} hands its create. With neither it is unpinned: the
 * session `default_vtab_module` that would place a fresh create is deliberately
 * not consulted, because it is not stored with the database, and comparing
 * against it would flag every table of a database reopened under a different
 * default. The `materialized view` sugar takes its own `using`, else `memory`:
 * its create path ignores both defaults.
 */
function declaredTableModule(
	tableStmt: AST.CreateTableStmt,
	isMaterializedViewSugar: boolean,
	targetSchemaName: string,
	defaultVtabModule: string | undefined,
	defaultVtabArgs: string | undefined,
): ModuleIdentity | undefined {
	const effective = isMaterializedViewSugar ? tableStmt : applyTableDefaults(tableStmt, targetSchemaName, defaultVtabModule, defaultVtabArgs);
	if (!effective.moduleName && !isMaterializedViewSugar) return undefined;
	return { name: normalizeBackingModuleName(effective.moduleName), args: canonicalBackingModuleArgs(effective.moduleArgs) };
}

/**
 * The module move a name-matched table needs, or `undefined`: the declaration
 * pins a module other than the one the table lives in. Compared only when both
 * sides are the same kind (plain / plain or maintained / maintained) — a
 * table↔maintained transition is an attach / detach, never a move.
 *
 * NOTE: a declaration that both attaches (or detaches) and changes the module
 * therefore converges in two applies: the first attaches / detaches in place, the
 * second sees a same-kind pair and moves it. If that shows up in practice, compare
 * across kinds and route the pair to a recreate in the declared kind.
 */
function tableModuleMove(declaredModule: ModuleIdentity | undefined, declaredMaintained: boolean, actual: CatalogTable): ModuleMove | undefined {
	if (!declaredModule || declaredMaintained !== (actual.maintained !== undefined)) return undefined;
	const live: ModuleIdentity = { name: normalizeBackingModuleName(actual.module?.name), args: canonicalBackingModuleArgs(actual.module?.args) };
	if (live.name === declaredModule.name && live.args === declaredModule.args) return undefined;
	return { fromModule: moduleLabel(live), toModule: moduleLabel(declaredModule) };
}

function moduleLabel(module: ModuleIdentity): string {
	return module.args ? `${module.name}(${module.args})` : module.name;
}

/**
 * Recognize the maintained-table (derivation) transition for a name-matched table
 * and record the attach / detach / re-attach op on `diff`. PLAN-FREE: it compares
 * only the canonical body hash (declared `maintained` clause vs the live
 * `derivation.bodyHash`), never the body's derived shape.
 *
 *   declared maintained, live plain      → attach    (set maintained as)
 *   declared plain,      live maintained → detach    (drop maintained)
 *   both maintained, body hash equal     → no-op (idempotent — no phantom re-attach)
 *   both maintained, body hash drift     → re-attach: a single `set maintained as`
 *       when the table shape is unchanged (content reconcile / refresh — NOT a
 *       recreate, so the table incarnation and unrelated rows survive); a
 *       detach → column ops → attach when the declared shape ALSO drifted (the new
 *       column's values arrive via the attach reconcile).
 *
 * A pure in-diff source rename is inverse-applied before the hash compare so a
 * rename never churns a spurious re-attach (mirrors the view/MV body reconcile).
 * A module change is deliberately NOT compared here — it is a destructive
 * incarnation-minting move (drop+recreate), detected by {@link tableModuleMove}
 * in `computeSchemaDiff`, which then never computes this table's alter diff.
 */
function applyMaintainedTransition(
	diff: TableAlterDiff,
	declaredMaintained: AST.MaintainedClause | undefined,
	liveMaintained: CatalogTable['maintained'],
	tableRenames: ReadonlyArray<RenameOp>,
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	schemaName: string,
	/** Declared-side column-existence resolver for the seeded defaults-expr rewrites (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
): void {
	if (!declaredMaintained && !liveMaintained) return;
	if (declaredMaintained && !liveMaintained) {
		// Attach: derived content reconciles the live (plain) table's rows. Any
		// `with defaults (…)` rides inside the body select. Carry the DECLARED rename
		// list (the verb renames + records explicit; `undefined` ⇒ stays implicit).
		diff.setMaintained = { columns: declaredMaintained.columns, select: declaredMaintained.select };
		return;
	}
	if (!declaredMaintained && liveMaintained) {
		// Detach: rows stay, maintenance stops, the table becomes writable.
		diff.dropMaintained = true;
		return;
	}
	// Both maintained — compare the canonical body hash (reconciling in-diff renames
	// so a pure source rename converges via the rename propagation, not a re-attach).
	if (maintainedBodyMatches(declaredMaintained!, liveMaintained!, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn)) {
		return; // no derivation change → no churn
	}
	// Body drift → re-attach. A concurrent shape change (column / PK / constraint
	// ops already on `diff`) means detach → reshape → re-attach; an unchanged shape
	// re-attaches in place (content reconcile / refresh). Carry the DECLARED rename
	// list so an explicit rename-list change (`(a, b)` → `(a, c)`) reshapes the
	// backing in place via the verb instead of erroring at the strict attach shape
	// check; `undefined` ⇒ the verb follows the body (implicit reshape).
	if (alterDiffHasShapeOps(diff)) diff.dropMaintained = true;
	diff.setMaintained = { columns: declaredMaintained!.columns, select: declaredMaintained!.select };
}

/**
 * True when the declared maintained body canonicalizes to the live
 * `derivation.bodyHash` — i.e. an unchanged derivation (no re-attach).
 *
 * The recorded form is the as-authored `maintained.columns`: `undefined` for an
 * implicit body (MV sugar / `create table … maintained as` / the re-attach verb,
 * which now records implicit) and the names array for an explicit rename list
 * (`mv (a, b)` / `maintained (a, b) as`). Both the create path AND the re-attach
 * verb record the same implicit form for a body whose natural names already equal
 * the table columns, so a single as-authored variant suffices — there is no
 * create-vs-attach representation gap to absorb. The variant is also re-compared
 * under in-diff rename reconciliation so a pure source rename converges via the
 * rename propagation rather than churning a re-attach. A genuine body / clause edit
 * (including an explicit rename-list change b → c) fails the compare, so it is not
 * masked.
 */
function maintainedBodyMatches(
	declared: AST.MaintainedClause,
	liveMaintained: NonNullable<CatalogTable['maintained']>,
	tableRenames: ReadonlyArray<RenameOp>,
	columnRenamesByTable: ReadonlyMap<string, ColumnRenameOp[]>,
	schemaName: string,
	/** Declared-side column-existence resolver for the seeded defaults-expr rewrites (see `computeSchemaDiff`). */
	resolveDeclaredColumn: ResolveColumnInSource,
): boolean {
	const liveBodyHash = liveMaintained.bodyHash;
	const hasRenames = tableRenames.length > 0 || columnRenamesByTable.size > 0;
	// The single as-authored form: implicit (`undefined`) for a sugar / verb-attached
	// body, or the explicit declared rename list. Both create and re-attach record the
	// implicit form for a same-name body, so there is no live-names fallback to add.
	// The body string carries any trailing `with defaults (…)` clause, so a
	// defaults-only edit fails the compare and a pure source rename converges.
	const variants = [declared.columns];
	for (const columns of variants) {
		if (computeBodyHash(viewDefinitionToCanonicalString(columns, declared.select)) === liveBodyHash) return true;
		if (hasRenames
			&& computeBodyHash(reconciledDeclaredViewDefinition(columns, declared.select, tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn)) === liveBodyHash) {
			return true;
		}
		// Last resort, mirroring the plain-view compare: the live body may differ
		// only by the rename propagation's pin qualifier / FROM alias — absorbing
		// those must not read as a body edit, or the re-attach would undo the pin.
		if (liveMaintained.select
			&& declaredViewMatchesModuloRenameArtifacts(
				columns, declared.select, liveMaintained.select,
				canonical => computeBodyHash(canonical) === liveBodyHash,
				tableRenames, columnRenamesByTable, schemaName, resolveDeclaredColumn)) {
			return true;
		}
	}
	return false;
}

/** True when a table-alter diff carries any structural (column / PK / constraint) op. */
function alterDiffHasShapeOps(diff: TableAlterDiff): boolean {
	return diff.columnsToAdd.length > 0
		|| diff.columnsToDrop.length > 0
		|| diff.columnsToAlter.length > 0
		|| diff.columnsToRename.length > 0
		|| !!diff.primaryKeyChange
		|| (diff.constraintsToAdd?.length ?? 0) > 0
		|| (diff.constraintsToDrop?.length ?? 0) > 0
		|| (diff.constraintsToRename?.length ?? 0) > 0;
}

/**
 * Normalize a declared `materialized view` item into the table category: a
 * declared table whose `maintained` clause carries the body and whose declared
 * column list is empty (the body owns the shape). This is what lets the differ
 * compare a maintained declaration per name in ONE category — a table↔maintained
 * transition becomes an attach/detach alter, never a cross-category drop+create.
 */
function materializedViewToDeclaredTable(declaredMv: AST.DeclaredMaterializedView): AST.DeclaredTable {
	const mv = declaredMv.viewStmt;
	return {
		type: 'declaredTable',
		tableStmt: {
			type: 'createTable',
			table: mv.view,
			ifNotExists: false,
			columns: [],
			constraints: [],
			moduleName: mv.moduleName,
			moduleArgs: mv.moduleArgs,
			tags: mv.tags,
			// Any `with defaults (…)` rides inside mv.select.
			maintained: { columns: mv.columns, select: mv.select },
		},
	};
}

/**
 * Extract a declared column's effective nullability from its AST constraints.
 * Returns undefined when no explicit NULL/NOT NULL is present (session default applies).
 */
function extractDeclaredNotNull(col: AST.ColumnDef): boolean | undefined {
	if (!col.constraints) return undefined;
	// PRIMARY KEY membership does not imply NOT NULL (docs/schema.md § Primary-key
	// nullability), so a key column reports exactly what it declared — otherwise every
	// apply would compute a phantom `SET NOT NULL` against a nullable key column in the
	// live catalog and never converge.
	for (const c of col.constraints) {
		if (c.type === 'notNull') return true;
		if (c.type === 'null') return false;
	}
	return undefined;
}

function extractDeclaredDefault(col: AST.ColumnDef): AST.Expression | null {
	if (!col.constraints) return null;
	const d = col.constraints.find(c => c.type === 'default');
	return d?.expr ?? null;
}

/**
 * Extract a declared column's effective collation from its COLLATE constraint,
 * canonicalized (uppercase). When no COLLATE is declared, resolves the
 * `defaultCollation` exactly as the engine's CREATE path does
 * ({@link resolveDefaultCollation}) — so absent COLLATE and an explicit
 * `COLLATE <default>` compare equal against the actual catalog collation, and an
 * `apply schema` under a non-BINARY default stays idempotent (the live catalog
 * column already carries the resolved default; resolving the declared side to the
 * same value avoids a spurious `SET COLLATE`). `defaultCollation` is threaded from
 * the live session — the cross-session rehydrate concern stays fixed-BINARY on the
 * `importTable` path, not here.
 */
function extractDeclaredCollation(col: AST.ColumnDef, defaultCollation: string): string {
	const c = col.constraints?.find(c => c.type === 'collate');
	if (c) return c.collation ? normalizeCollationName(c.collation) : 'BINARY';
	return resolveDefaultCollation(inferType(col.dataType), defaultCollation);
}

/** A table's declared columns, by lowercased declared name, each with the collation the diff holds it to. */
type DeclaredCollations = ReadonlyMap<string, string>;

/** {@link DeclaredCollations} of a table with no live counterpart to hold them to. */
function collationsAsDeclared(declaredTable: AST.DeclaredTable, defaultCollation: string): DeclaredCollations {
	return new Map(declaredTable.tableStmt.columns.map(c => [c.name.toLowerCase(), extractDeclaredCollation(c, defaultCollation)]));
}

/**
 * The collation the diff holds each declared column of a matched table to.
 *
 * A column with a COLLATE has said it. One without can stand in the live table under either
 * of two defaults: the session's, which `alter table … add column` gives, or the one the
 * module fills in at create (`VirtualTableModule.normalizeCreateSchema` — the store keys an
 * undecorated text key column NOCASE). The catalog does not record which columns were
 * declared, so both are taken as unchanged. A live column holding neither is moved to the
 * module's, as a fresh create would give.
 *
 * NOTE: accepted tradeoff — earlier versions compared against the session's default alone, so
 * a second apply re-keyed the store's NOCASE keys under BINARY, and such a key stays BINARY.
 * Switching it back would re-key the table again, and fail over keys that differ only in letter
 * case, in every program that applies its schema at start. Declaring the collation switches it.
 * Revisit if the catalog ever records whether a collation was declared.
 *
 * A `materialized view` item declares no columns; its body owns them, so they stand as they are live.
 */
function resolveDeclaredCollations(
	declaredTable: AST.DeclaredTable,
	actualTable: CatalogTable,
	/** Lowercased declared column name → the live column it names, under its old name if renamed. */
	livePairs: ReadonlyMap<string, CatalogTable['columns'][number]>,
	schemaName: string,
	defaultCollation: string,
	normalizeColumns: ColumnNormalizer,
): DeclaredCollations {
	const { columns, maintained } = declaredTable.tableStmt;
	if (maintained && columns.length === 0) {
		return new Map(actualTable.columns.map(c => [c.name.toLowerCase(), c.collation]));
	}

	const declared = columns.map(col => declaredColumnToSchema(col, defaultCollation));
	const created = normalizeColumns({
		schemaName,
		moduleName: actualTable.module?.name,
		moduleArgs: actualTable.module?.args,
		columns: declared,
		primaryKey: declaredKeyMembers(declaredTable),
	});
	return new Map(declared.map((col, i) => {
		const key = col.name.toLowerCase();
		const live = livePairs.get(key);
		const settled = col.collationExplicit || !live || normalizeCollationName(live.collation) === col.collation;
		return [key, settled ? col.collation : normalizeCollationName(created[i].collation)];
	}));
}

/** The part of a declared column a {@link ColumnNormalizer} is told about: no default, no generated body, no tags. */
function declaredColumnToSchema(col: AST.ColumnDef, defaultCollation: string): ColumnSchema {
	return {
		name: col.name,
		logicalType: inferType(col.dataType),
		notNull: extractDeclaredNotNull(col) ?? true,
		primaryKey: false,
		pkOrder: 0,
		defaultValue: null,
		collation: extractDeclaredCollation(col, defaultCollation),
		collationExplicit: col.constraints?.some(c => c.type === 'collate'),
		generated: false,
	};
}

/** {@link extractDeclaredPK} by column position. A member naming no declared column is left for the create or alter to report. */
function declaredKeyMembers(declaredTable: AST.DeclaredTable): Array<{ index: number; desc: boolean }> {
	const names = declaredTable.tableStmt.columns.map(c => c.name.toLowerCase());
	return extractDeclaredPK(declaredTable)
		.map(pk => ({ index: names.indexOf(pk.name.toLowerCase()), desc: pk.direction === 'desc' }))
		.filter(pk => pk.index >= 0);
}

/**
 * Returns `col` unchanged when it already declares an explicit COLLATE, or when the
 * session `default_collation` resolves to BINARY for its type; otherwise returns a
 * shallow clone with an explicit `{ type: 'collate', collation: <resolved> }`
 * constraint appended. Used by the ADD COLUMN emission so generated DDL carries an
 * explicit non-BINARY collation rather than relying on the executing session's
 * default — this is what makes `apply schema` idempotent and `diff schema` output
 * portable across sessions with different defaults. Never mutates the declared AST
 * (clones the `constraints` array).
 */
function withResolvedAddColumnCollation(col: AST.ColumnDef, defaultCollation: string): AST.ColumnDef {
	if (col.constraints?.some(c => c.type === 'collate')) return col;
	const resolved = resolveDefaultCollation(inferType(col.dataType), defaultCollation);
	if (resolved === 'BINARY') return col;
	return { ...col, constraints: [...(col.constraints ?? []), { type: 'collate', collation: resolved }] };
}

/**
 * Structural equality for DEFAULT expressions. Compares AST shape by
 * JSON serialization with a stable key order — adequate for literals
 * and common expression shapes typically used as DEFAULT values.
 */
function defaultExpressionsEqual(a: AST.Expression | null, b: AST.Expression | null): boolean {
	if (a === null && b === null) return true;
	if (a === null || b === null) return false;
	return stableStringify(a) === stableStringify(b);
}

function stableStringify(v: unknown): string {
	if (v === null || typeof v !== 'object') return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
	const obj = v as Record<string, unknown>;
	const keys = Object.keys(obj).filter(k => k !== 'loc').sort();
	return `{${keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',')}}`;
}

/**
 * Tag keys left out of tag-drift comparison. `quereus.previous_name` is read only
 * from the declaration and is spent once its rename has run, so storing or
 * clearing it must not cost a statement. `quereus.id` is NOT here: rename
 * detection reads it from the STORED catalog (`resolveRenames` builds its id index
 * from each catalog object's tags), so an id that is never stored can never pair a
 * rename — it is schema state and is compared like any other tag. All other
 * reserved tags (`quereus.lens.*`, `quereus.expose_implicit_index`, …) are real
 * schema state and ARE compared.
 *
 * Exact-key match, deliberately: tag keys are stored as written, and both the hint
 * reader ({@link readQuereusHint}) and the reserved-tag registry index the exact
 * lowercase key. A differently cased `"Quereus.Previous_Name"` is an ordinary
 * free-form tag, not a hint, so it must be compared.
 */
const DRIFT_EXEMPT_TAG_KEYS: ReadonlySet<string> = new Set([QUEREUS_TAG_PREFIX + 'previous_name']);

/** A tag record with the {@link DRIFT_EXEMPT_TAG_KEYS} stripped, for drift comparison. */
function tagsForDriftCompare(tags: Readonly<Record<string, SqlValue>> | undefined): Record<string, SqlValue> {
	const out: Record<string, SqlValue> = {};
	if (tags) {
		for (const [k, v] of Object.entries(tags)) {
			if (!DRIFT_EXEMPT_TAG_KEYS.has(k)) out[k] = v;
		}
	}
	return out;
}

/**
 * True when the declared and actual tag sets differ (order-independent,
 * {@link DRIFT_EXEMPT_TAG_KEYS} ignored). On drift the differ emits a `SET TAGS`
 * carrying the full declared set — a declared `quereus.previous_name` rides along
 * and is stored verbatim, so a stored one can outlive its removal from the
 * declaration (its absence is not drift).
 */
function tagsDrifted(
	declared: Readonly<Record<string, SqlValue>> | undefined,
	actual: Readonly<Record<string, SqlValue>> | undefined,
): boolean {
	return stableStringify(tagsForDriftCompare(declared)) !== stableStringify(tagsForDriftCompare(actual));
}

/** The whole-set replacement value to emit for a drifted tag site (declared, or `{}`). */
function desiredTagSet(declared: Readonly<Record<string, SqlValue>> | undefined): Record<string, SqlValue> {
	return declared ? { ...declared } : {};
}

function computeColumnAttributeChange(
	declared: AST.ColumnDef,
	actual: CatalogTable['columns'][number],
	declaredCollation: string,
): ColumnAttributeChange | undefined {
	const change: ColumnAttributeChange = { columnName: declared.name };
	let any = false;

	// Nullability — only compare when explicitly declared; session default handles unspecified.
	const declaredNotNull = extractDeclaredNotNull(declared);
	if (declaredNotNull !== undefined && declaredNotNull !== actual.notNull) {
		change.notNull = declaredNotNull;
		any = true;
	}

	// Data type — compare resolved logical types, not the raw spelling, so an alias
	// (`int` for `INTEGER`, `varchar(20)` for `TEXT`) doesn't churn a spurious retype
	// against the catalog's canonical `logicalType.name`.
	if (declared.dataType && inferType(declared.dataType).name.toUpperCase() !== actual.type.toUpperCase()) {
		change.dataType = declared.dataType;
		any = true;
	}

	// Default expression — declared absent + actual present → drop (null).
	//
	// NOTE: this compare is NOT inverse-reconciled against the pending renames the way constraint
	// bodies are (`reconciledDeclaredBody` covers named constraints only) — neither COLUMN renames
	// (`default (new.a+1)` re-declared as `default (new.z+1)`) nor TABLE renames (`default
	// ((select min(v) from u))` re-declared against `u2`). Either way the mismatch is spurious and
	// emits one redundant `ALTER COLUMN … SET DEFAULT` alongside the rename. Harmless and
	// deliberately left alone: the emitter orders both renames first, so the redundant statement
	// re-sets the column to exactly the expression the rename propagation already produced, and
	// the follow-up diff is empty (pinned by `test/schema/differ-alter-column.spec.ts`, "a column
	// rename carrying a DEFAULT", and `test/logic/50.2-declare-schema-renames.sqllogic` §24 for
	// the table verb). Reconciling here would mean inverse-renaming the declared default through
	// `columnsToRename` / `renames` for no behavioural gain.
	const declaredDefault = extractDeclaredDefault(declared);
	const hasDeclaredDefaultConstraint = !!declared.constraints?.some(c => c.type === 'default');
	const actualDefault = actual.defaultValue ?? null;
	if (hasDeclaredDefaultConstraint) {
		if (!defaultExpressionsEqual(declaredDefault, actualDefault)) {
			change.defaultValue = declaredDefault;
			any = true;
		}
	} else if (actualDefault !== null) {
		change.defaultValue = null;
		any = true;
	}

	// The retype refuses to carry an unconvertible existing default across; when this
	// migration replaces that default anyway, clear it ahead of the retype. See
	// `dropStaleDefaultFirst`.
	if (change.dataType !== undefined && change.defaultValue !== undefined && actualDefault !== null) {
		change.dropStaleDefaultFirst = true;
	}

	// Collation — already settled against this same live column, see `resolveDeclaredCollations`.
	if (declaredCollation !== (actual.collation || 'BINARY').toUpperCase()) {
		change.collation = declaredCollation;
		any = true;
	}

	// Tag drift — whole-set replacement (DRIFT_EXEMPT_TAG_KEYS excluded from the compare).
	if (tagsDrifted(declared.tags, actual.tags)) {
		change.tags = desiredTagSet(declared.tags);
		any = true;
	}

	return any ? change : undefined;
}

function extractDeclaredPK(declaredTable: AST.DeclaredTable): Array<{ name: string; direction?: 'asc' | 'desc' }> {
	const stmt = declaredTable.tableStmt;

	// Check for table-level PRIMARY KEY constraint
	if (stmt.constraints) {
		for (const constraint of stmt.constraints) {
			if (constraint.type === 'primaryKey' && constraint.columns) {
				return constraint.columns.map(c => ({
					name: c.name,
					direction: c.direction,
				}));
			}
		}
	}

	// Check for column-level PRIMARY KEY
	const pkCols: Array<{ name: string; direction?: 'asc' | 'desc' }> = [];
	for (const col of stmt.columns) {
		if (col.constraints?.some(c => c.type === 'primaryKey')) {
			const pkConstraint = col.constraints.find(c => c.type === 'primaryKey');
			pkCols.push({
				name: col.name,
				direction: pkConstraint?.type === 'primaryKey' ? pkConstraint.direction : undefined,
			});
		}
	}

	if (pkCols.length > 0) return pkCols;

	// No explicit PK — Quereus defaults to all columns
	return stmt.columns.map(c => ({ name: c.name }));
}

function pkSequencesEqual(
	declared: Array<{ name: string; direction?: 'asc' | 'desc' }>,
	actual: Array<{ columnName: string; desc: boolean }>,
): boolean {
	if (declared.length !== actual.length) return false;
	for (let i = 0; i < declared.length; i++) {
		if (declared[i].name.toLowerCase() !== actual[i].columnName.toLowerCase()) return false;
		const declaredDesc = declared[i].direction === 'desc';
		if (declaredDesc !== actual[i].desc) return false;
	}
	return true;
}

/**
 * Serializes a schema diff to JSON string.
 *
 * NOTE: the four create buckets serialize as `{ sql, ast }` objects (see
 * {@link MigrationCreate}), so the output embeds a full statement AST per create
 * and is far more verbose than the old bare-string form. No caller in the repo
 * consumes this today; a caller that only wants the DDL should read `.sql` (or
 * call {@link generateMigrationDDL}) rather than this whole-diff dump.
 */
export function serializeSchemaDiff(diff: SchemaDiff): string {
	return JSON.stringify(diff, null, 2);
}

/**
 * Topologically sort the to-be-dropped table set so that, for every edge
 * "child references parent" within the set, child appears before parent.
 * Falls back to the input order on a cycle (shouldn't happen for simple FKs,
 * but self/cyclic FKs would otherwise hang the migration).
 *
 * Not built on `orderDependentsFirst`: this one reverses unrelated tables and breaks ties and
 * cycles by walk order, so moving it would change the `DROP TABLE` order `diff schema` shows.
 */
function orderDropsByFKDependency(
	dropSet: Set<string>,
	actualTables: Map<string, CatalogTable>,
): string[] {
	const result: string[] = [];
	const visited = new Set<string>();
	const visiting = new Set<string>();

	function visit(name: string): void {
		if (visited.has(name)) return;
		if (visiting.has(name)) return; // cycle; bail out gracefully
		visiting.add(name);
		const table = actualTables.get(name);
		if (table) {
			for (const refName of table.referencedTables) {
				if (dropSet.has(refName) && refName !== name) visit(refName);
			}
		}
		visiting.delete(name);
		visited.add(name);
		result.push(name);
	}

	// DFS post-order along child→parent edges puts parents first; reverse to
	// drop children before parents.
	for (const name of dropSet) visit(name);
	return result.reverse();
}

/**
 * One column's `SET DATA TYPE` / `SET COLLATE` statements, ordered so the engine
 * accepts them. `SET DATA TYPE` carries the column's CURRENT collation into the new
 * type and is rejected when the new type does not accept it, so a retype into a
 * BINARY-only type (`DATE`/`TIME`/`DATETIME`/`TIMESPAN`/`JSON`) must follow its
 * `SET COLLATE BINARY` rather than precede it.
 *
 * Collate-first is the right order exactly when the target collation is BINARY: every
 * type accepts BINARY, so that statement never fails on the OLD type, and the retype
 * then arrives with a collation the new type accepts. A non-BINARY target must land
 * AFTER the retype instead — the new type is the one declaring support for it, and
 * setting it on the old type could be rejected (`DATE` → `TEXT COLLATE NOCASE`).
 */
function comparisonDomainAlters(
	quotedTable: string,
	quotedCol: string,
	change: ColumnAttributeChange,
): Array<{ sql: string; attribute: 'dataType' | 'collation' }> {
	const prefix = `ALTER TABLE ${quotedTable} ALTER COLUMN ${quotedCol}`;
	const retype = change.dataType !== undefined ? [{ sql: `${prefix} SET DATA TYPE ${change.dataType}`, attribute: 'dataType' as const }] : [];
	const recollate = change.collation !== undefined ? [{ sql: `${prefix} SET COLLATE ${change.collation}`, attribute: 'collation' as const }] : [];
	return normalizeCollationName(change.collation ?? 'BINARY') === 'BINARY'
		? [...recollate, ...retype]
		: [...retype, ...recollate];
}

/**
 * Generates migration DDL statements from a schema diff.
 *
 * Thin wrapper over {@link generateMigrationPlan} — the single ordering authority.
 * `diff schema` previews exactly this text, and `apply schema` executes the plan
 * these strings come from, so the two can never disagree.
 */
export function generateMigrationDDL(diff: SchemaDiff, schemaName?: string): string[] {
	return generateMigrationPlan(diff, schemaName).map(s => s.sql);
}

/**
 * Builds the ordered migration plan for a schema diff.
 *
 * Every step carries its `sql` (the preview text, and the text an execution error
 * names). Steps built from a statement AST — the four create buckets and the
 * `set maintained as` re-attach — also carry that AST, so `apply schema` can run
 * them without re-lexing the text this function just produced. The remaining steps
 * are short template-built strings (renames, drops, column/constraint alters,
 * `SET TAGS`) and stay text-only.
 *
 * With `actual` — the pre-apply catalog `computeSchemaDiff` was handed — every step
 * also carries its reversal (`undo` / `irreversible`, see {@link MigrationStep}),
 * rendered by {@link UndoRenderer} at the step's own push site so a forward
 * statement and its undo read together. Without it nothing about the undo is
 * computed: `generateMigrationDDL` never passes a catalog, so `diff schema` output
 * and cost are untouched.
 */
export function generateMigrationPlan(diff: SchemaDiff, schemaName?: string, actual?: SchemaCatalog): MigrationStep[] {
	const statements: MigrationStep[] = [];
	const schemaPrefix = (schemaName && schemaName !== 'main') ? `${quoteIdentifier(schemaName)}.` : '';
	const undo = actual ? new UndoRenderer(schemaName ?? 'main', schemaPrefix, actual) : undefined;
	/**
	 * Appends a template-built step — text-only, so the apply path parses it as
	 * before. `undoOf` runs only when undo was requested, and renders the reversal
	 * for the catalog state THIS step runs in (Rule 1 of {@link MigrationStep.undo}).
	 */
	const pushText = (sql: string, undoOf: (u: UndoRenderer) => StepUndo): void => {
		statements.push(undo ? { sql, ...undoOf(undo) } : { sql });
	};
	/** Appends a create; it undoes to the `DROP … IF EXISTS` of what it made. */
	const pushCreate = (create: MigrationCreate, kind: CreatedObjectKind): void => {
		const step: MigrationStep = { sql: create.sql, ast: create.ast };
		statements.push(undo ? { ...step, ...undo.dropCreated(create, kind) } : step);
	};
	const pushCreates = (bucket: readonly MigrationCreate[], kind: CreatedObjectKind): void => {
		for (const create of bucket) pushCreate(create, kind);
	};

	const tableRenames = diff.renames.filter(r => r.kind === 'table');

	// Renames usually go first — they free old names for subsequent creates and re-target
	// dependents (handled inside ALTER TABLE ... RENAME by the rename rewriter).
	// Only tables have a rename primitive. The other RenameOp kinds are metadata
	// here: a hinted view/index rename's convergence DDL is emitted by
	// computeSchemaDiff itself as drop(old) + recreate(declared) through the
	// standard viewsToDrop/viewsToCreate / indexesToDrop/indexesToCreate buckets
	// (whether or not the definition also changed), and a constraint rename rides
	// the table-alter channel (RENAME CONSTRAINT below).
	const pushTableRenames = (): void => {
		for (const r of tableRenames) {
			pushText(`ALTER TABLE ${schemaPrefix}${quoteIdentifier(r.oldName)} RENAME TO ${quoteIdentifier(r.newName)}`,
				() => ({ undo: [`ALTER TABLE ${schemaPrefix}${quoteIdentifier(r.newName)} RENAME TO ${quoteIdentifier(r.oldName)}`] }));
		}
		// Every later step runs — and is undone — with the table renames in force, so
		// from here on the undo renderer reads the pre-apply catalog through them.
		undo?.tableRenamesLanded(tableRenames);
	};

	const pushAssertionDrops = (): void => {
		for (const name of diff.assertionsToDrop) {
			pushText(`DROP ASSERTION IF EXISTS ${schemaPrefix}${quoteIdentifier(name)}`, u => u.recreateAssertion(name));
		}
	};

	// Detach maintained tables (`drop maintained`) EARLY — where MV drops ran
	// before — so a detach precedes any column op on that table AND any drop of its
	// former source in the same migration. This is the reshape leg of a re-attach
	// (detach → column ops → re-attach) and the standalone detach transition; the
	// flip's cross-table detach-v2 / attach-v1 pair falls out of this ordering.
	// `nameAtStep` turns the declared table name into the one the table has when the step runs.
	const pushDetaches = (nameAtStep: (declaredName: string) => string): void => {
		for (const alter of diff.tablesToAlter) {
			if (!alter.dropMaintained) continue;
			const table = nameAtStep(alter.tableName);
			pushText(`ALTER TABLE ${schemaPrefix}${quoteIdentifier(table)} DROP MAINTAINED`, u => u.reattachAsBefore(table));
		}
	};

	const pushViewDrops = (): void => {
		for (const viewName of diff.viewsToDrop) {
			pushText(`DROP VIEW IF EXISTS ${schemaPrefix}${quoteIdentifier(viewName)}`, u => u.recreateView(viewName));
		}
	};

	// Tables and views share one set of names, so a rename onto a dropped view's name has to follow
	// that drop. The assertion drops go ahead of it, because a view an assertion reads cannot be
	// dropped. Every detach and view drop goes with it, not only that view's: a body that reads the
	// view must come back after the rename is undone, or undoing the rename rewrites it to read the
	// table. Constraint drops do not move, because the guard on the view's drop already lets it past
	// a rule this plan removes (`SchemaDiff.releasedDrops`).
	//
	// NOTE: that rewrite still happens to a body that reads the view and is not taken off it here: a
	// view or maintained table that stays, or a CHECK or DEFAULT this plan changes after the renames.
	// If a step after the rename fails, the unwind leaves that body reading the table, and the apply
	// reports the schema as partially migrated. The rows are kept.
	const viewDropsFirst = tableRenames.some(r => diff.viewsToDrop.some(view => sameName(view, r.newName)));
	if (viewDropsFirst) {
		pushAssertionDrops();
		pushDetaches(declaredName => preRenameName(tableRenames, declaredName) ?? declaredName);
		pushViewDrops();
		pushTableRenames();
	} else {
		pushTableRenames();
		pushAssertionDrops();
		pushDetaches(declaredName => declaredName);
	}

	const sink: AlterStepSink = { schemaName: schemaName ?? 'main', schemaPrefix, pushText, pushCreate, undo };

	// Constraint drops before every object drop and column change. A rule the declaration removes
	// or changes must not judge a step on the way: a foreign key would refuse its parent's
	// `DROP TABLE`, and a CHECK reading a column would refuse its `RENAME COLUMN`. `DROP CONSTRAINT`
	// resolves by name alone, so nothing has to precede it, and it still comes before every re-add
	// (`ADD CONSTRAINT`, `RENAME CONSTRAINT` onto a dropped name) and before `ALTER PRIMARY KEY`, so a
	// dropped UNIQUE cannot strand a key dependency. A kept foreign key is not dropped, so it still
	// refuses its parent's drop while referencing rows exist, before any rows are lost. When the
	// declaration may still refer to an object it removes, the drops wait for stage 2 instead (see
	// `SchemaDiff.removalsStillReferenced`).
	const constraintDropsFirst = !diff.removalsStillReferenced;
	if (constraintDropsFirst) {
		for (const alter of diff.tablesToAlter) pushConstraintDrops(alter, sink);
	}

	// Drop items (reverse order)
	for (const tableName of diff.tablesToDrop) {
		pushText(`DROP TABLE IF EXISTS ${schemaPrefix}${quoteIdentifier(tableName)}`, u => u.droppedTable(tableName));
	}

	if (!viewDropsFirst) pushViewDrops();

	for (const indexName of diff.indexesToDrop) {
		pushText(`DROP INDEX IF EXISTS ${schemaPrefix}${quoteIdentifier(indexName)}`, u => u.recreateIndex(indexName));
	}

	// Create the new plain tables. A fresh maintained table also rides `tablesToCreate`,
	// but it plans its body as it runs, so it is sorted in with stage 2 of the table
	// alters, as view creates are. Index and assertion creates run last, after the table
	// alters and the maintained re-attaches. See the pushes at the end of this function.
	const plainTableCreates = diff.tablesToCreate.filter(create => !isMaintainedCreate(create.ast));
	const maintainedCreates = diff.tablesToCreate.filter(create => isMaintainedCreate(create.ast));
	pushCreates(orderTableCreates(plainTableCreates, schemaName ?? 'main'), 'table');

	pushTableAlters(diff.tablesToAlter, [...diff.viewsToCreate, ...maintainedCreates], sink, !constraintDropsFirst);

	// Attach / re-attach maintained tables (`set maintained as`) LATE — after every
	// table create/alter and every new view or maintained create, so the target's final shape and
	// the body's sources already exist (and any reshape leg's `drop maintained` +
	// column ops have run). A same-shape re-attach reconciles content in place (a
	// refresh, not a recreate). Built as a synthetic `set maintained as` action and
	// rendered via `astToString`, so the body QueryExpr round-trips exactly — and
	// carried on the step so `apply schema` executes that statement rather than
	// re-parsing the render.
	for (const alter of diff.tablesToAlter) {
		if (!alter.setMaintained) continue;
		const stmt: AST.AlterTableStmt = {
			type: 'alterTable',
			table: schemaName && schemaName !== 'main'
				? { type: 'identifier', name: alter.tableName, schema: schemaName }
				: { type: 'identifier', name: alter.tableName },
			action: {
				// Any `with defaults (…)` rides inside the body select. The `(cols)`
				// rename list rides too when the DECLARED form is explicit (`astToString`
				// renders it; `undefined` ⇒ the bare `set maintained as` implicit form).
				type: 'setMaintained',
				columns: alter.setMaintained.columns,
				select: alter.setMaintained.select,
			},
		};
		const step: MigrationStep = { sql: astToString(stmt), ast: stmt };
		statements.push(undo ? { ...step, ...undo.undoSetMaintained(alter) } : step);
	}

	// Assertion creates LAST — after every table alter and maintained re-attach, so
	// a body sees the final shape of every object. `CREATE ASSERTION` plans its
	// body at build time (see `planAssertionBody`), so a declaration that adds a
	// column and an assertion over that column in the same round would fail if the
	// create ran in the create block, before `ADD COLUMN`. Nothing in a migration
	// depends on an assertion existing, so last is strictly safer. Assertion DROPs
	// stay early (see the top of this function).
	//
	// Index creates ride here for the same reason: `CREATE INDEX` resolves its
	// columns against the live table, so an index over a column this plan adds
	// (`ADD COLUMN`) or renames (`RENAME COLUMN`, declared under the new name) must
	// run after the alter block. Nothing in the alter block depends on a new index
	// existing, and `DROP INDEX` stays early so a version that removes an index
	// together with its column still works.
	pushCreates(diff.indexesToCreate, 'index');
	pushCreates(diff.assertionsToCreate, 'assertion');

	// In-place tag changes on views / indexes. These are leaf metadata writes (no
	// dependency ordering vs the table-alter block). The `?? []` keeps
	// generateMigrationDDL robust against hand-built diffs (some tests construct
	// partial SchemaDiff literals), mirroring `constraintTagsChanges`. A maintained
	// table's tag-only change rides the table-alter block above (`SET TAGS`), not a
	// separate bucket.
	for (const vtc of diff.viewTagsChanges ?? []) {
		const alterView = `ALTER VIEW ${schemaPrefix}${quoteIdentifier(vtc.name)}`;
		pushText(`${alterView} SET TAGS ${tagsBodyToString(vtc.tags)}`, u => u.restoreViewTags(vtc.name, alterView));
	}
	for (const itc of diff.indexTagsChanges ?? []) {
		const alterIndex = `ALTER INDEX ${schemaPrefix}${quoteIdentifier(itc.name)}`;
		pushText(`${alterIndex} SET TAGS ${tagsBodyToString(itc.tags)}`, u => u.restoreIndexTags(itc.name, alterIndex));
	}

	return statements;
}

/**
 * The plain table creates with each one after the tables its foreign keys name, so a module that
 * checks or resolves a foreign key as the child is created sees the parent first. Otherwise
 * declaration order holds, and tables in a cycle keep it.
 *
 * A parent that is not in `creates` gives no edge: one in the catalog already exists, and a
 * maintained create runs later, in stage 2 of `pushTableAlters`. So a module that needs the parent
 * first gets no help when the parent is a new maintained table.
 *
 * NOTE: a table can move ahead of a table its CHECK or DEFAULT reads. Create does not plan those
 * expressions today; if it or a module ever does, add those reads as edges here.
 */
function orderTableCreates(creates: readonly MigrationCreate[], schemaName: string): MigrationCreate[] {
	const keyOf = (create: MigrationCreate): string => {
		const target = createdObjectTarget(create.ast);
		return target ? objectRefKey(target.schema ?? schemaName, target.name) : create.sql;
	};
	return orderDependenciesFirst(creates, keyOf, create => foreignKeyParents(create.ast, schemaName));
}

const isMaintainedCreate = (ast: AST.Statement): boolean =>
	ast.type === 'createMaterializedView' || (ast.type === 'createTable' && ast.maintained !== undefined);

/** What a table or view create creates, in any of its forms. */
function createdObjectTarget(ast: AST.Statement): AST.IdentifierExpr | undefined {
	switch (ast.type) {
		case 'createTable': return ast.table;
		case 'createMaterializedView':
		case 'createView': return ast.view;
		default: return undefined;
	}
}

/**
 * The `objectRefKey`s of the tables and views this diff drops and creates again under the same
 * name: a redefined view, or a table moving to another module. A view hinted to
 * a new name is a different name on each side, so it is not one, and neither is a view replaced by
 * a table, which the two buckets keep apart.
 */
export function objectsRecreatedByDiff(diff: SchemaDiff, schemaName: string): Set<string> {
	const buckets = [[diff.tablesToDrop, diff.tablesToCreate], [diff.viewsToDrop, diff.viewsToCreate]] as const;
	const recreated = new Set<string>();
	for (const [drops, creates] of buckets) {
		const dropped = new Set(drops.map(name => objectRefKey(schemaName, name)));
		for (const { ast } of creates) {
			const target = createdObjectTarget(ast);
			const key = target && objectRefKey(target.schema ?? schemaName, target.name);
			if (key && dropped.has(key)) recreated.add(key);
		}
	}
	return recreated;
}

/** The `objectRefKey`s of {@link SchemaDiff.releasedDrops}. */
export function objectsReleasedByDiff(diff: SchemaDiff, schemaName: string): Set<string> {
	return new Set(diff.releasedDrops.map(name => objectRefKey(schemaName, name)));
}

/** The keys of the tables a table create's foreign keys name, resolved as `extractForeignKeys` does. */
function foreignKeyParents(ast: AST.Statement, schemaName: string): string[] {
	if (ast.type !== 'createTable') return [];
	const ownSchema = ast.table.schema ?? schemaName;
	return [...ast.columns.flatMap(column => column.constraints), ...ast.constraints]
		.flatMap(({ foreignKey }) => foreignKey ? [objectRefKey(foreignKey.schema ?? ownSchema, foreignKey.table)] : []);
}

/** The parts of {@link generateMigrationPlan} a table-alter step is pushed through. */
interface AlterStepSink {
	schemaName: string;
	schemaPrefix: string;
	pushText: (sql: string, undoOf: (u: UndoRenderer) => StepUndo) => void;
	pushCreate: (create: MigrationCreate, kind: CreatedObjectKind) => void;
	undo: UndoRenderer | undefined;
}

/** What stage 2 of {@link pushTableAlters} sorts: one table's steps, or one view or maintained create. */
interface StageTwoItem {
	key: string;
	/** What has to run first. */
	runsAfter: readonly string[];
	/** What should run first, unless that would close a cycle. */
	prefersToRunAfter: readonly string[];
	/** The same, considered only once every item's `prefersToRunAfter` has been. */
	alsoPrefersToRunAfter: readonly string[];
	push: () => void;
}

const alterKey = (alter: TableAlterDiff): string => alter.tableName.toLowerCase();

const quotedAlterTable = (alter: TableAlterDiff, sink: AlterStepSink): string =>
	`${sink.schemaPrefix}${quoteIdentifier(alter.tableName)}`;

/**
 * Emits the table alters in stages that span every table, because an `ALTER` validates what it
 * refers to, and one table's statement can refer to what another table's statement changes.
 * Within one table the steps keep the relative order the stages give them. `DROP CONSTRAINT` runs
 * before the object drops (see {@link pushConstraintDrops}), unless `dropsConstraints` puts it in
 * stage 2 (see {@link SchemaDiff.removalsStillReferenced}).
 *
 *   1. RENAME COLUMN, so every later statement in any table sees post-rename names.
 *   2. Per table: ADD COLUMN, ALTER COLUMN, RENAME CONSTRAINT, [DROP CONSTRAINT,] ALTER PRIMARY KEY.
 *      A table follows the tables its new columns refer to: an inline foreign key or DEFAULT
 *      arrives inside `ADD COLUMN` and cannot wait for stage 3. These stay per table rather than
 *      splitting further, because `ADD COLUMN … references t` checks `t`'s primary key as it
 *      stands, so it has to run after `t`'s own `ALTER PRIMARY KEY`. An inline foreign key listing
 *      only columns its parent already has only prefers to follow the parent, and gives way when
 *      the parent's own new columns need this table first, directly or through a new view or
 *      maintained table whose body names it ({@link TableAlterDiff.addedColumnPreferredReads}).
 *      New views and new maintained tables are sorted in here, because their creates plan the body
 *      as they run. Such a create follows every table's steps, unless a table's new column reads
 *      it, directly or through other declared views: then it goes ahead of that table. It is ordered
 *      after every altered table, not only those it names, because a table it reaches through an
 *      existing view is not in its statement, and `diff schema` plans with no catalog. It also
 *      follows the new views and maintained tables it reaches through declared views
 *      ({@link MigrationCreate.viewReach}).
 *   3. ADD CONSTRAINT, once every table has its columns and key. Two tables' named foreign keys
 *      can point at each other's new columns.
 *   4. DROP COLUMN, once every table's `DROP CONSTRAINT` has cleared the guards that refuse a drop
 *      still referred to. A DEFAULT or generated body has no constraint to drop first, so a table's
 *      drops precede those of the tables its dropped columns' expressions read.
 *   5. SET TAGS, last, because a constraint's tags can name a constraint from stage 3.
 */
function pushTableAlters(alters: readonly TableAlterDiff[], bodyCreates: readonly MigrationCreate[], sink: AlterStepSink, dropsConstraints: boolean): void {
	for (const alter of alters) pushColumnRenames(alter, sink);
	const stageTwo = [...alters.map(a => alterStageTwoItem(a, sink, dropsConstraints)), ...createStageTwoItems(bodyCreates, alters, sink)];
	const preferredTiers = [(i: StageTwoItem) => i.prefersToRunAfter, (i: StageTwoItem) => i.alsoPrefersToRunAfter];
	for (const item of orderDependenciesFirst(stageTwo, i => i.key, i => i.runsAfter, preferredTiers)) item.push();
	for (const alter of alters) pushConstraintAdds(alter, sink);
	for (const alter of orderDependentsFirst(alters, alterKey, a => a.droppedColumnReads ?? [])) pushColumnDrops(alter, sink);
	for (const alter of alters) pushTagChanges(alter, sink);
}

function alterStageTwoItem(alter: TableAlterDiff, sink: AlterStepSink, dropsConstraints: boolean): StageTwoItem {
	return {
		key: alterKey(alter),
		runsAfter: alter.addedColumnReads ?? [],
		prefersToRunAfter: [],
		// Weaker than a create's preference for the tables its body names (see `recordForeignKeyParent`).
		alsoPrefersToRunAfter: alter.addedColumnPreferredReads ?? [],
		push: () => {
			pushColumnAdds(alter, sink);
			pushColumnAlters(alter, sink);
			pushConstraintRenames(alter, sink);
			if (dropsConstraints) pushConstraintDrops(alter, sink);
			pushPrimaryKeyChange(alter, sink);
		},
	};
}

/**
 * A view or maintained create has to follow only the new views and maintained tables it reaches,
 * directly or through declared views, including a view this plan leaves alone: that one cannot be
 * planned until the new object it reads exists. It merely prefers to follow an altered table, because
 * a new column on that table may read the created object. A table it names comes before the rest,
 * which it may not need at all, so that following those cannot block what it does need. The keys can
 * share a sort with table names because tables and views share one namespace.
 *
 * A maintained create undoes as a table, a view create as a view.
 *
 * NOTE: a table a create reaches only through an existing view sits in the weaker tier, so it can lose
 * to another create's unneeded preference and fail with `Column not found`. If that shows up, keep the
 * tables `MigrationCreate.viewReach` passes through, and put them in `prefersToRunAfter`.
 */
function createStageTwoItems(creates: readonly MigrationCreate[], alters: readonly TableAlterDiff[], sink: AlterStepSink): StageTwoItem[] {
	const createKey = (create: MigrationCreate): string => (createdObjectTarget(create.ast)?.name ?? create.sql).toLowerCase();
	const created = new Set(creates.map(createKey));
	const alteredTables = alters.map(alterKey);
	return creates.map(create => {
		const body = plannedBodyOf(create.ast);
		const named = body ? objectsNamedIn(body, sink.schemaName) : [];
		const kind: CreatedObjectKind = create.ast.type === 'createView' ? 'view' : 'table';
		return {
			key: createKey(create),
			runsAfter: (create.viewReach ?? named).filter(name => created.has(name)),
			prefersToRunAfter: named.filter(name => !created.has(name)),
			alsoPrefersToRunAfter: alteredTables,
			push: () => sink.pushCreate(create, kind),
		};
	});
}

/** The body a view or maintained create plans as it runs. */
function plannedBodyOf(ast: AST.Statement): AST.QueryExpr | undefined {
	switch (ast.type) {
		case 'createView':
		case 'createMaterializedView': return ast.select;
		case 'createTable': return ast.maintained?.select;
		default: return undefined;
	}
}

function pushColumnRenames(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const r of alter.columnsToRename) {
		sink.pushText(`ALTER TABLE ${quotedTable} RENAME COLUMN ${quoteIdentifier(r.oldName)} TO ${quoteIdentifier(r.newName)}`,
			() => ({ undo: [`ALTER TABLE ${quotedTable} RENAME COLUMN ${quoteIdentifier(r.newName)} TO ${quoteIdentifier(r.oldName)}`] }));
		sink.undo?.columnRenameLanded(alter.tableName, r);
	}
}

function pushColumnAdds(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const colDef of alter.columnsToAdd) {
		sink.pushText(`ALTER TABLE ${quotedTable} ADD COLUMN ${colDef}`, u => u.dropAddedColumn(alter.tableName, quotedTable, colDef));
	}
}

/**
 * Per column: comparison domain, then default, then nullability, so SET NOT NULL can rely on an
 * already-populated DEFAULT for backfill. The type/collation pair orders internally (see
 * {@link comparisonDomainAlters}), and a retype whose replaced default would veto it is preceded
 * by a DROP DEFAULT (see {@link ColumnAttributeChange.dropStaleDefaultFirst}).
 */
function pushColumnAlters(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const colAlter of alter.columnsToAlter) {
		const quotedCol = quoteIdentifier(colAlter.columnName);
		const alterColumn = `ALTER TABLE ${quotedTable} ALTER COLUMN ${quotedCol}`;
		// A default the retype would choke on and this migration replaces anyway is
		// cleared BEFORE the comparison-domain phase (see `dropStaleDefaultFirst`).
		if (colAlter.dropStaleDefaultFirst) {
			sink.pushText(`${alterColumn} DROP DEFAULT`, u => u.undoDropDefault(alter.tableName, colAlter.columnName, alterColumn));
		}
		// SET DATA TYPE / SET COLLATE lead the per-column phase (both are
		// comparison-domain changes), before DEFAULT / NOT NULL.
		for (const s of comparisonDomainAlters(quotedTable, quotedCol, colAlter)) {
			sink.pushText(s.sql, u => s.attribute === 'dataType'
				? u.retypedColumn(alter.tableName, colAlter.columnName)
				: u.undoSetCollation(alter.tableName, colAlter.columnName, alterColumn));
		}
		if (colAlter.defaultValue !== undefined) {
			if (colAlter.defaultValue === null) {
				// Already dropped above when it preceded the retype.
				if (!colAlter.dropStaleDefaultFirst) {
					sink.pushText(`${alterColumn} DROP DEFAULT`, u => u.undoDropDefault(alter.tableName, colAlter.columnName, alterColumn));
				}
			} else {
				// After `dropStaleDefaultFirst` the column reaches this step with no
				// default — the stale one was cleared earlier in this phase — so the
				// reversal is a plain DROP DEFAULT, not the pre-apply default (Rule 1).
				sink.pushText(`${alterColumn} SET DEFAULT ${expressionToString(colAlter.defaultValue)}`, u => colAlter.dropStaleDefaultFirst
					? { undo: [`${alterColumn} DROP DEFAULT`] }
					: u.undoSetDefault(alter.tableName, colAlter.columnName, alterColumn));
			}
		}
		if (colAlter.notNull !== undefined) {
			sink.pushText(colAlter.notNull ? `${alterColumn} SET NOT NULL` : `${alterColumn} DROP NOT NULL`,
				() => ({ undo: [colAlter.notNull ? `${alterColumn} DROP NOT NULL` : `${alterColumn} SET NOT NULL`] }));
		}
	}
}

/** RENAME frees a name before any re-add. */
function pushConstraintRenames(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const r of alter.constraintsToRename ?? []) {
		sink.pushText(`ALTER TABLE ${quotedTable} RENAME CONSTRAINT ${quoteIdentifier(r.oldName)} TO ${quoteIdentifier(r.newName)}`,
			() => ({ undo: [`ALTER TABLE ${quotedTable} RENAME CONSTRAINT ${quoteIdentifier(r.newName)} TO ${quoteIdentifier(r.oldName)}`] }));
		sink.undo?.constraintRenameLanded(alter.tableName, r);
	}
}

/**
 * Usually runs before every column change, with only the table renames in force, so the undo re-adds
 * the constraint with its pre-apply column names: by the time it runs, the plan's column renames have
 * been taken back. The undo renderer is told of each drop because the drop frees the name for a later
 * `ADD COLUMN` CHECK mint.
 */
function pushConstraintDrops(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const name of alter.constraintsToDrop ?? []) {
		sink.pushText(`ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quoteIdentifier(name)}`, u => u.readdConstraint(alter.tableName, name, quotedTable));
		sink.undo?.constraintDropLanded(alter.tableName, name);
	}
}

function pushPrimaryKeyChange(alter: TableAlterDiff, sink: AlterStepSink): void {
	if (!alter.primaryKeyChange) return;
	const quotedTable = quotedAlterTable(alter, sink);
	const pkCols = alter.primaryKeyChange.newPkColumns
		.map(c => {
			let s = quoteIdentifier(c.name);
			if (c.direction === 'desc') s += ' desc';
			return s;
		})
		.join(', ');
	sink.pushText(`ALTER TABLE ${quotedTable} ALTER PRIMARY KEY (${pkCols})`, u => u.restorePrimaryKey(alter.tableName, quotedTable));
}

/** A new UNIQUE / FK may align with the new key. CHECK adds apply in place; UNIQUE / FK adds depend on module ADD CONSTRAINT support (see {@link TableAlterDiff.constraintsToAdd}). */
function pushConstraintAdds(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const frag of alter.constraintsToAdd ?? []) {
		sink.pushText(`ALTER TABLE ${quotedTable} ADD ${frag}`, u => u.dropAddedConstraint(quotedTable, frag));
	}
}

function pushColumnDrops(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	for (const colName of alter.columnsToDrop) {
		sink.pushText(`ALTER TABLE ${quotedTable} DROP COLUMN ${quoteIdentifier(colName)}`, u => u.droppedColumn(alter.tableName, colName));
	}
}

/** Lands on the post-structural column / constraint set: a tag set emitted alongside a RENAME COLUMN targets the post-rename name. Whole-set replacement; an empty set clears. */
function pushTagChanges(alter: TableAlterDiff, sink: AlterStepSink): void {
	const quotedTable = quotedAlterTable(alter, sink);
	if (alter.tableTagsChange !== undefined) {
		// A maintained table's tag edit must use ALTER MATERIALIZED VIEW (fires
		// materialized_view_modified so a store catalog re-persists; the ALTER
		// TABLE handler rejects a tag action on a maintained table). See
		// `TableAlterDiff.maintainedTags`.
		const tagVerb = alter.maintainedTags ? 'ALTER MATERIALIZED VIEW' : 'ALTER TABLE';
		sink.pushText(`${tagVerb} ${quotedTable} SET TAGS ${tagsBodyToString(alter.tableTagsChange)}`, u => u.restoreTableTags(alter.tableName, `${tagVerb} ${quotedTable}`));
	}
	for (const colAlter of alter.columnsToAlter) {
		if (colAlter.tags === undefined) continue;
		const alterColumn = `ALTER TABLE ${quotedTable} ALTER COLUMN ${quoteIdentifier(colAlter.columnName)}`;
		sink.pushText(`${alterColumn} SET TAGS ${tagsBodyToString(colAlter.tags)}`, u => u.restoreColumnTags(alter.tableName, colAlter.columnName, alterColumn));
	}
	for (const ctc of alter.constraintTagsChanges ?? []) {
		const alterConstraint = `ALTER TABLE ${quotedTable} ALTER CONSTRAINT ${quoteIdentifier(ctc.constraintName)}`;
		sink.pushText(`${alterConstraint} SET TAGS ${tagsBodyToString(ctc.tags)}`, u => u.restoreConstraintTags(alter.tableName, ctc.constraintName, alterConstraint));
	}
}

/** The reversal half of a {@link MigrationStep}: the statements that undo it, or why none can. */
type StepUndo = { readonly undo: readonly string[] } | { readonly irreversible: string; readonly destroys?: DestroyedData };

/** A step that changed nothing, so nothing has to be put back. */
const NOTHING_TO_UNDO: StepUndo = { undo: [] };

/** What a create-bucket step makes; its undo names the matching `DROP`. */
type CreatedObjectKind = 'table' | 'view' | 'index' | 'assertion';

/** Case-insensitive identifier equality — how the catalog and the rename walkers compare names. */
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The pre-apply spelling of a name as spelled NOW, given the renames in force:
 * the old name when a rename landed on it, the name itself when none touched it,
 * and `undefined` when a rename vacated it — nothing pre-apply answers to it any more.
 */
function preRenameName(renames: ReadonlyArray<ColumnRenameOp>, currentName: string): string | undefined {
	const landed = renames.find(r => sameName(r.newName, currentName));
	if (landed) return landed.oldName;
	return renames.some(r => sameName(r.oldName, currentName)) ? undefined : currentName;
}

/** A rename of something inside a table, remembered with the table's CURRENT (post-table-rename) spelling. */
interface InTableRename extends ColumnRenameOp {
	table: string;
}

/**
 * Renders each migration step's undo from the pre-apply catalog. The two rules
 * {@link MigrationStep.undo} states are what every arm below honours:
 *
 * **Rule 1 — spell the target the way the forward step did.** The unwind runs in
 * reverse, so when a step's undo runs every later step has already been taken back
 * and the catalog is in the state the step itself left behind. The plan is pushed in
 * execution order and this renderer is told about each rename as its step lands
 * (`tableRenamesLanded`, `columnRenameLanded`, `constraintRenameLanded`), so every
 * catalog lookup goes through exactly the renames in force at that step — a later
 * `ALTER TABLE t …` step's undo names the post-rename `t`, and finds the pre-apply
 * table under its old name.
 *
 * **Rule 2 — forward-apply the renames in force to anything taken from the catalog.**
 * A restored constraint / view / assertion / derivation body, a column default and
 * the old primary key are spelled with pre-rename names in the catalog; by Rule 1
 * those renames are still in force when the undo runs, so {@link replayRenames}
 * applies them forward — through the same `renameTableInAst` /
 * `renameColumnInAst` / `renameColumnInCheckExpression` walkers the live rename
 * propagation uses — before the body is emitted. This is the differ's
 * rename-reconciled comparison (`reconciledDeclaredBody`) pointed the other way.
 * Only renames whose steps PRECEDE this one count: a view dropped before the
 * column-rename phase is restored with the old column names, because by the time
 * its undo runs the column rename has already been reversed.
 *
 * Two policies keep the plan generator total over hand-built inputs:
 *   - a target the pre-apply catalog does not mention undoes to nothing — the
 *     forward step either is a no-op (`IF EXISTS`) or fails before changing anything;
 *   - a catalog entry that lacks what its restore needs (no body AST, DDL that does
 *     not parse) is reported as `irreversible` with the reason, never thrown.
 *
 * NOTE: the undo is rendered eagerly for every step at plan time, so once the apply
 * path passes its catalog every apply pays it; the only non-trivial per-step cost is
 * one small parse on the fragment arms (dropped index, added column / constraint).
 * If plan generation ever shows up in profiles, render lazily on the failure path.
 */
class UndoRenderer {
	private readonly tables = new Map<string, CatalogTable>();
	private readonly views = new Map<string, CatalogView>();
	private readonly indexes = new Map<string, CatalogIndex>();
	private readonly assertions = new Map<string, CatalogAssertion>();
	private readonly resolveRef: ResolveObjectRef;
	private tableRenames: ReadonlyArray<RenameOp> = [];
	private readonly columnRenames: InTableRename[] = [];
	private readonly constraintRenames: InTableRename[] = [];
	private readonly constraintNamesHeldByTable = new Map<string, Set<string>>();

	constructor(
		private readonly schemaName: string,
		private readonly schemaPrefix: string,
		actual: SchemaCatalog,
	) {
		for (const t of actual.tables ?? []) this.tables.set(t.name.toLowerCase(), t);
		for (const v of actual.views ?? []) this.views.set(v.name.toLowerCase(), v);
		// NOTE: an index name is unique per table, not per schema, and the plan's
		// `DROP INDEX` names it bare — so the first entry wins here, as it does there.
		// If `indexesToDrop` ever carries the owning table, key this map by both.
		for (const i of actual.indexes ?? []) if (!this.indexes.has(i.name.toLowerCase())) this.indexes.set(i.name.toLowerCase(), i);
		for (const a of actual.assertions ?? []) this.assertions.set(a.name.toLowerCase(), a);
		this.resolveRef = singleSchemaObjectRefResolver(schemaName);
	}

	// --- Rename bookkeeping (Rule 1) ---

	tableRenamesLanded(tableRenames: ReadonlyArray<RenameOp>): void {
		this.tableRenames = tableRenames;
	}

	columnRenameLanded(table: string, r: ColumnRenameOp): void {
		this.columnRenames.push({ table, oldName: r.oldName, newName: r.newName });
	}

	constraintRenameLanded(table: string, r: ColumnRenameOp): void {
		this.constraintRenames.push({ table, oldName: r.oldName, newName: r.newName });
	}

	/** Frees the name for a later `ADD COLUMN` CHECK mint, as the forward drop does. */
	constraintDropLanded(table: string, name: string): void {
		this.constraintNamesHeld(table).delete(name.toLowerCase());
	}

	// --- Arms ---

	dropCreated(create: MigrationCreate, kind: CreatedObjectKind): StepUndo {
		const name = createdObjectName(create.ast, kind);
		if (name === undefined) return this.cannotUndo(create.sql, `its statement is not a create ${kind}`);
		const verb = { table: 'DROP TABLE', view: 'DROP VIEW', index: 'DROP INDEX', assertion: 'DROP ASSERTION' }[kind];
		return { undo: [`${verb} IF EXISTS ${this.schemaPrefix}${quoteIdentifier(name)}`] };
	}

	/** Looked up through the renames in force (Rule 1): a module move that also renames the table drops it under its new name. */
	droppedTable(table: string): StepUndo {
		if (!this.tableNow(table)) return NOTHING_TO_UNDO;
		return {
			irreversible: `dropping table "${table}" also discards its rows, and no statement can bring them back`,
			destroys: { kind: 'table', table },
		};
	}

	droppedColumn(table: string, column: string): StepUndo {
		if (!this.columnNow(table, column)) return NOTHING_TO_UNDO;
		return {
			irreversible: `dropping column "${column}" from table "${table}" discards the values stored in it, and no statement can bring them back`,
			destroys: { kind: 'column', table, column },
		};
	}

	// NOTE: accepted tradeoff — every retype counts as data loss, so a lossless widening (integer → real) also needs allow_destructive and is not undone on failure; one rule weighed over a per-type-pair conversion table; revisit if users ask to retype without the flag (refine here, and the gate follows).
	retypedColumn(table: string, column: string): StepUndo {
		if (!this.columnNow(table, column)) return NOTHING_TO_UNDO;
		return {
			irreversible: `changing the type of column "${column}" in table "${table}" converts the values stored in it, and a conversion can lose information that no statement can bring back`,
			destroys: { kind: 'retype', table, column },
		};
	}

	recreateAssertion(name: string): StepUndo {
		const assertion = this.assertions.get(name.toLowerCase());
		if (!assertion) return NOTHING_TO_UNDO;
		if (!assertion.check) return this.cannotUndo(`DROP ASSERTION ${name}`, 'the pre-apply catalog carries no CHECK body for it');
		const check = cloneExpr(assertion.check);
		this.replayRenames(check, undefined, {});
		const stmt: AST.CreateAssertionStmt = { type: 'createAssertion', name: { type: 'identifier', name: assertion.name }, ifNotExists: false, check };
		return { undo: [createAssertionToString(applyAssertionSchemaDefault(stmt, this.schemaName))] };
	}

	recreateView(name: string): StepUndo {
		const view = this.views.get(name.toLowerCase());
		if (!view) return NOTHING_TO_UNDO;
		if (!view.select) return this.cannotUndo(`DROP VIEW ${name}`, 'the pre-apply catalog carries no body for it');
		const select = cloneQueryExpr(view.select);
		this.replayRenames(select, undefined, {});
		const stmt: AST.CreateViewStmt = {
			type: 'createView',
			view: { type: 'identifier', name: view.name },
			ifNotExists: false,
			columns: view.columns ? [...view.columns] : undefined,
			select,
			tags: view.tags ? { ...view.tags } : undefined,
		};
		return { undo: [createViewToString(applyViewSchemaDefault(stmt, this.schemaName))] };
	}

	recreateIndex(name: string): StepUndo {
		const index = this.indexes.get(name.toLowerCase());
		if (!index) return NOTHING_TO_UNDO;
		// The catalog carries no structured index shape, only `generateIndexDDL`'s
		// text — re-parsed here with the real parser rather than sliced.
		const parsed = parseStatement(index.ddl);
		if (!parsed.ok) return this.cannotUndo(`DROP INDEX ${name}`, `its recorded DDL does not parse (${parsed.reason})`);
		if (parsed.stmt.type !== 'createIndex') return this.cannotUndo(`DROP INDEX ${name}`, 'its recorded DDL is not a create index statement');
		const recreate: AST.CreateIndexStmt = {
			...parsed.stmt,
			ifNotExists: false,
			index: { type: 'identifier', name: index.name },
			table: { type: 'identifier', name: this.tableNameNow(index.tableName) },
		};
		if (recreate.where) this.replayRenames(recreate.where, undefined, { schemaAuthoredBody: true });
		return { undo: [createIndexToString(applyIndexDefaults(recreate, this.schemaName))] };
	}

	/** Undo of `DROP MAINTAINED`: the derivation the table carried before the apply. */
	reattachAsBefore(table: string): StepUndo {
		const maintained = this.tableNow(table)?.maintained;
		if (!maintained) return NOTHING_TO_UNDO;
		return this.setMaintainedFrom(maintained, table);
	}

	/**
	 * Undo of `SET MAINTAINED`. The table is plain at this step when it never was
	 * maintained OR when this same plan detached it earlier (the reshape leg:
	 * `drop maintained` → column ops → re-attach); either way the attach undoes to
	 * a detach, and the earlier detach's own undo restores the original derivation.
	 * A same-shape re-attach (no detach) replaced the derivation in place, so its
	 * undo re-attaches the pre-apply one.
	 */
	undoSetMaintained(alter: TableAlterDiff): StepUndo {
		const actual = this.tableNow(alter.tableName);
		if (!actual) return NOTHING_TO_UNDO;
		if (!actual.maintained || alter.dropMaintained) {
			return { undo: [`ALTER TABLE ${this.schemaPrefix}${quoteIdentifier(alter.tableName)} DROP MAINTAINED`] };
		}
		return this.setMaintainedFrom(actual.maintained, alter.tableName);
	}

	readdConstraint(table: string, name: string, quotedTable: string): StepUndo {
		// `constraintsToDrop` carries pre-apply names (a renamed constraint is never
		// also dropped), so the lookup is direct rather than through the renames. An
		// unnamed constraint is dropped by its stored auto-name, and re-added under it.
		const actual = this.tableNow(table);
		const constraint = actual?.namedConstraints?.find(c => sameName(c.name, name))
			?? actual?.unnamedConstraints?.find(c => c.name !== undefined && sameName(c.name, name));
		if (!constraint) return NOTHING_TO_UNDO;
		if (!constraint.bodyAst) return this.cannotUndo(`DROP CONSTRAINT ${name}`, 'the pre-apply catalog carries no body for it');
		const body = this.forwardRenamedConstraint(constraint.bodyAst, table);
		const fragment = tableConstraintsToString([{ ...body, name: constraint.name, tags: constraint.tags ? { ...constraint.tags } : undefined }]);
		return { undo: [`ALTER TABLE ${quotedTable} ADD ${fragment}`] };
	}

	restorePrimaryKey(table: string, quotedTable: string): StepUndo {
		const actual = this.tableNow(table);
		if (!actual) return NOTHING_TO_UNDO;
		if (actual.primaryKey.length === 0) return this.cannotUndo(`ALTER PRIMARY KEY on ${table}`, 'the pre-apply catalog records no primary key for it');
		const cols = actual.primaryKey
			.map(pk => quoteIdentifier(this.columnNameNow(table, pk.columnName)) + (pk.desc ? ' desc' : ''))
			.join(', ');
		return { undo: [`ALTER TABLE ${quotedTable} ALTER PRIMARY KEY (${cols})`] };
	}

	/**
	 * The module's `DROP COLUMN` does not prune a CHECK over the column, and the guard that
	 * would refuse a user's drop stands down during an unwind, so an inline CHECK left in place
	 * would outlive its column. Those go first, newest first. An inline UNIQUE or FK needs no
	 * statement: the module's `DROP COLUMN` prunes it (`shiftSchemaIndicesForDrop`).
	 */
	dropAddedColumn(table: string, quotedTable: string, colDef: string): StepUndo {
		const parsed = parseStatement(`alter table "x" add column ${colDef}`);
		if (!parsed.ok) return this.cannotUndo(`ADD COLUMN ${colDef}`, `the column definition does not parse (${parsed.reason})`);
		const action = parsed.stmt.type === 'alterTable' ? parsed.stmt.action : undefined;
		if (action?.type !== 'addColumn') return this.cannotUndo(`ADD COLUMN ${colDef}`, 'the column definition does not parse as one');
		const dropChecks = extractColumnLevelCheckConstraints(action.column, this.constraintNamesHeld(table))
			.reverse()
			.map(check => `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quoteIdentifier(check.name)}`);
		return { undo: [...dropChecks, `ALTER TABLE ${quotedTable} DROP COLUMN ${quoteIdentifier(action.column.name)}`] };
	}

	dropAddedConstraint(quotedTable: string, fragment: string): StepUndo {
		const parsed = parseStatement(`alter table "x" add ${fragment}`);
		if (!parsed.ok) return this.cannotUndo(`ADD ${fragment}`, `the constraint fragment does not parse (${parsed.reason})`);
		const action = parsed.stmt.type === 'alterTable' ? parsed.stmt.action : undefined;
		if (action?.type !== 'addConstraint') return this.cannotUndo(`ADD ${fragment}`, 'the fragment does not parse as a constraint');
		if (!action.constraint.name) return this.cannotUndo(`ADD ${fragment}`, 'the constraint has no name to drop it by');
		return { undo: [`ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quoteIdentifier(action.constraint.name)}`] };
	}

	/** Undo of `DROP DEFAULT`: put the pre-apply default back, or nothing when there was none. */
	undoDropDefault(table: string, column: string, alterColumn: string): StepUndo {
		const prior = this.priorDefaultText(table, column);
		return { undo: prior ? [`${alterColumn} SET DEFAULT ${prior}`] : [] };
	}

	/** Undo of `SET DEFAULT e`: the pre-apply default, or `DROP DEFAULT` when the column had none. */
	undoSetDefault(table: string, column: string, alterColumn: string): StepUndo {
		const prior = this.priorDefaultText(table, column);
		if (prior === undefined) return NOTHING_TO_UNDO;
		return { undo: [prior === null ? `${alterColumn} DROP DEFAULT` : `${alterColumn} SET DEFAULT ${prior}`] };
	}

	undoSetCollation(table: string, column: string, alterColumn: string): StepUndo {
		const actual = this.columnNow(table, column);
		if (!actual) return NOTHING_TO_UNDO;
		return { undo: [`${alterColumn} SET COLLATE ${actual.collation || 'BINARY'}`] };
	}

	restoreTableTags(table: string, alterTable: string): StepUndo {
		const actual = this.tableNow(table);
		return actual ? restoreTags(alterTable, actual.tags) : NOTHING_TO_UNDO;
	}

	restoreColumnTags(table: string, column: string, alterColumn: string): StepUndo {
		const actual = this.columnNow(table, column);
		return actual ? restoreTags(alterColumn, actual.tags) : NOTHING_TO_UNDO;
	}

	restoreConstraintTags(table: string, constraint: string, alterConstraint: string): StepUndo {
		const actual = this.constraintNow(table, constraint);
		return actual ? restoreTags(alterConstraint, actual.tags) : NOTHING_TO_UNDO;
	}

	restoreViewTags(view: string, alterView: string): StepUndo {
		const actual = this.views.get(view.toLowerCase());
		return actual ? restoreTags(alterView, actual.tags) : NOTHING_TO_UNDO;
	}

	restoreIndexTags(index: string, alterIndex: string): StepUndo {
		const actual = this.indexes.get(index.toLowerCase());
		return actual ? restoreTags(alterIndex, actual.tags) : NOTHING_TO_UNDO;
	}

	// --- Catalog lookups through the renames in force (Rule 1) ---

	/**
	 * The lowercased constraint names a table holds at its next `ADD COLUMN` step: what that
	 * step's CHECK mint disambiguates against. Seeded from the pre-apply catalog, less each name
	 * a `DROP CONSTRAINT` frees (`constraintDropLanded`); the drops usually run before every
	 * `ADD COLUMN`, and when they wait for stage 2 they follow all of their table's. That is
	 * accurate because every phase that renames or adds a constraint comes after the table's
	 * `ADD COLUMN` steps. The set then lives for the plan, so a later `ADD COLUMN` sees what
	 * earlier ones installed.
	 *
	 * NOTE: a `create unique index _check_d` also takes that name from the forward mint, but
	 * the UNIQUE it derives is in neither catalog constraint list and `CatalogIndex` has no
	 * unique flag. The prediction then misses, the undo fails, and the apply reports the schema
	 * as not restored, which is honest. If `CatalogIndex` gains a unique flag, seed from it.
	 */
	private constraintNamesHeld(currentTable: string): Set<string> {
		const key = currentTable.toLowerCase();
		const existing = this.constraintNamesHeldByTable.get(key);
		if (existing) return existing;
		const held = new Set<string>();
		const actual = this.tableNow(currentTable);
		for (const c of [...(actual?.namedConstraints ?? []), ...(actual?.unnamedConstraints ?? [])]) {
			if (c.name) held.add(c.name.toLowerCase());
		}
		this.constraintNamesHeldByTable.set(key, held);
		return held;
	}

	/**
	 * The pre-apply table a CURRENT table name denotes. A name a rename in force
	 * vacated (and nothing was renamed onto) denotes no pre-apply table: whatever
	 * sits under it now, this plan created.
	 */
	private tableNow(currentName: string): CatalogTable | undefined {
		const actualName = preRenameName(this.tableRenames, currentName);
		return actualName === undefined ? undefined : this.tables.get(actualName.toLowerCase());
	}

	/** The current spelling of a pre-apply table name. */
	private tableNameNow(actualName: string): string {
		return this.tableRenames.find(r => sameName(r.oldName, actualName))?.newName ?? actualName;
	}

	/** The pre-apply column a CURRENT column name denotes (both names as spelled now); see `tableNow` for a vacated name. */
	private columnNow(currentTable: string, currentColumn: string): CatalogTable['columns'][number] | undefined {
		const table = this.tableNow(currentTable);
		if (!table) return undefined;
		const actualName = preRenameName(this.columnRenames.filter(r => sameName(r.table, currentTable)), currentColumn);
		return actualName === undefined ? undefined : table.columns.find(c => sameName(c.name, actualName));
	}

	/** The current spelling of a pre-apply column name. */
	private columnNameNow(currentTable: string, actualColumn: string): string {
		return this.columnRenames.find(r => sameName(r.table, currentTable) && sameName(r.oldName, actualColumn))?.newName ?? actualColumn;
	}

	private constraintNow(currentTable: string, currentName: string): CatalogTable['namedConstraints'][number] | undefined {
		const table = this.tableNow(currentTable);
		if (!table) return undefined;
		const actualName = preRenameName(this.constraintRenames.filter(r => sameName(r.table, currentTable)), currentName);
		return actualName === undefined ? undefined : table.namedConstraints?.find(c => sameName(c.name, actualName));
	}

	// --- Catalog-sourced bodies with the renames in force applied forward (Rule 2) ---

	// NOTE: the re-attach derives the rows from the body, so a stale derivation whose body no
	// longer compiles (its source dropped, or a column it reads dropped) cannot be put back: the
	// undo fails and the apply reports the schema partially migrated. Restoring it needs an undo
	// that records the derivation stale without deriving (bug-apply-undo-cannot-reattach-stale-derivation).
	private setMaintainedFrom(maintained: NonNullable<CatalogTable['maintained']>, table: string): StepUndo {
		if (!maintained.select) return this.cannotUndo(`the derivation of ${table}`, 'the pre-apply catalog carries no body for it');
		const select = cloneQueryExpr(maintained.select);
		this.replayRenames(select, undefined, {});
		const stmt: AST.AlterTableStmt = {
			type: 'alterTable',
			table: this.schemaName !== 'main'
				? { type: 'identifier', name: table, schema: this.schemaName }
				: { type: 'identifier', name: table },
			action: { type: 'setMaintained', columns: maintained.columns, select },
		};
		return { undo: [astToString(stmt)] };
	}

	/** The pre-apply DEFAULT of a column, rendered: `null` when it had none, `undefined` when the column is unknown. */
	private priorDefaultText(table: string, column: string): string | null | undefined {
		const actual = this.columnNow(table, column);
		if (!actual) return undefined;
		if (!actual.defaultValue) return null;
		const expr = cloneExpr(actual.defaultValue);
		this.replayRenames(expr, table, { rowImageContext: { contextVariables: catalogContextVariables(this.tableNow(table)) }, schemaAuthoredBody: true });
		return expressionToString(expr);
	}

	/**
	 * A clone of a pre-apply constraint body with the renames in force applied
	 * forward — the inverse of `reconciledDeclaredBody`, arm for arm: a CHECK's
	 * expression through the walkers (owning-table column renames seeded, other
	 * tables' by scope); a UNIQUE's column list; an FK's local list, its parent's
	 * column list under the parent's CURRENT name, then the parent name itself.
	 */
	private forwardRenamedConstraint(tc: AST.TableConstraint, owner: string): AST.TableConstraint {
		switch (tc.type) {
			case 'check': {
				const clone: AST.TableConstraint = { ...tc, expr: tc.expr ? cloneExpr(tc.expr) : undefined };
				if (clone.expr) {
					this.replayRenames(clone.expr, owner,
						{ rowImageContext: { contextVariables: catalogContextVariables(this.tableNow(owner)) }, schemaAuthoredBody: true });
				}
				return clone;
			}
			case 'unique': {
				const clone: AST.TableConstraint = { ...tc, columns: tc.columns?.map(c => ({ ...c })) };
				this.forwardRenameColumnList(clone.columns, owner);
				return clone;
			}
			case 'foreignKey': {
				const clone: AST.TableConstraint = {
					...tc,
					columns: tc.columns?.map(c => ({ ...c })),
					foreignKey: tc.foreignKey
						? { ...tc.foreignKey, columns: tc.foreignKey.columns ? [...tc.foreignKey.columns] : undefined }
						: tc.foreignKey,
				};
				this.forwardRenameColumnList(clone.columns, owner);
				const fk = clone.foreignKey;
				// Renames are within-schema, so a cross-schema parent is left alone.
				if (fk && (!fk.schema || sameName(fk.schema, this.schemaName))) {
					const parentNow = this.tableNameNow(fk.table);
					if (fk.columns) {
						for (let i = 0; i < fk.columns.length; i++) fk.columns[i] = this.columnNameNow(parentNow, fk.columns[i]);
					}
					fk.table = parentNow;
				}
				return clone;
			}
			default:
				return tc;
		}
	}

	private forwardRenameColumnList(columns: Array<{ name: string; direction?: 'asc' | 'desc' }> | undefined, table: string): void {
		for (const col of columns ?? []) col.name = this.columnNameNow(table, col.name);
	}

	/**
	 * Applies the renames in force to a body in place, in plan order: every table
	 * rename first (they land together, before any column rename), then each column rename as its
	 * step landed. Each call goes through the walker the live propagation uses for
	 * that body kind: a body OWNED by a table (a CHECK, a column default — `owner`
	 * set) takes the owning table's renames through the seeded CHECK walker in
	 * `'own'` row-image mode and other tables' renames through the plain scope walk
	 * in `'foreign'` mode; a free body (a view, assertion or derivation body, an
	 * index predicate) takes every rename through the plain walk in `'none'` mode.
	 * `tableOpts` is the body kind's `renameTableInAst` options, exactly as the
	 * matching `renameTableIn*` helper passes them; an owned body's carry the owning
	 * table's mutation-context variables, which the column walks take too.
	 */
	private replayRenames(node: AST.AstNode, owner: string | undefined, tableOpts: TableRenameOpts): void {
		const contextVariables = tableOpts.rowImageContext?.contextVariables ?? NO_CONTEXT_VARIABLES;
		for (const r of this.tableRenames) {
			renameTableInAst(node, {
				oldName: r.oldName, newName: r.newName, schemaName: this.schemaName,
				resolve: this.resolveRef, resolveAfter: this.resolveRef,
			}, tableOpts);
		}
		this.columnRenames.forEach((r, replayedSoFar) => {
			const targetKey = objectRefKey(this.schemaName, r.table);
			const resolveColumn = this.columnResolverAfter(replayedSoFar);
			if (owner !== undefined && sameName(r.table, owner)) {
				renameColumnInCheckExpression(node, owner, r.oldName, r.newName, this.resolveRef, targetKey, { kind: 'own', contextVariables }, resolveColumn);
			} else {
				renameColumnInAst(node, r.table, r.oldName, r.newName, this.resolveRef, targetKey,
					owner !== undefined ? { kind: 'foreign', contextVariables } : 'none', resolveColumn);
			}
		});
	}

	/**
	 * Column-existence resolver for the scope-aware walks in {@link replayRenames}:
	 * "does this FROM source expose this column?" answered against the pre-apply
	 * catalog with the first `applied` column renames in force — the world the
	 * matching live rename statement ran in. Cross-schema sources and views answer
	 * false, as the differ's declared-side resolver does (conservative: worst case a
	 * ref that would have bound to an inner source is rewritten too).
	 */
	private columnResolverAfter(applied: number): ResolveColumnInSource {
		const inForce = this.columnRenames.slice(0, applied);
		return (schema, table, column) => {
			if (schema !== this.schemaName.toLowerCase()) return false;
			const actual = this.tableNow(table);
			if (!actual) return false;
			const onTable = inForce.filter(r => sameName(r.table, table));
			return actual.columns.some(c => sameName(onTable.find(r => sameName(r.oldName, c.name))?.newName ?? c.name, column));
		};
	}

	private cannotUndo(what: string, why: string): StepUndo {
		warnLog(`No undo for migration step ${what}: ${why}`);
		return { irreversible: `${what} cannot be undone: ${why}` };
	}
}

/** `<prefix> SET TAGS (<pre-apply tags>)`; an absent or empty set restores "no tags" as the explicit clear form. */
function restoreTags(prefix: string, tags: Readonly<Record<string, SqlValue>> | undefined): StepUndo {
	return { undo: [`${prefix} SET TAGS ${tagsBodyToString(tags ? { ...tags } : undefined)}`] };
}

/** The name a create statement gives the object it makes, when it is a create of `kind`. */
function createdObjectName(ast: AST.Statement | undefined, kind: CreatedObjectKind): string | undefined {
	if (!ast) return undefined;
	switch (ast.type) {
		case 'createTable': return kind === 'table' ? ast.table.name : undefined;
		case 'createMaterializedView': return kind === 'table' ? ast.view.name : undefined;
		case 'createView': return kind === 'view' ? ast.view.name : undefined;
		case 'createIndex': return kind === 'index' ? ast.index.name : undefined;
		case 'createAssertion': return kind === 'assertion' ? ast.name.name : undefined;
		default: return undefined;
	}
}

/** A parse that reports failure as data: the undo renderer must stay total over hand-built input. */
function parseStatement(sql: string): { ok: true; stmt: AST.Statement } | { ok: false; reason: string } {
	try {
		return { ok: true, stmt: new Parser().parse(sql) };
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	}
}
