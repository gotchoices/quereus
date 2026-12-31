/**
 * The catalog store: how a table / view / materialized view / assertion's DDL text is turned
 * into a persisted entry, written, compared, reloaded and removed, plus the
 * durable bookkeeping that lives beside it (the clean-shutdown marker, the
 * stale-materialized-view set and the record of unverified constraints).
 *
 * Second layer of the store-module chain:
 *   StoreModuleBase -> StoreModuleCatalog -> StoreModuleSchemaSync -> StoreModuleIndex
 *   -> StoreModuleAlterColumn -> StoreModuleAlter -> StoreModuleRename -> StoreModule
 */

import type { CatalogObject, CatalogObjectKind, Database, IntegrityAssertionSchema, MaintainedTableSchema, TableSchema, ViewSchema } from '@quereus/quereus';
import {
	QuereusError,
	StatusCode,
	BUILTIN_SEMANTICS_EDITION,
	exposedImplicitIndexes,
	generateAssertionDDL,
	generateIndexDDL,
	generateIndexTagsDDL,
	generateMaintainedTableDDL,
	generateTableDDL,
	generateViewDDL,
	isHiddenImplicitIndex,
	isImplicitCoveringIndex,
	isMaintainedTable,
} from '@quereus/quereus';
import {
	CLEAN_SHUTDOWN_META_NAME,
	MV_RULES_LOADED_META_NAME,
	STALE_MVS_META_NAME,
	buildAssertionCatalogKey,
	buildCatalogKey,
	buildCatalogScanBounds,
	buildDroppedColumnNoteKey,
	buildMaterializedViewCatalogKey,
	buildMetaCatalogKey,
	buildViewCatalogKey,
	classifyCatalogKey,
	parseMaterializedViewCatalogKey,
} from './key-builder.js';
import { bytesEqual } from './bytes.js';
import { assertNoUnpairedSurrogate } from './encoding.js';
import { ConstraintVerificationRecord, verificationKey, type DoubtEntry, type UnverifiedNames } from './constraint-verification-record.js';
import type { WriteOptions } from './kv-store.js';
import { StoreModuleBase } from './store-module-base.js';

/** A catalog entry as it is or would be stored: the store key and its persisted DDL text. */
export interface CatalogEntry {
	key: Uint8Array;
	ddl: string;
}

/** The JSON content of the clean-shutdown marker and of the durable stale-MV set. */
interface StaleMvEntry {
	/** The {@link BUILTIN_SEMANTICS_EDITION} of the engine that wrote the entry. */
	edition: number;
	/** Qualified lowercased `schema.mv` names of the views whose stored rows may lack source changes. */
	stale: readonly string[];
}

/**
 * Whether `value` vouches for stored rows under this engine. An entry of another edition does not:
 * its engine may have computed other rows from the same sources. Nor does the bare array of names
 * that earlier versions wrote.
 */
function isCurrentStaleMvEntry(value: unknown): value is StaleMvEntry {
	if (typeof value !== 'object' || value === null) return false;
	const { edition, stale } = value as Partial<Record<keyof StaleMvEntry, unknown>>;
	return edition === BUILTIN_SEMANTICS_EDITION
		&& Array.isArray(stale) && stale.every(name => typeof name === 'string');
}

/** The qualified lowercased `schema.mv` names of the materialized views among `entries`. */
export function materializedViewNames(entries: readonly CatalogEntry[]): string[] {
	return entries
		.filter(({ key }) => classifyCatalogKey(key) === 'materializedView')
		.map(({ key }) => parseMaterializedViewCatalogKey(key));
}

/** Whether `entries` define no table or view, so that the store has no rows either. */
export function holdsNoRelations(entries: readonly CatalogEntry[]): boolean {
	return entries.every(({ key }) => ['meta', 'assertion'].includes(classifyCatalogKey(key)));
}

/** Whether `entries` include the {@link MV_RULES_LOADED_META_NAME} entry. */
export function recordsRulesLoaded(entries: readonly CatalogEntry[]): boolean {
	const recorded = buildMetaCatalogKey(MV_RULES_LOADED_META_NAME);
	return entries.some(({ key }) => bytesEqual(key, recorded));
}

/**
 * Guard the FULL persisted schema text, not just the object's own name: a lone
 * surrogate anywhere in it — a quoted column name, a `default '…'` string literal, a
 * `check` constraint's string constant — folds to U+FFFD under `TextEncoder` and would
 * read back as different schema text than what was created. Independent of the
 * catalog-key builders' identifier guard; it catches what they cannot see.
 */
function assertPersistableDdlText(ddl: string): void {
	assertNoUnpairedSurrogate(ddl, 'persisted schema text');
}

/**
 * The catalog entry a plain view would be persisted as. Building it is the check:
 * {@link buildViewCatalogKey} rejects an unencodable name, and the caller then runs
 * {@link assertPersistableDdlText} over `ddl`. Shared by the write path
 * ({@link saveViewDDL}) and the pre-flight veto
 * ({@link assertCatalogObjectPersistable}) so the two cannot drift.
 */
function viewCatalogEntry(view: ViewSchema): CatalogEntry {
	return {
		key: buildViewCatalogKey(view.schemaName, view.name),
		ddl: generateViewDDL(view),
	};
}

/** The catalog entry an assertion would be persisted as; shared as {@link viewCatalogEntry} is. */
function assertionCatalogEntry(assertion: IntegrityAssertionSchema): CatalogEntry {
	return {
		key: buildAssertionCatalogKey(assertion.schemaName, assertion.name),
		ddl: generateAssertionDDL(assertion),
	};
}

/**
 * The statements that define `table`'s indexes: a `create index` for each one the user created,
 * then an `alter index … set tags` for each exposed implicit index with tags of its own.
 *
 * An implicit index, the structure behind a declared UNIQUE constraint, never gets a
 * `create index`, because it comes back with the constraint. The memory module lists it among the
 * table's indexes; the store leaves it out, and {@link exposedImplicitIndexes} supplies it.
 */
function indexStatements(table: TableSchema): string[] {
	const created: string[] = [];
	const implicit: { name: string; tags?: TableSchema['tags'] }[] = exposedImplicitIndexes(table);
	for (const index of table.indexes ?? []) {
		if (!isImplicitCoveringIndex(table, index.name)) created.push(generateIndexDDL(index, table));
		else if (!isHiddenImplicitIndex(table, index.name)) implicit.push(index);
	}
	const tagged = implicit.flatMap(({ name, tags }) =>
		tags && Object.keys(tags).length > 0 ? [generateIndexTagsDDL(table.schemaName, name, tags)] : []);
	return [...created, ...tagged];
}

/** Every table registered with `db` now, whichever module holds it. */
export function registeredTables(db: Database): TableSchema[] {
	return [...db.schemaManager._getAllSchemas()].flatMap(schema => [...schema.getAllTables()]);
}

export abstract class StoreModuleCatalog extends StoreModuleBase {
	/** What the stored rows are not known to satisfy. Each subscription starts a new one from the catalog. */
	protected verification = this.createVerificationRecord();

	protected createVerificationRecord(): ConstraintVerificationRecord {
		return new ConstraintVerificationRecord({
			getCatalogStore: () => this.provider.getCatalogStore(),
			enqueue: work => this.runOnPersistQueue(work),
			registeredTables: () => this.registeredStoreTables(),
		});
	}

	private registeredStoreTables(): TableSchema[] {
		return this.subscribedDb ? registeredTables(this.subscribedDb).filter(table => this.ownsTableCatalogEntry(table)) : [];
	}

	/**
	 * To be awaited before rows are stored: resolves once the catalog says of every constraint the
	 * engine has marked so far that the rows may break it, and rejects if that cannot be saved. A crash
	 * then never leaves an unchecked row under a constraint the next session trusts. A task on the
	 * `persistQueue` must never await it, because it waits for that queue.
	 */
	async whenVerificationSaved(): Promise<void> {
		await this.verification.ensureLoaded();
		await this.verification.whenSaved();
	}

	/**
	 * To be awaited before the first write of a schema change after which the engine may mark
	 * constraints unverified: it marks them only once the change is made, and a stop before that would
	 * leave the change stored and the doubt lost. `doubts` may name more than the engine will mark, and
	 * names that do not exist yet. They stay in the saved record until the change has been announced
	 * ({@link whenSchemaPersisted}).
	 */
	protected async saveDoubtAhead(doubts: readonly DoubtEntry[]): Promise<void> {
		await this.verification.ensureLoaded();
		this.verification.addAhead(doubts);
		await this.verification.whenSaved();
	}

	/** {@link saveDoubtAhead} for a rename within `table`: the new name, if the old one is in doubt. */
	protected async saveRenamedDoubtAhead(table: string, kind: keyof UnverifiedNames, oldName: string, newName: string): Promise<void> {
		await this.verification.ensureLoaded();
		if (this.verification.doubts(table, kind, oldName)) await this.saveDoubtAhead([[table, { [kind]: [newName] }]]);
	}

	override async whenSchemaPersisted(): Promise<void> {
		// Not at the first event of the statement: `set data type` announces the table, and only then marks
		// the tables that reference it.
		await this.persistQueue;
		this.verification.dropAhead();
		await super.whenSchemaPersisted();
		// Inside a transaction the commit tries again and stores no row without the record. Failing the
		// statement here as well would report an error for one whose rows stay pending.
		// NOTE: a transaction that only changes the schema, or is rolled back, leaves the failure in the log
		// until the next stored row, schema change or close. If that proves too quiet, report it at the
		// statement when it wrote no row.
		if (this.subscribedDb?._isExplicitTransaction()) return;
		// Not `whenVerificationSaved`: this is called for a module nobody uses too, which must not open
		// its catalog store. A record that is not loaded has nothing to save.
		try {
			await this.verification.whenSaved();
		} catch (e) {
			throw new QuereusError(
				`A schema change is in effect for this session but was not saved completely: ${e instanceof Error ? e.message : String(e)}`,
				StatusCode.IOERR,
				e instanceof Error ? e : undefined,
			);
		}
	}

	/**
	 * Build the catalog entry for a table: its CREATE TABLE DDL, one
	 * `CREATE [UNIQUE] INDEX` statement per persistable secondary index, and one
	 * `alter index … set tags (…)` statement per exposed implicit index carrying
	 * user tags, newline-joined into a single multi-statement bundle keyed by
	 * `{schema}.{table}`.
	 *
	 * Bundling the indexes into the table's own entry means every existing
	 * re-persist path — `saveTableDDL` (each `alterTable` arm, `renameTable`) and
	 * the `table_modified` listener (`persistCatalogIfChanged`) — carries the
	 * indexes along for free, and `removeTableDDL` drops them with the table. The
	 * bundle is consumed on reopen by `rehydrateCatalog` → `importCatalog`, whose
	 * `parser.parseAll` splits it AST-by-AST (never on `\n`) and imports each
	 * statement in document order, so the table registers before its indexes.
	 *
	 * Both the table DDL and the index DDL are emitted without a `db` arg, keeping
	 * the persistence-safe fully-qualified form ({@link indexStatements} has the rules
	 * for indexes). A `CREATE UNIQUE INDEX`'s derived UNIQUE constraint is already
	 * excluded from the table DDL by the generator, so it round-trips solely via
	 * its own `CREATE UNIQUE INDEX` line — no doubling.
	 *
	 * An *exposed* implicit index (a non-derived UNIQUE constraint tagged
	 * `quereus.expose_implicit_index = true`, never materialized in store mode)
	 * must NOT get a synthetic `CREATE INDEX` line — re-import would materialize a
	 * real `IndexSchema` and change the store-mode shape. Its user tags
	 * (`UniqueConstraintSchema.exposedIndexTags`) instead ride a trailing
	 * `alter index … set tags` line, which `importDDL` re-applies silently after
	 * the CREATE TABLE in the same entry has registered the constraint. Empty tag
	 * records emit no line, and `exposedImplicitIndexes` returns `[]` for
	 * memory-mode tables (name materialized) and orders descriptors by the
	 * `uniqueConstraints` array, so the bundle stays byte-deterministic — which
	 * the compare-write in `persistCatalogIfChanged` relies on.
	 *
	 * Refuses a table with an unfinished `drop column`: the next session overwrites its entry.
	 */
	private buildCatalogEntry(tableSchema: TableSchema): string {
		this.assertNoUnfinishedDrop(tableSchema.schemaName, tableSchema.name);
		return [generateTableDDL(tableSchema), ...indexStatements(tableSchema)].join('\n');
	}

	/**
	 * The catalog entry a materialized view would be persisted as, or `undefined` when
	 * `table` carries no derivation (not an MV — nothing lands under the MV prefix).
	 * Counterpart of {@link viewCatalogEntry}; same write/veto sharing.
	 *
	 * For a table this module does not store, one hosted in memory for instance, it is the only
	 * entry there is, so it carries the indexes too. The entry of a stored table leaves them to
	 * that table's own ({@link tableCatalogEntry}).
	 */
	private maintainedViewCatalogEntry(table: TableSchema): CatalogEntry | undefined {
		if (!isMaintainedTable(table)) return undefined;
		const indexes = this.ownsTableCatalogEntry(table) ? [] : indexStatements(table);
		return {
			key: buildMaterializedViewCatalogKey(table.schemaName, table.name),
			ddl: [generateMaintainedTableDDL(table), ...indexes].join('\n'),
		};
	}

	/**
	 * Encode a bundle of persisted schema text (DDL) for the catalog store.
	 * The guard is {@link assertPersistableDdlText} — see it for why the FULL text
	 * is checked, not just the object's name.
	 */
	protected encodeCatalogDDL(ddl: string): Uint8Array {
		assertPersistableDdlText(ddl);
		return new TextEncoder().encode(ddl);
	}

	/**
	 * The catalog entry a plain table would be persisted as: its `{schema}.{table}` key
	 * (which {@link buildCatalogKey} refuses for an unencodable identifier) plus the DDL
	 * bundle {@link buildCatalogEntry} produces. Counterpart of {@link viewCatalogEntry} /
	 * {@link maintainedViewCatalogEntry}, and shared the same way — by both write paths
	 * ({@link saveTableDDL}, {@link persistTableCatalogEntryIfChanged}) and by the
	 * pre-flight veto ({@link assertCatalogObjectPersistable}) — so they cannot drift.
	 */
	protected tableCatalogEntry(tableSchema: TableSchema): CatalogEntry {
		return {
			key: buildCatalogKey(tableSchema.schemaName, tableSchema.name),
			ddl: this.buildCatalogEntry(tableSchema),
		};
	}

	/**
	 * Save table DDL (bundled with its secondary index DDL) to the catalog store.
	 * Unconditional put — every caller has just produced the authoritative bundle
	 * (create-index / drop-index / an `alterTable` arm / `renameTable`). For the
	 * event-driven `table_added` path, which may be re-delivered over an entry that
	 * is already current, use {@link persistTableCatalogEntryIfChanged}.
	 */
	async saveTableDDL(tableSchema: TableSchema): Promise<void> {
		const { key, ddl } = this.tableCatalogEntry(tableSchema);
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.put(key, this.encodeCatalogDDL(ddl));
	}

	/**
	 * Compare-write a TABLE's catalog entry: write when the entry is absent or its
	 * bundle differs, skip when identical.
	 *
	 * Two callers, both needing exactly this shape:
	 * - the `table_added` arm of `StoreModuleSchemaSync.dispatchSchemaChange` — the
	 *   authoritative write for a freshly registered store table, including one nobody
	 *   ever reads or writes;
	 * - `StoreTableBase.initializeStore`'s first-storage-access backstop, which the
	 *   `table_added` write normally renders a no-op.
	 *
	 * Distinct from both neighbours on purpose:
	 * - not {@link persistCatalogIfChanged}, whose absent → skip self-filter is exactly
	 *   the case this path exists to cover (a brand-new table has no entry yet);
	 * - not bare {@link saveTableDDL}, which always puts — `table_added` is also
	 *   delivered during rehydration for a store-hosted materialized-view backing, where
	 *   the entry is already current and a blind put would dirty otherwise-identical
	 *   catalog bytes.
	 *
	 * Shares {@link tableCatalogEntry} with the write and veto paths so all three agree
	 * on what a table's entry is.
	 */
	async persistTableCatalogEntryIfChanged(tableSchema: TableSchema): Promise<void> {
		const { key, ddl } = this.tableCatalogEntry(tableSchema);
		await this.persistObjectCatalogEntryIfChanged(key, ddl);
	}

	/**
	 * Remove DDL from the catalog store when a table is dropped or renamed away, and with it the note of
	 * an unfinished `drop column`, which must not be applied to a later table of the same name. What the
	 * record of unverified constraints says of the table goes afterwards: in the other order, a stop in
	 * between would leave the table in the catalog with its constraints trusted.
	 */
	async removeTableDDL(schemaName: string, tableName: string): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		const batch = catalogStore.batch();
		batch.delete(buildCatalogKey(schemaName, tableName));
		batch.delete(buildDroppedColumnNoteKey(schemaName, tableName));
		await batch.write();
		this.unfinishedDrops.delete(`${schemaName}.${tableName}`.toLowerCase());
		this.verification.set(verificationKey(schemaName, tableName), undefined);
	}

	/**
	 * Persist a plain view's catalog entry (DDL via `generateViewDDL`), keyed by its
	 * reserved view prefix. Compare-write (skip identical) — see
	 * {@link persistObjectCatalogEntryIfChanged}.
	 */
	async saveViewDDL(view: ViewSchema): Promise<void> {
		const { key, ddl } = viewCatalogEntry(view);
		await this.persistObjectCatalogEntryIfChanged(key, ddl);
	}

	/** Remove a plain view's catalog entry (on DROP VIEW). */
	async removeViewDDL(schemaName: string, viewName: string): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.delete(buildViewCatalogKey(schemaName, viewName));
	}

	/** Persist an assertion's catalog entry. Compare-write (skip identical), as for a view. */
	async saveAssertionDDL(assertion: IntegrityAssertionSchema): Promise<void> {
		const { key, ddl } = assertionCatalogEntry(assertion);
		await this.persistObjectCatalogEntryIfChanged(key, ddl);
	}

	/** Remove an assertion's catalog entry (on DROP ASSERTION). */
	async removeAssertionDDL(schemaName: string, assertionName: string): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.delete(buildAssertionCatalogKey(schemaName, assertionName));
	}

	/**
	 * Persist a materialized view's catalog entry (DDL via `generateMaintainedTableDDL`
	 * over the maintained table — the unified record), keyed by its reserved MV
	 * prefix. Compare-write (skip identical) — see
	 * {@link persistObjectCatalogEntryIfChanged}.
	 */
	async saveMaterializedViewDDL(mv: MaintainedTableSchema): Promise<void> {
		const entry = this.maintainedViewCatalogEntry(mv);
		// Callers only reach here with a maintained table; the guard keeps the shared
		// helper's `undefined` arm honest rather than asserting non-null.
		if (!entry) return;
		await this.persistObjectCatalogEntryIfChanged(entry.key, entry.ddl);
	}

	/**
	 * Bring a materialized view's catalog entry up to date with a change of its table, if it has
	 * one. It has none while the view is still being created, and gets one when the view is
	 * announced; a create that fails must not leave one behind.
	 */
	protected async updateMaterializedViewDDL(mv: MaintainedTableSchema): Promise<void> {
		const entry = this.maintainedViewCatalogEntry(mv);
		if (entry) await this.replaceCatalogEntryIfChanged(entry.key, () => entry.ddl);
	}

	/** Remove a materialized view's catalog entry (on DROP MATERIALIZED VIEW). */
	async removeMaterializedViewDDL(schemaName: string, mvName: string): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.delete(buildMaterializedViewCatalogKey(schemaName, mvName));
	}

	/**
	 * Pre-flight veto (see `VirtualTableModule.assertCatalogObjectPersistable`): refuse a
	 * view / materialized view / table / assertion whose catalog entry this module could not
	 * durably write.
	 *
	 * It runs exactly the derivation the write path runs — {@link viewCatalogEntry} /
	 * {@link maintainedViewCatalogEntry} / {@link tableCatalogEntry} /
	 * {@link assertionCatalogEntry} build the key
	 * (rejecting an unencodable identifier) and {@link assertPersistableDdlText} checks the
	 * generated DDL text — so the veto and the write cannot disagree about what is
	 * persistable. It is the only path on which a rejection leaves the statement a no-op: the
	 * actual save is chained onto `persistQueue` behind a `SchemaChangeNotifier` listener, and
	 * its failure is reported once the change is in effect (`StoreModuleBase.whenSchemaPersisted`).
	 *
	 * The `'table'` kind arrives from `SchemaManager.createTable` (the table about to be
	 * created, before `module.create`) and from the RENAME pre-flight scan, which offers
	 * EVERY table in every schema whose record the propagation would rewrite — most of them
	 * not ours. {@link ownsTableCatalogEntry} is the synchronous self-filter that keeps a
	 * memory-backed table (a `using memory` create, a dependent of a rename) from being
	 * refused on our behalf.
	 *
	 * Gated on `subscribedDb === db`: this module persists a view/MV/assertion only while subscribed
	 * to that `Database`'s change notifier. Since `StoreModule.onRegister` subscribes at
	 * `Database.registerModule` — before any statement can run — the gate no longer
	 * shields an unsubscribed module from vetoing; it now only declines to answer on
	 * behalf of a *different* `Database` than the one this module serves (the
	 * one-instance-one-database posture `ensureSchemaSubscription` documents). That case
	 * writes nothing, so vetoing there would reject a definition that loses nothing.
	 */
	// NOTE: regenerates the object's full DDL text on every CREATE TABLE / CREATE VIEW / CREATE
	// MATERIALIZED VIEW / view-or-MV SET TAGS, and the persist that follows regenerates it again. DDL is
	// rare and the text is small, so the duplicate render is not worth caching today; if a
	// schema-heavy workload (a large `apply schema` deploying many views) ever shows up hot
	// here, thread the already-built CatalogEntry from the veto through to the write.
	assertCatalogObjectPersistable(db: Database, kind: CatalogObjectKind, object: CatalogObject): void {
		if (this.subscribedDb !== db) return;
		const entry = this.prospectiveCatalogEntry(kind, object);
		if (entry) assertPersistableDdlText(entry.ddl);
	}

	/**
	 * The entry {@link assertCatalogObjectPersistable} is being asked about, or `undefined`
	 * when this module would write none for it (a non-maintained table offered as
	 * `'materializedView'`, or a table we do not own).
	 */
	private prospectiveCatalogEntry(
		kind: CatalogObjectKind,
		object: CatalogObject,
	): CatalogEntry | undefined {
		switch (kind) {
			case 'view': return viewCatalogEntry(object as ViewSchema);
			case 'assertion': return assertionCatalogEntry(object as IntegrityAssertionSchema);
			case 'materializedView': return this.maintainedViewCatalogEntry(object as TableSchema);
			case 'table': {
				const table = object as TableSchema;
				return this.ownsTableCatalogEntry(table) ? this.tableCatalogEntry(table) : undefined;
			}
		}
	}

	/**
	 * Whether this module would be the one to write `table`'s catalog entry — the
	 * synchronous stand-in for the write path's absent-entry self-filter (see
	 * {@link persistCatalogIfChanged}), which reads the catalog store and so is unavailable
	 * to a hook that is synchronous and IO-free by contract.
	 *
	 * Also the self-filter for the `table_added` catalog write in
	 * `StoreModuleSchemaSync.dispatchSchemaChange`, which is likewise handed every table the
	 * engine registers regardless of who owns it, for `recordUncommittedAttach` there, which
	 * is handed every maintained table, and for whether a materialized view's entry has to carry
	 * its table's indexes ({@link maintainedViewCatalogEntry}).
	 *
	 * Ownership is tested exactly as `StoreModule.resolveOwnedTable` tests it: a table this
	 * session already touched (it is in `tables`), or one whose `vtabModule` is this module
	 * — or a WRAPPER exposing this module as `underlying`, which is what a store table looks
	 * like under `@quereus/quereus-isolation` (its `vtabModule` is the `IsolationModule`).
	 * Not ours ⇒ no entry ⇒ no check, which is what keeps a memory-backed dependent table in
	 * a database that also has store tables from being refused.
	 *
	 * It now agrees exactly with the `table_added` write path, which applies this same
	 * filter and then compare-writes ({@link persistTableCatalogEntryIfChanged}) with no
	 * absent → skip. It stays STRICTER than the `table_modified` write path
	 * ({@link persistCatalogIfChanged}), which skips an absent entry; refusing there is the
	 * safe side, since that table's own catalog write would throw on the diverged text
	 * anyway, on the persist queue, which can report it but no longer refuse the change.
	 */
	protected ownsTableCatalogEntry(table: TableSchema): boolean {
		const tableKey = `${table.schemaName}.${table.name}`.toLowerCase();
		if (this.tables.has(tableKey)) return true;
		const owner = table.vtabModule as unknown as { underlying?: unknown } | undefined;
		return owner === this || owner?.underlying === this;
	}

	/**
	 * Compare-write a catalog entry: write only when the entry is absent or its DDL
	 * differs from `newDDL` (skip identical). Unlike {@link persistCatalogIfChanged}
	 * there is **no** absent→skip self-filter — the callers have already established
	 * that the object belongs in this db's catalog (a view/MV/assertion unconditionally, since
	 * one module instance serves one Database; a table via
	 * {@link persistTableCatalogEntryIfChanged}'s ownership filter). Skipping identical
	 * writes makes any event whose regenerated DDL is unchanged (e.g. a
	 * `materialized_view_refreshed`, or a `table_added` re-delivered for an
	 * already-persisted materialized-view backing during rehydration) a no-op, so a
	 * second consecutive reopen yields identical catalog bytes. (View/MV/assertion rehydration
	 * itself fires no events for them at all — `importCatalog` is silent.)
	 */
	private async persistObjectCatalogEntryIfChanged(key: Uint8Array, newDDL: string): Promise<void> {
		if (await this.readCatalogDDL(key) === newDDL) return;
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.put(key, this.encodeCatalogDDL(newDDL));
	}

	/**
	 * Whether the catalog already holds `table` as defined here. Its indexes are not compared: a
	 * table being created has none yet, and an index changes no row.
	 */
	protected async holdsTableDefinition(table: TableSchema): Promise<boolean> {
		const stored = await this.readCatalogDDL(buildCatalogKey(table.schemaName, table.name));
		// `buildCatalogEntry` puts the table's own statement first and a line break after it.
		return stored !== undefined && `${stored}\n`.startsWith(`${generateTableDDL(table)}\n`);
	}

	/**
	 * `table`, which is about to be created, with what the record doubts of it: a session that declares
	 * its tables again instead of loading the catalog opens the rows stored under that name. If the
	 * catalog has no such table, a drop was cut short before it could update the record, and the name is
	 * forgotten.
	 */
	protected async withRecordedDoubt(table: TableSchema): Promise<TableSchema> {
		await this.verification.ensureLoaded();
		const key = verificationKey(table.schemaName, table.name);
		if (this.verification.doubtOf(key) && !this.tables.has(key)
			&& await this.readCatalogDDL(buildCatalogKey(table.schemaName, table.name)) === undefined) {
			this.verification.set(key, undefined);
		}
		return this.verification.applyTo(table);
	}

	/** Whether the catalog already holds `view` as defined here. */
	protected async holdsViewDefinition(view: ViewSchema): Promise<boolean> {
		const { key, ddl } = viewCatalogEntry(view);
		return await this.readCatalogDDL(key) === ddl;
	}

	private async readCatalogDDL(key: Uint8Array): Promise<string | undefined> {
		const stored = await (await this.provider.getCatalogStore()).get(key);
		return stored && new TextDecoder().decode(stored);
	}

	/**
	 * Read-compare-write the catalog DDL for a table that just fired `table_modified`.
	 *
	 * - **Absent** catalog entry → the table is not store-backed in this catalog (a
	 *   memory table in the same `db`, or a store table never persisted) → skip. This
	 *   self-filters foreign-module tables without relying on `vtabModule` identity
	 *   (which points at the isolation wrapper when wrapped).
	 * - **Present** but identical DDL → skip (no redundant write). This is what makes a
	 *   structural ALTER — whose own `alterTable` already wrote the final DDL, then fires
	 *   `table_modified` with that same final schema — a no-op here (no double-write).
	 * - **Present** and different DDL → re-persist (the tag swap; or a beneficial
	 *   propagated rewrite of a dependent store table).
	 */
	protected async persistCatalogIfChanged(key: Uint8Array, newObject: TableSchema): Promise<void> {
		// Regenerate the full bundle (table DDL + index DDL + exposed-implicit-index
		// tag DDL): a SET TAGS on an index fires `table_modified` on the OWNING table
		// with the updated index in `tableSchema.indexes` — or, for an exposed
		// implicit index, with the updated `exposedIndexTags` on the originating
		// UNIQUE constraint — so the changed DDL re-persists here with no
		// index-specific plumbing. An identical bundle is what makes a structural
		// ALTER (and the createIndex follow-up event) a no-op — no double-write.
		await this.replaceCatalogEntryIfChanged(key, () => this.buildCatalogEntry(newObject));
	}

	/** Write what `generateDDL` returns over the entry at `key`, unless there is none or it is the same. */
	protected async replaceCatalogEntryIfChanged(key: Uint8Array, generateDDL: () => string): Promise<void> {
		const existingDDL = await this.readCatalogDDL(key);
		if (existingDDL === undefined) return;
		const newDDL = generateDDL();
		if (existingDDL === newDDL) return;
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.put(key, this.encodeCatalogDDL(newDDL));
	}

	/**
	 * Load all DDL **values** from the catalog store (keys discarded).
	 * Used to restore persisted tables on startup and by tests asserting persisted DDL.
	 * Note: this returns table, view, materialized-view AND assertion entries intermixed —
	 * `StoreModuleSchemaSync.rehydrateCatalog` uses {@link loadCatalogEntries} (keys retained) to
	 * classify them. Imported in the order given, an assertion fails: it comes before the tables
	 * it reads. Meta entries (e.g. the clean-shutdown marker) are not DDL
	 * and are filtered out.
	 *
	 * What an interrupted change left behind is neither finished nor reported here, so a host that
	 * opens its tables from this list can read rows in another layout than the entry declares.
	 */
	async loadAllDDL(): Promise<string[]> {
		const catalogStore = await this.provider.getCatalogStore();
		const bounds = buildCatalogScanBounds();
		const decoder = new TextDecoder();
		const ddlStatements: string[] = [];

		for await (const entry of catalogStore.iterate(bounds)) {
			if (classifyCatalogKey(entry.key) === 'meta') continue;
			const ddl = decoder.decode(entry.value);
			ddlStatements.push(ddl);
		}

		return ddlStatements;
	}

	/**
	 * Load every catalog entry as `{ key, ddl }`. Unlike {@link loadAllDDL} (values
	 * only) this retains the key so `StoreModuleSchemaSync.rehydrateCatalog` can classify each entry
	 * (table / view / materialized view / assertion) by its reserved key prefix.
	 */
	protected async loadCatalogEntries(): Promise<CatalogEntry[]> {
		const catalogStore = await this.provider.getCatalogStore();
		const decoder = new TextDecoder();
		const entries: CatalogEntry[] = [];
		for await (const entry of catalogStore.iterate(buildCatalogScanBounds())) {
			entries.push({ key: entry.key, ddl: decoder.decode(entry.value) });
		}
		return entries;
	}

	/**
	 * Take from the catalog what the last session left about its materialized views: the
	 * qualified lowercased names of those whose stored rows may lack source changes, or `null`
	 * when nothing on disk vouches for any of them.
	 *
	 * The durable stale-MV set answers on an atomic provider. The clean-shutdown marker answers
	 * otherwise, including on an atomic provider whose store has no set yet (written before the
	 * set existed). `null` is the answer when the one consulted is unreadable or of another
	 * semantics edition (such a set does not fall back to the marker) or when there is no marker:
	 * a crash, or a store no session has closed.
	 *
	 * The marker is deleted whichever of the two answers, because the caller is about to change
	 * the store: it says that no crash followed the last close, and left in place it would still
	 * say so after a crash of this session. A second call therefore finds less than the first.
	 * A set found by a non-atomic provider is deleted for the same reason: this session can tear
	 * a commit without naming the view it left behind, and a later atomic one would trust the set.
	 */
	protected async takeStaleMvNames(): Promise<ReadonlySet<string> | null> {
		let durable: Uint8Array | undefined;
		if (this.atomicProvider) durable = await this.readMetaEntry(STALE_MVS_META_NAME);
		else await this.discardDurableStaleMvSet();
		const marker = await this.consumeCleanShutdownMarker();
		if (durable) return this.decodeStaleMvNames(STALE_MVS_META_NAME, durable);
		return marker ? this.decodeStaleMvNames(CLEAN_SHUTDOWN_META_NAME, marker) : null;
	}

	private async readMetaEntry(metaName: string): Promise<Uint8Array | undefined> {
		return (await this.provider.getCatalogStore()).get(buildMetaCatalogKey(metaName));
	}

	/** Delete the durable stale-MV set an atomic session left, if there is one. */
	private async discardDurableStaleMvSet(): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		const key = buildMetaCatalogKey(STALE_MVS_META_NAME);
		if (await catalogStore.get(key) !== undefined) await catalogStore.delete(key, { sync: true });
	}

	/** Read the clean-shutdown marker and delete it if present. */
	private async consumeCleanShutdownMarker(): Promise<Uint8Array | undefined> {
		const marker = await this.readMetaEntry(CLEAN_SHUTDOWN_META_NAME);
		if (marker === undefined) return undefined;
		// Single-use AND durable-before-session-writes: forcing this delete to stable
		// storage before any of the session's (independently flushed, different-store)
		// data writes can land closes the power-loss window where a persisted data write
		// outlives a lost marker-delete and resurrects a consumed marker. (Backends
		// without a durability knob no-op the hint — losing it is conservative there, and
		// memory has no crash.) See docs/mv-backing-host.md § Cross-module atomicity.
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.delete(buildMetaCatalogKey(CLEAN_SHUTDOWN_META_NAME), { sync: true });
		return marker;
	}

	/**
	 * The names in `raw`, the content of the clean-shutdown marker or of the durable stale-MV set,
	 * or `null` when it does not vouch for stored rows (see {@link isCurrentStaleMvEntry}).
	 */
	private decodeStaleMvNames(metaName: string, raw: Uint8Array): ReadonlySet<string> | null {
		try {
			const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
			if (isCurrentStaleMvEntry(parsed)) return new Set(parsed.stale);
			console.warn(
				`[StoreModule] catalog entry '${metaName}' is not of semantics edition ${BUILTIN_SEMANTICS_EDITION}, `
					+ 'as after a change of version; every materialized view will be recomputed.',
			);
		} catch (e) {
			console.warn(
				`[StoreModule] catalog entry '${metaName}' did not parse as JSON; every materialized view will be recomputed: ${
					e instanceof Error ? e.message : String(e)
				}`,
			);
		}
		return null;
	}

	/** Write the {@link MV_RULES_LOADED_META_NAME} entry. Not synced: losing it repeats the repair. */
	protected async writeRulesLoaded(): Promise<void> {
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.put(buildMetaCatalogKey(MV_RULES_LOADED_META_NAME), new TextEncoder().encode('1'));
	}

	/**
	 * Write the clean-shutdown marker or the durable stale-MV set, under the current semantics
	 * edition. Every view whose stored rows an engine of another edition may have computed must be
	 * among `names`; {@link takeStaleMvNames} answers `null` for such a store, which names them all.
	 */
	protected async writeStaleMvEntry(
		metaName: typeof CLEAN_SHUTDOWN_META_NAME | typeof STALE_MVS_META_NAME,
		names: readonly string[],
		options?: WriteOptions,
	): Promise<void> {
		const entry: StaleMvEntry = { edition: BUILTIN_SEMANTICS_EDITION, stale: names };
		const catalogStore = await this.provider.getCatalogStore();
		await catalogStore.put(buildMetaCatalogKey(metaName), new TextEncoder().encode(JSON.stringify(entry)), options);
	}
}
