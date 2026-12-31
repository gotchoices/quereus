/**
 * Keeping the engine's live schema and the persisted catalog in agreement, in both
 * directions: reading the catalog back at open (rehydration), lazily reconnecting a
 * table the engine already knows about, and reacting to the engine's schema-change
 * notifications (catalog-only tag swaps, view/materialized-view/assertion DDL upkeep, and
 * the stale-materialized-view set and the unverified constraints, which survive a restart).
 *
 * Third layer of the store-module chain:
 *   StoreModuleBase -> StoreModuleCatalog -> StoreModuleSchemaSync -> StoreModuleIndex
 *   -> StoreModuleAlterColumn -> StoreModuleAlter -> StoreModuleRename -> StoreModule
 */

import type {
	Database,
	KeyNormalizerResolver,
	SchemaChangeEvent as EngineSchemaChangeEvent,
	TableSchema,
	UniqueConstraintSchema,
} from '@quereus/quereus';
import {
	QuereusError,
	StatusCode,
	checkJudgesDerivedRows,
	declaresConstraintOrIndex,
	isMaintainedTable,
	maintainedTableUniqueViolationError,
	storedRowsMayDiffer,
} from '@quereus/quereus';
import { StoreTable } from './store-table.js';
import { STALE_MVS_META_NAME, buildCatalogKey, buildMaterializedViewCatalogKey, classifyCatalogKey, parseMaterializedViewCatalogKey, parseTableCatalogKey } from './key-builder.js';
import {
	decodeDroppedColumnNote,
	deleteDroppedColumnNote,
	finishDroppedColumnRows,
	loadDroppedColumnNotes,
	undoDroppedColumn,
	type DroppedColumnNote,
	type StoredDroppedColumnNote,
} from './dropped-column-note.js';
import { unverifiedNames, verificationKey } from './constraint-verification-record.js';
import { StoreModuleCatalog, holdsNoRelations, materializedViewNames, recordsRulesLoaded, registeredTables, type CatalogEntry } from './store-module-catalog.js';
import { restoreLostRules } from './lost-rules.js';
import { effectiveDdlRows, validateUniqueOverExistingRows } from './store-module-index-build.js';
import { StoredViewReads } from './stored-view-reads.js';
import type { TransactionCoordinator } from './transaction.js';

/**
 * Result of catalog rehydration.
 *
 * `views` / `materializedViews` / `assertions` are additive (existing consumers — e.g.
 * `quoomb-web` — read only `.errors`). Errors from any phase land in `errors`. An assertion
 * named there is not enforced in this session.
 */
export interface RehydrationResult {
	tables: string[];
	indexes: string[];
	views: string[];
	materializedViews: string[];
	assertions: string[];
	errors: RehydrationError[];
}

/**
 * An error encountered while rehydrating a single DDL entry.
 */
export interface RehydrationError {
	ddl: string;
	error: Error;
}

/**
 * Whether a view's change left its derivation alone, as a tag change does. An attach always builds
 * a new derivation object.
 */
function sharesDerivation(before: TableSchema, after: TableSchema): boolean {
	return isMaintainedTable(before) && isMaintainedTable(after) && before.derivation === after.derivation;
}

/** The name under which the record of stale views and the catalog keys hold a table or materialized view. */
function recordName(table: TableSchema): string {
	return `${table.schemaName}.${table.name}`.toLowerCase();
}

/** Whether a refill that has just ended checked every row against the view's foreign keys, and no rollback can bring back the rows from before it. */
function refillSettlesForeignKeys(db: Database): boolean {
	return db.getAutocommit() && db.options.getBooleanOption('foreign_keys');
}

/** A verification change that puts each of `rules` in the state `verified`. */
function stateByName(rules: readonly { name?: string }[] = [], verified: boolean): Record<string, boolean> {
	return Object.fromEntries(rules.flatMap(({ name }) => name === undefined ? [] : [[name, verified]]));
}

/** A persisted materialized view: its {@link recordName} and its DDL. */
interface StoredView {
	name: string;
	ddl: string;
}

/** Records the failure of one catalog entry in the {@link RehydrationResult}. */
type RecordError = (ddl: string, e: unknown) => void;

/** What a load knows about the foreign keys of the tables it loaded. Tables go by {@link recordName}. */
interface LoadedReferences {
	/** The tables that were registered before the load, and so are not its own. */
	registeredBefore: ReadonlySet<string>;
	/** The tables that hold the rows which the stored rows referencing them were checked against. */
	vouchedParents: ReadonlySet<string>;
	/** The views whose rows the load itself has checked against their foreign keys. */
	checked: ReadonlySet<string>;
}

/** What `rehydrateCatalog` learned from disk before importing anything. */
interface LoadedCatalog {
	entries: CatalogEntry[];
	/** Whether a stored view that is not on the record of stale views may be adopted. */
	trustStoredRows: boolean;
	/** Whether every maintained table that declares a rule or an index needs repair, on the record or not. */
	repairAll: boolean;
	/** The constraints an earlier version removed from a table entry that could not be put back. */
	unrestored: RehydrationError[];
}

export abstract class StoreModuleSchemaSync extends StoreModuleCatalog {
	/**
	 * Qualified lowercased `schema.mv` names of the materialized views whose committed rows may
	 * lack source changes: the content of the durable stale-MV set and of the clean-shutdown
	 * marker. {@link updateStaleMvRecord} has the rules by which a name enters and leaves.
	 */
	private readonly staleMvRecord = new Set<string>();

	/**
	 * The names in {@link staleMvRecord} whose view was seen to be current while the coordinator
	 * held uncommitted writes, which may be the rows that made it current: those of a refresh, or
	 * of an attach ({@link recordUncommittedAttach}); or whose refill may have read uncommitted rows
	 * ({@link recordMvRefill}). Only a commit lets them leave the record. An idle coordinator does
	 * not: a rollback has emptied it before the engine marks the views whose refresh, attach or
	 * refill it undid stale, one event at a time.
	 */
	private readonly staleMvsAwaitingCommit = new Set<string>();

	/**
	 * Whether {@link seedStaleMvRecord} has run for the current subscription. Until then
	 * {@link staleMvRecord} holds only what this session's events put there and must not be written
	 * on its own.
	 */
	private staleMvRecordSeeded = false;

	/**
	 * Every name a `persistQueue` task has put on the record, in order. A write of the durable set
	 * that was queued before such a task has to include what the task added
	 * ({@link writeStaleMvNames}).
	 */
	private readonly staleMvsNamedInQueue: string[] = [];

	/**
	 * What the catalog says each stored materialized view reads; `undefined` until it is needed, and
	 * again once an event may have changed it ({@link forgetStoredViewReads}).
	 */
	private storedViewReads: StoredViewReads | undefined;

	/** Counts {@link forgetStoredViewReads}: a reading asked for before the last one is not kept. */
	private storedViewReadsForgotten = 0;

	/** Whether {@link rehydrateCatalog} has already run for the current subscription. */
	private rehydrated = false;

	/**
	 * The notes of dropped columns whose narrowed indexes still hold entries in the old layout, by
	 * qualified lowercased table name. They wait for {@link rehydrateCatalog} to load the table.
	 */
	private readonly narrowedIndexNotes = new Map<string, DroppedColumnNote>();

	/** See `StoreModuleIndex.rebuildSecondaryIndexes`, a later layer of the chain. */
	protected abstract rebuildSecondaryIndexes(
		schemaName: string,
		tableName: string,
		table: StoreTable,
		schema: TableSchema,
		normalizers: KeyNormalizerResolver,
		skipDuplicateCheck?: boolean,
	): Promise<void>;

	protected override createCoordinator(): TransactionCoordinator {
		const coordinator = super.createCoordinator();
		coordinator.registerCallbacks({
			beforeWrite: async () => {
				await this.nameReadersOfPendingWrites();
				await this.persistAwaitingMvsFirst();
				// A transaction that writes nothing need not fail over a record that cannot be saved.
				if (coordinator.hasPendingOps()) await this.whenVerificationSaved();
			},
			onCommit: () => this.releaseCommittedStaleMvs(),
			onRollback: () => { /* see staleMvsAwaitingCommit */ },
		});
		return coordinator;
	}

	/**
	 * Returns the connected StoreTable for `schemaName.tableName`, lazily
	 * reconnecting from the engine's schema registry when absent.
	 *
	 * `renameTable` evicts the old key from `this.tables` and expects the next
	 * `connect()` to repopulate under the new name, but `apply schema` can run
	 * follow-up DDL (ALTER TABLE, CREATE/DROP INDEX) against the new name
	 * without an intervening connect. Mirror connect()'s schemaManager lookup
	 * so that DDL finds the moved table. Safe for the index paths because
	 * SchemaManager calls the module BEFORE mutating the registered table
	 * schema, so the reconnected cache matches what a connected instance holds.
	 */
	protected getOrReconnectTable(db: Database, schemaName: string, tableName: string): StoreTable | undefined {
		const tableKey = `${schemaName}.${tableName}`.toLowerCase();
		let table = this.tables.get(tableKey);
		if (!table) {
			const registeredSchema = db.schemaManager.getTable(schemaName, tableName);
			if (registeredSchema) {
				table = new StoreTable(
					db,
					this,
					registeredSchema,
					this.parseConfig(registeredSchema.vtabArgs ?? {}),
					this.eventEmitter,
					true, // isConnected - DDL already exists in storage
				);
				this.tables.set(tableKey, table);
			}
		}
		return table;
	}

	/**
	 * Rehydrate the persisted catalog into the in-memory schema manager, in
	 * dependency order.
	 *
	 * Re-asserts the engine schema-change subscription up front — normally already
	 * established by `StoreModule.onRegister` at `Database.registerModule`, but this
	 * entry point is also reachable with a `db` this module was never registered on, and
	 * phase 3 cannot observe MV staleness without it. Then loads every catalog entry
	 * once, classifies each by its key prefix into {tables, views, materialized views,
	 * assertions}, and imports in four phases:
	 *
	 *   1. **Tables** — `importCatalog` (connect to existing storage; refresh connected
	 *      `StoreTable` schemas).
	 *   2. **Views** — `importCatalog` (engine silent-register; body validation deferred
	 *      to query time, so order among views — and view-over-MV / view-over-view —
	 *      does not matter, and no schema-change event fires → phase 2 writes nothing).
	 *   3. **Materialized views** — `importCatalog` per entry (engine re-materialize:
	 *      rebuilds the memory backing from current source data, re-registers row-time
	 *      maintenance, re-runs the eligibility gate — the same core the create emitter
	 *      uses, but silent: no `materialized_view_added` fires, so phase 3 writes
	 *      nothing back to the catalog). A store-hosted backing that phase 1 already
	 *      rehydrated is **adopted without the refill** when the engine's adopt gates
	 *      pass — see **Adopt trust** below. One that declares rules or indexes is
	 *      otherwise refilled in place, because its phase-1 table is the only full record
	 *      of them. A view whose own table did not load is not imported at all, for the
	 *      same reason.
	 *   4. **Assertions** — `importCatalog` per entry (silent; the engine compiles each body, so
	 *      everything it can read has to be loaded by then). One that cannot be compiled, or
	 *      that reads a materialized view phase 3 could not import, is not registered and
	 *      goes to `errors`; its entry stays, so a later open that has what it reads enforces
	 *      it again. Assertions do not read each other, so their order does not matter.
	 *
	 * **Repair.** Earlier versions loaded maintained tables without their rules and indexes. A
	 * rehydrate that finds no `MV_RULES_LOADED_META_NAME` entry therefore puts back the constraints
	 * those versions removed from a table entry ({@link restoreLostRules}), and has every such table
	 * refilled and checked, and its index stores rebuilt ({@link repairMaintainedTables}).
	 *
	 * **Foreign keys.** One whose parent did not come back with its child is marked unverified
	 * before phase 3, whose view bodies are planned from it, and again after it, for the parents and
	 * children that phase 3 loads or fails to load ({@link markKeysWithoutTheirParent}).
	 *
	 * **Adopt trust.** Before anything loads, {@link seedStaleMvRecord} fills the record of
	 * stale MVs from what the last session left on disk, unless an earlier event already had it
	 * do so. Phase 3 withholds trust from every MV on the record, so those refill (recomputing
	 * content and re-arming maintenance) while the others keep the fast path. When nothing on
	 * disk vouches for the stored rows — a crash on a non-atomic provider, say — the record names
	 * every MV and all of them refill, which heals any crash-window divergence (coordinated commit
	 * is not 2PC across stores). The one shared `adoptedBackings` set composes across fixpoint
	 * rounds (an upstream MV adopted in round 1 enables its dependent in round 2, while a refilled
	 * upstream is never added to it, forcing dependents to refill).
	 *
	 * **MV-over-MV ordering** is handled by a fixpoint retry rather than a static topo
	 * sort: an MV's resolved `sourceTables` are computed at import time, not serialized
	 * in the DDL, so they are unavailable before import. Each round passes the names of
	 * every OTHER still-pending MV entry as `pendingDerivations`; the engine defers any
	 * entry whose body reads one (its source already pre-exists as a phase-1 plain
	 * table, so the body would otherwise plan against content the upstream's own import
	 * may be about to replace). The loop repeats while any MV makes progress — robust to
	 * arbitrary nesting depth. A genuinely unbuildable MV — a missing (e.g. memory)
	 * source, or an unresolvable cycle — makes no progress in a round and is recorded in
	 * `errors`.
	 *
	 * Per-entry errors in any phase are collected (not fatal) so one bad object does not
	 * abort the rest.
	 *
	 * Call after `db.registerModule()` (and `db.setDefaultVtabName()` if DDL may lack a
	 * USING clause).
	 */
	async rehydrateCatalog(db: Database): Promise<RehydrationResult> {
		// Idempotent: `StoreModule.onRegister` already subscribed at `db.registerModule`.
		// Kept because `rehydrateCatalog` is also reachable with a `db` this module was
		// never registered on (tests, embedders driving rehydration directly), and because
		// the subscription must exist before phase 3 can observe MV staleness.
		this.ensureSchemaSubscription(db);
		await this.verification.ensureLoaded();

		// In the queue, behind the catalog writes and the names of earlier events.
		const asOf = this.storedViewReadsForgotten;
		const { entries, trustStoredRows, repairAll, unrestored } = await this.runOnPersistQueue(() => this.seedAndLoadCatalog(db));
		const storedViews = new StoredViewReads(entries);
		this.keepStoredViewReads(storedViews, asOf);
		const result: RehydrationResult = { tables: [], indexes: [], views: [], materializedViews: [], assertions: [], errors: [] };
		if (entries.length === 0) return result;

		const recordError: RecordError = (ddl, e) => {
			const error = e instanceof Error ? e : new Error(String(e));
			console.warn(
				`[StoreModule] Failed to rehydrate DDL entry, skipping: ${error.message}\n  DDL: ${ddl.substring(0, 120)}`,
			);
			result.errors.push({ ddl, error });
		};
		for (const { ddl, error } of unrestored) recordError(ddl, error);

		const registeredBefore = new Set(registeredTables(db).map(recordName));
		// A copy, because repairing or refilling a view puts its name on the record.
		const staleBefore = new Set(this.staleMvRecord);

		// Classify every loaded entry by key prefix. The full-range catalog scan returns
		// table, view, MV and assertion entries intermixed; each must reach the correct phase — a
		// view/MV entry fed to the table-phase importCatalog would fail-loud or mis-handle.
		const tableEntries: Array<{ name: string; ddl: string }> = [];
		const viewDDLs: string[] = [];
		const assertionDDLs: string[] = [];
		// MV entries retain their qualified `schema.mv` name (derived from the catalog
		// key) so phase 3 can withhold the adopt fast path per-entry for any MV on the
		// record of stale MVs.
		const mvEntries: StoredView[] = [];
		for (const { key, ddl } of entries) {
			switch (classifyCatalogKey(key)) {
				case 'view': { viewDDLs.push(ddl); break; }
				case 'assertion': { assertionDDLs.push(ddl); break; }
				case 'materializedView': { mvEntries.push({ name: parseMaterializedViewCatalogKey(key), ddl }); break; }
				// Meta entries are store-internal, never DDL.
				case 'meta': { break; }
				default: { tableEntries.push({ name: parseTableCatalogKey(key), ddl }); break; }
			}
		}

		// Phase 1 — tables. Per-entry import isolates a corrupt entry so the rest load.
		const unloadedTables = new Set<string>();
		for (const { name, ddl } of tableEntries) {
			try {
				const imported = await db.schemaManager.importCatalog([ddl]);
				result.tables.push(...imported.tables);
				result.indexes.push(...imported.indexes);
			} catch (e) {
				recordError(ddl, e);
				unloadedTables.add(name);
			}
		}

		// Phase 2 — views (silent register; deferred body validation → order-independent).
		for (const ddl of viewDDLs) {
			try {
				const imported = await db.schemaManager.importCatalog([ddl]);
				result.views.push(...imported.views);
			} catch (e) {
				recordError(ddl, e);
			}
		}

		// Before phase 3 as well as after it: a refill in place writes rows and index entries
		// through these instances.
		for (const name of this.reconcileLiveTables(db, recordError)) unloadedTables.add(name);
		await this.rebuildNarrowedIndexes(db);
		for (const [name, error] of this.unfinishedDrops) {
			result.errors.push({ ddl: `<drop column of ${name}>`, error });
			// If it is a materialized view's own table, nothing can be written to it.
			unloadedTables.add(name);
		}
		const repairable = mvEntries.map(entry => entry.name)
			.filter(name => !unloadedTables.has(name) && (repairAll || this.staleMvRecord.has(name)));
		for (const name of await this.repairMaintainedTables(db, repairable, recordError)) unloadedTables.add(name);

		const vouchedParents = new Set([
			...tableEntries.map(entry => entry.name),
			// A view kept in another module is filled again. If it was behind its sources when its
			// children were checked, it can hold fewer rows then.
			...mvEntries.map(entry => entry.name).filter(name => trustStoredRows && !staleBefore.has(name)),
		].filter(name => !registeredBefore.has(name) && !unloadedTables.has(name)));
		const checked = new Set<string>();
		this.markKeysWithoutTheirParent(db, { registeredBefore, vouchedParents, checked });

		// Phase 3 — materialized views, dependency-ordered via fixpoint retry (see
		// docstring). One shared adopt ledger across all rounds: adopted upstream
		// backings unlock their dependents' adoption in later rounds.
		const adoptedBackings = new Set<string>();
		let pending = mvEntries;
		while (pending.length > 0) {
			const failed: Array<{ entry: StoredView; error: unknown }> = [];
			let progressed = false;
			for (const entry of pending) {
				try {
					// Its rules and indexes are in the table entry that failed, so a refill would
					// overwrite that entry with a table that lacks them.
					if (unloadedTables.has(entry.name)) {
						throw new QuereusError(
							`cannot import materialized view '${entry.name}': its stored table did not load`,
							StatusCode.ERROR,
						);
					}
					// Ordering gate (unified model): a dependent's source may already
					// pre-exist as the upstream's phase-1 *plain* table, so its body
					// PLANS before the upstream's own MV entry has imported. Pass the
					// names of every OTHER still-pending MV entry; the engine defers
					// (throws → retried next round) any entry whose body reads one.
					const pendingDerivations = new Set(
						pending.filter(p => p !== entry).map(p => p.name),
					);
					// A withheld MV refills — recomputing content and re-arming maintenance
					// (clearing `stale`) — and is never added to `adoptedBackings`, so the
					// ledger gate forces its MV-over-MV dependents to refill too.
					// The record is read here, not once at the start: a refill names the views that
					// read what it refills. No name in `pending` can have left it, since its view
					// is not loaded.
					const imported = await db.schemaManager.importCatalog([entry.ddl], {
						trustBackings: trustStoredRows && !this.staleMvRecord.has(entry.name),
						adoptedBackings,
						pendingDerivations,
						beforeRefill: name => this.recordMvRefills([name]),
						validateUnique: table => this.validateUniqueOverStoredRows(db, table),
					});
					result.materializedViews.push(...imported.materializedViews);
					result.indexes.push(...imported.indexes);
					if (!adoptedBackings.has(entry.name)) {
						this.markRefilledRulesVerified(db, entry.name);
						if (refillSettlesForeignKeys(db)) checked.add(entry.name);
					}
					progressed = true;
				} catch (e) {
					failed.push({ entry, error: e });
				}
			}
			if (!progressed) {
				// No MV built this round → the remaining failures are genuine (missing
				// source, ineligible body, unresolvable cycle). Record them and stop.
				for (const f of failed) recordError(f.entry.ddl, f.error);
				break;
			}
			pending = failed.map(f => f.entry);
		}
		// The rows of an MV that failed to import are kept as a plain table that nothing
		// maintains, so a later session that can import it must refill it, not adopt it.
		for (const entry of pending) {
			this.staleMvRecord.add(entry.name);
			this.markRulesUnverified(db, entry.name);
		}

		// A stored view that failed to import still vouches: its table kept its rows.
		const storedTables = new Set(tableEntries.map(entry => entry.name));
		const lostParents = pending.map(entry => entry.name).filter(name => !storedTables.has(name));
		for (const name of [...lostParents, ...this.reconcileLiveTables(db, recordError)]) vouchedParents.delete(name);
		this.markKeysWithoutTheirParent(db, { registeredBefore, vouchedParents, checked });

		for (const table of [...this.tables.values()]) {
			const current = table.getSchema();
			if (!db.schemaManager.getTable(current.schemaName, current.name)) continue;
			// Load the persisted `ANALYZE` snapshot and stamp it onto the schema registered
			// just above, so a reopened database plans with the per-column numbers the last
			// ANALYZE collected instead of reverting to fixed-fraction guesses.
			//
			// `StoreTableBase.primeStats` is the single OWNER of that stamp, so this call only
			// decides TIMING: every table connected at rehydration picks its statistics up
			// here, and a table first touched later picks them up at its own first storage
			// access — neither ordering can leave a table planning blind. It touches only the
			// stats store (one `get` against the shared `__stats__` store per table), never the
			// data store, so it does not open or create table storage.
			//
			// NOTE: that is one round trip PER TABLE against `__stats__`, serially — the
			// `store/catalog-rehydrate-54t` benchmark measures exactly 54 of them for its
			// 54-table catalog. Free on an in-memory provider and cheap on LevelDB; if reopen
			// latency ever matters on a backend where a `get` is a network or IPC hop, collect
			// the keys and issue one `getMany` here instead of a get per table.
			//
			// Advisory, hence its own guard: statistics must never cost a table its
			// rehydration the way a refused schema above does.
			try {
				await table.primeStats();
			} catch (e) {
				console.warn(
					`[StoreModule] Failed to load persisted statistics for `
						+ `${current.schemaName}.${current.name}: ${e instanceof Error ? e.message : String(e)}`,
				);
			}
		}

		// Phase 4 — assertions. Not `pending`: a view this session created itself fails its import
		// too, but it is maintained.
		const unloadedViews = new Set(this.unloadedViews(storedViews));
		for (const ddl of assertionDDLs) {
			try {
				const imported = await db.schemaManager.importCatalog([ddl], { pendingDerivations: unloadedViews });
				result.assertions.push(...imported.assertions);
			} catch (e) {
				recordError(ddl, e);
			}
		}

		// Compare-write the durable stale-MV set: the refilled MVs are current and those that
		// failed to import were just added. A refill announces its table but not its end, so
		// without this write the last MV refilled would stay named and refill again at the next
		// open. It rides `persistQueue`, which the next schema change or close waits for. A
		// crash before it lands leaves a stale-set that only over-names (a sound refill), except
		// for an MV that failed to import: its name must be durable before this session can write
		// to its sources.
		this.persistStaleMvSetIfChanged();
		if (!recordsRulesLoaded(entries)) this.recordRulesLoaded();
		if (pending.length > 0) await this.persistQueue;
		// A refill can reshape its table through `alterTable`, with no statement whose end would do this.
		this.verification.dropAhead();

		return result;
	}

	/**
	 * Give each connected StoreTable the schema now registered for it. During
	 * import, `importTable` connects a StoreTable holding the table-only schema,
	 * then `importIndex` appends the index (and its derived UNIQUE constraint) to
	 * the SchemaManager's registered schema but NOT to that live StoreTable
	 * instance — `importCatalog` deliberately skips module hooks to stay generic,
	 * so the store module reconciles here. Without this, DML on a rehydrated table
	 * would not maintain its indexes and the derived UNIQUE would not enforce.
	 *
	 * Per-table isolation, matching the per-entry posture of `rehydrateCatalog`: `updateSchema`
	 * validates the incoming schema's key collations, and an INDEX-appended schema
	 * can fail where the phase-1 table-only import passed (an index column naming a
	 * collation this connection never registered, or a comparator-only one). On a
	 * refusal, record the error and EVICT the instance rather than leaving it live
	 * on the import-time index-less schema — a half-schema'd table would accept DML
	 * without maintaining its indexes. The registered schema stays; the next
	 * statement to touch the table reconnects, and the StoreTable constructor
	 * re-raises the same error at the point of use.
	 *
	 * @returns the {@link recordName}s of the tables that refused
	 */
	private reconcileLiveTables(db: Database, recordError: RecordError): string[] {
		const refused: string[] = [];
		for (const [tableKey, table] of [...this.tables.entries()]) {
			const current = table.getSchema();
			const fresh = db.schemaManager.getTable(current.schemaName, current.name);
			if (!fresh) continue;
			try {
				table.updateSchema(fresh);
			} catch (e) {
				recordError(`<index reconcile for ${current.schemaName}.${current.name}>`, e);
				refused.push(tableKey);
				this.tables.delete(tableKey);
				// Fire-and-forget: the eviction is complete without it (nothing reads the
				// instance again), so a failing stats flush must not reject the rehydrate —
				// but it must not become an unhandled rejection either.
				void table.dispose().catch(disposeError => console.warn(
					`[StoreModule] dispose of evicted ${current.schemaName}.${current.name} failed: ${String(disposeError)}`,
				));
			}
		}
		return refused;
	}

	/**
	 * Prepare the tables of the materialized views `names` that declare a rule or an index to be made
	 * right by phase 3: put them on the record of stale views, so that they are refilled and checked,
	 * not adopted, and rebuild their index stores, because a refill in place leaves alone the entries
	 * of a row it does not change.
	 *
	 * Run for every view on the record, not only in a store without the entry. The record outlives a
	 * session that could not do this, because the table did not load or the process stopped, and
	 * after a crash on a provider without an atomic commit, which can tear a table from its index
	 * stores, it names every view. The names are durable before anything is changed.
	 *
	 * NOTE: a view that is on the record only because it was stale or behind at close has sound index
	 * stores, and rebuilding them costs a write per row; if hosts close with large indexed views
	 * behind their sources, record the reason with the name and skip those.
	 *
	 * @returns the names of the tables whose index stores could not be rebuilt
	 */
	private async repairMaintainedTables(db: Database, names: readonly string[], recordError: RecordError): Promise<string[]> {
		const suspect = names.filter(name => {
			const table = this.tables.get(name);
			return table !== undefined && declaresConstraintOrIndex(table.getSchema());
		});
		if (suspect.length === 0) return [];
		await this.recordMvRefills(suspect);

		const failed: string[] = [];
		for (const name of suspect) {
			try {
				await this.rebuildIndexStores(db, this.tables.get(name)!);
			} catch (e) {
				recordError(`<index rebuild for ${name}>`, e);
				failed.push(name);
			}
		}
		return failed;
	}

	/**
	 * Mark every CHECK and foreign key of the table kept for a view that did not import as unverified.
	 * Its rows may break them, and a query plan takes a verified one as proven: a search for the rows
	 * the import error is about would find none. The marks are saved, and last until a later session
	 * imports the view ({@link markRefilledRulesVerified}).
	 *
	 * NOTE: UNIQUE has no unverified state, so `select distinct` over such a table can repeat a
	 * value; if the engine gains one, set it here too.
	 */
	private markRulesUnverified(db: Database, name: string): void {
		const table = this.registeredTable(db, name);
		if (!table) return;
		db.schemaManager.setConstraintVerification(table.schemaName, table.name, {
			checks: stateByName(table.checkConstraints, false),
			foreignKeys: stateByName(table.foreignKeys, false),
		});
	}

	/**
	 * Mark verified what the refill of a stored view has just checked over every row, if it was still
	 * marked: each CHECK that judges derived rows and, while `foreign_keys` is on, each foreign key. To
	 * be called before the next view is imported, whose body may read this one.
	 *
	 * Not inside a transaction, whose rollback would bring back the rows from before the refill.
	 */
	private markRefilledRulesVerified(db: Database, name: string): void {
		const table = this.registeredTable(db, name);
		if (!table || !db.getAutocommit()) return;
		db.schemaManager.setConstraintVerification(table.schemaName, table.name, {
			checks: stateByName(table.checkConstraints.filter(checkJudgesDerivedRows), true),
			foreignKeys: refillSettlesForeignKeys(db) ? stateByName(table.foreignKeys, true) : {},
		});
	}

	/**
	 * Mark unverified each foreign key of a table this load brought in unless the load vouches for its
	 * parent. The key says something about two tables, and only the child is certain to be in the store:
	 * without its parent, no child row is known to have one. Whether some table of that name is
	 * registered does not matter, since the host can have created it anew before the load.
	 *
	 * The marks are saved. A later load may find a parent created since, and could not tell.
	 *
	 * NOTE: accepted tradeoff — a parent that is only missing for now, because its import failed or
	 * because it is in another store that is loaded later, costs the key its optimizations until
	 * something verifies it. It could have been changed, or created anew, without this store seeing it.
	 * Revisit when a constraint can be verified again
	 * (`tickets/blocked/constraint-trust-how-a-constraint-is-verified-again.md`).
	 */
	private markKeysWithoutTheirParent(db: Database, { registeredBefore, vouchedParents, checked }: LoadedReferences): void {
		for (const child of registeredTables(db)) {
			const name = recordName(child);
			if (registeredBefore.has(name) || checked.has(name)) continue;
			const doubtful = (child.foreignKeys ?? []).filter(
				fk => !vouchedParents.has(verificationKey(fk.referencedSchema ?? child.schemaName, fk.referencedTable)));
			if (doubtful.length === 0) continue;
			db.schemaManager.setConstraintVerification(child.schemaName, child.name, { foreignKeys: stateByName(doubtful, false) });
		}
	}

	/** The record the engine holds of the connected table called `name`, a {@link recordName}. */
	private registeredTable(db: Database, name: string): TableSchema | undefined {
		const connected = this.tables.get(name)?.getSchema();
		return connected && db.schemaManager.getTable(connected.schemaName, connected.name);
	}

	/** Rebuild every index store of `table`, the hidden `_uc_*` ones included, from its stored rows. */
	private async rebuildIndexStores(db: Database, table: StoreTable): Promise<void> {
		const { schemaName, name } = table.getSchema();
		// A duplicate must not stop the rebuild: the refill reports it, or removes it.
		await this.rebuildSecondaryIndexes(
			schemaName, name, table, table.getMaterializedSchema(), db.getKeyNormalizerResolver(), /*skipDuplicateCheck*/ true);
	}

	/**
	 * `ImportCatalogOptions.validateUnique`: judge the stored and pending rows of a table just
	 * refilled in place by the constraints and columns of `judged`. A table of another module is not
	 * judged here. One this import created was empty before the refill, so its host has judged
	 * every row as it was written.
	 *
	 * NOTE: if another module ever loads stored tables of its own before this import, duplicates
	 * already stored in one of them are not found here; that module would have to look for them.
	 */
	private async validateUniqueOverStoredRows(db: Database, judged: TableSchema): Promise<void> {
		if (!this.ownsTableCatalogEntry(judged)) return;
		const table = this.getOrReconnectTable(db, judged.schemaName, judged.name);
		if (!table) {
			throw new QuereusError(`Internal error: refilled table '${judged.schemaName}.${judged.name}' is not in the store`, StatusCode.INTERNAL);
		}
		for (const constraint of judged.uniqueConstraints ?? []) {
			await this.validateConstraintOverStoredRows(db, table, judged, constraint);
		}
	}

	private async validateConstraintOverStoredRows(
		db: Database, table: StoreTable, judged: TableSchema, constraint: UniqueConstraintSchema,
	): Promise<void> {
		const columnNames = constraint.columns.map(i => judged.columns[i]?.name ?? String(i));
		await validateUniqueOverExistingRows(
			effectiveDdlRows(table), judged, constraint, db.getKeyNormalizerResolver(),
			row => maintainedTableUniqueViolationError(
				judged.schemaName, judged.name,
				constraint.name ?? `_uc_${columnNames.join('_')}`,
				columnNames,
				constraint.columns.map(i => row[i]),
			),
		);
	}

	/**
	 * Subscribe (once) to the engine's `SchemaChangeNotifier`, the channel every
	 * event-driven catalog write rides: `table_added` (a new store table's entry),
	 * catalog-only mutations that bypass `module.alterTable` — notably `ALTER … SET TAGS`
	 * and the programmatic `setTableTags`/`setColumnTags`/`setConstraintTags` — and the
	 * whole view / materialized-view / assertion lifecycle.
	 *
	 * Normally called from `StoreModule.onRegister` at `Database.registerModule`, before
	 * any statement runs; also called from `rehydrateCatalog` and the `create`/`connect`/
	 * `alterTable` hooks, which are reachable with a `db` this module was not registered
	 * on. Idempotent.
	 *
	 * One `StoreModule` instance is assumed to serve one `Database`. A later hook
	 * carrying a *different* `db` keeps the existing subscription (multi-database
	 * sharing of a single module instance is out of scope) and logs.
	 */
	protected ensureSchemaSubscription(db: Database): void {
		if (this.schemaListenerUnsub) {
			if (this.subscribedDb && this.subscribedDb !== db) {
				console.warn(
					'[StoreModule] ensureSchemaSubscription called with a different Database; '
						+ 'keeping the existing subscription (one module instance is assumed to serve one Database).',
				);
			}
			return;
		}
		this.subscribedDb = db;
		// A fresh subscription is a new session: it starts from what is on disk (read later, by
		// `seedStaleMvRecord`), not from the record of the `Database` this instance served before.
		this.staleMvRecord.clear();
		this.staleMvsAwaitingCommit.clear();
		this.staleMvRecordSeeded = false;
		this.verification = this.createVerificationRecord();
		this.unfinishedDrops.clear();
		this.narrowedIndexNotes.clear();
		this.forgetStoredViewReads();
		this.rehydrated = false;
		this.lastPersistedStaleMvs = undefined;
		this.schemaListenerUnsub = db.schemaManager.getChangeNotifier().addListener(this.onEngineSchemaChange);
	}

	/**
	 * Engine schema-change listener. Persists the catalog incrementally for the events
	 * that bypass `module.alterTable` / `module.destroy`:
	 *
	 * - `table_added` — a table the engine has just fully validated and registered. This is
	 *   what persists a store table nobody ever reads or writes (the lazy
	 *   first-storage-access save never runs for one).
	 * - `table_modified` — every catalog-only tag swap (and the redundant follow-up a
	 *   structural ALTER fires). Keeps a connected `StoreTable`'s cached schema consistent
	 *   (SET TAGS does not call `updateSchema`) then read-compare-writes the table bundle,
	 *   and for a maintained table its MV entry as well.
	 * - `view_added` / `view_modified` / `view_removed` — plain `CREATE`/`ALTER … SET TAGS`/
	 *   `DROP VIEW` (the engine fires these from the runtime emitters).
	 * - `materialized_view_added` / `_modified` / `_refreshed` / `_removed` — MV lifecycle.
	 *   Like `table_modified`, the `_added`/`_modified`/`_refreshed` arms also synchronously
	 *   refresh the connected `StoreTable`'s cached schema so a tag change (e.g.
	 *   `quereus.sync.replicate`) takes effect immediately without reopen.
	 * - `assertion_added` / `_modified` / `_removed` — `CREATE`/`DROP ASSERTION`, and a rename
	 *   that rewrites an assertion's body.
	 *
	 * Unlike the table path there is **no** catalog-absent self-filter for view/MV/assertion
	 * add/remove: one `StoreModule` instance serves one `Database`, so that database's
	 * views/MVs/assertions belong in its catalog unconditionally. A MEMORY-hosted maintained table
	 * fires `table_added`/`table_removed`/`table_modified` like any table, but gets no table
	 * bundle (`table_added` fails the ownership filter, `table_removed` falls through, and
	 * `table_modified` finds no bundle to update), so only the MV entry persists for it, with
	 * its rules and indexes. A STORE-hosted maintained table additionally persists its own table bundle
	 * through the ordinary store-table machinery (which phase-1 rehydrate connects for the
	 * adopt fast path).
	 *
	 * Synchronous by contract (`notifyChange` does not await listeners); every async write
	 * rides `persistQueue`, which the engine waits for before the statement returns
	 * (`StoreModuleBase.whenSchemaPersisted`).
	 *
	 * Around the dispatch, the listener brings the record of unverified constraints up to date with
	 * the table the event is about. Added doubt is queued ahead of the event's own catalog writes and
	 * removed doubt behind them, so that a stop at any point leaves no table saved with less doubt
	 * than it has. A table that is not registered keeps what the record says: its import failed, or its
	 * schema was detached. One that was dropped or renamed away leaves with its catalog entry
	 * ({@link StoreModuleCatalog.removeTableDDL}).
	 *
	 * After dispatching the event's own catalog persistence, the listener updates the
	 * record of stale MVs and compare-writes it (see {@link persistStaleMvSetIfChanged}).
	 * Because the engine's MV manager subscribes to the same notifier in the `Database`
	 * constructor — before this lazy subscription — its listener runs first, so the
	 * `derivation.stale` flags are already current when this update reads them.
	 */
	private onEngineSchemaChange = (event: EngineSchemaChangeEvent): void => {
		// Changes nothing in the catalog, and follows every registration, this module's own
		// included: seeding the record on it would open the catalog store of a module nobody uses.
		if (event.type === 'module_added') return;
		// Ahead of this event's own catalog writes: when nothing on disk vouches for the stored
		// rows, the seed names every MV in the catalog, and one this event adds is not among them.
		if (!this.staleMvRecordSeeded) this.enqueuePersist(async () => { await this.seedStaleMvRecord(); });
		const table = this.announcedStoreTable(event);
		const key = table && verificationKey(table.schemaName, table.name);
		if (key) this.verification.add(key, unverifiedNames(table));
		this.dispatchSchemaChange(event);
		if (key) this.verification.set(key, unverifiedNames(table));
		// Every staleness SET transition is bracketed by an event observed here (a source
		// `table_modified`/`table_removed`, or the synthetic backing-invalidation
		// `table_modified` for an MV-over-MV cascade), and every CLEAR but the no-event
		// rename-restore fires one too (a host's behind mark and its end both announce
		// `materialized_view_behind`) — so updating on each event keeps the durable set
		// current; a name whose view became current in an open transaction leaves at its commit
		// instead. Enqueued on `persistQueue` AFTER the dispatch above, so the `sync` lands
		// after the event's own source-DDL write is queued (the durability ordering the
		// adopt soundness argument relies on — see `docs/mv-backing-host.md` § Cross-module atomicity).
		this.persistStaleMvSetIfChanged();
	};

	/** The store table `event` is about as it is registered now, which can be later than the event's own record. */
	private announcedStoreTable(event: EngineSchemaChangeEvent): TableSchema | undefined {
		switch (event.type) {
			case 'table_added':
			case 'table_modified':
			case 'materialized_view_added':
			case 'materialized_view_modified':
			case 'materialized_view_refreshed':
			case 'materialized_view_removed': {
				const table = this.subscribedDb?.schemaManager.getTable(event.schemaName, event.objectName);
				return table && this.ownsTableCatalogEntry(table) ? table : undefined;
			}
			default:
				return undefined;
		}
	}

	/**
	 * Dispatch a single engine schema-change event to its catalog-persistence arm.
	 *
	 * The `table_added` arm is where a store table's catalog entry is written. It fires
	 * from `SchemaManager.createTable` only AFTER the engine has fully validated the table
	 * (notably `validateForeignKeyCollations`, which runs after `module.create` returns and
	 * throws WITHOUT calling `destroy`) and registered it — so, unlike an eager write
	 * inside `StoreModule.create`, it can never leave an entry behind for a table the user
	 * never got, which would reopen as a phantom table.
	 *
	 * Two things distinguish this arm from the view/MV arms above it:
	 *
	 * - **It self-filters on ownership.** Every table the engine registers is announced,
	 *   including memory tables and other modules'. `ownsTableCatalogEntry` is the test for
	 *   "would this module write that table's entry" (and already handles the isolation
	 *   wrapper, whose `vtabModule` is the wrapper exposing us as `underlying`). The
	 *   view/MV arms need no such filter — views and MVs are not owned by a module.
	 * - **It compare-writes rather than blind-puts.** `table_added` is re-delivered during
	 *   rehydration for a store-hosted materialized-view backing
	 *   (`SchemaManager.createBackingTable`), where the entry phase 1 already wrote is
	 *   current; comparing keeps that a no-op so a second consecutive reopen still yields
	 *   identical catalog bytes. (Plain table import during rehydration is silent — no
	 *   `table_added` fires at all.)
	 *
	 * A failure on this path is raised at the end of the statement
	 * (`StoreModuleBase.whenSchemaPersisted`), with the table already created.
	 * `StoreTableBase.initializeStore` keeps its first-storage-access catalog write as a
	 * compare-write BACKSTOP, which saves such a table after all once it is used.
	 */
	private dispatchSchemaChange(event: EngineSchemaChangeEvent): void {
		switch (event.type) {
			// NOTE: the compare-write costs one catalog READ per CREATE TABLE, and the
			// first-storage-access backstop costs a second one. DDL is rare, so neither is
			// worth avoiding today; if a schema-heavy `apply schema` creating many tables at
			// once ever shows up hot here, have the arm hand the freshly written bundle to
			// the StoreTable (as `createIndex` does with `markDdlSaved`) so the backstop can
			// be skipped outright.
			case 'table_added': {
				const table = event.newObject;
				if (!this.ownsTableCatalogEntry(table)) return;
				// `newObject` is the post-`finalizeCreatedTableSchema` schema, so it already
				// carries the store's reconciled PK collations — byte-identical to what the
				// first-storage-access backstop in `StoreTableBase.initializeStore` writes,
				// which is what makes that backstop a compare-skip rather than a second put.
				this.enqueuePersist(() => this.persistTableCatalogEntryIfChanged(table));
				return;
			}
			case 'table_modified': {
				// SET TAGS does not call `table.updateSchema`, so a connected instance's cached
				// schema would otherwise go stale (and a later lazy `saveTableDDL` could re-write
				// tag-less DDL). Persistence below always reads `newObject`, never this cache.
				const tableKey = `${event.schemaName}.${event.objectName}`.toLowerCase();
				const connected = this.tables.get(tableKey);
				if (connected) connected.updateSchema(event.newObject);
				const key = buildCatalogKey(event.schemaName, event.objectName);
				const { oldObject, newObject } = event;
				this.enqueuePersist(() => this.persistCatalogIfChanged(key, newObject));
				// The synthetic event that only invalidates plans carries one object twice.
				if (isMaintainedTable(newObject) && oldObject !== newObject) {
					// An attach that changes the table reports that before it reports itself, so the
					// definition saved here can be one whose rows are not committed.
					if (!sharesDerivation(oldObject, newObject)) this.recordUncommittedAttach(newObject);
					this.enqueuePersist(() => this.updateMaterializedViewDDL(newObject));
				}
				return;
			}
			case 'view_added': {
				// A session that has not rehydrated can create a view the catalog already holds,
				// with another body.
				const view = event.newObject;
				this.nameReadersOfPlainView(view.name, () => this.holdsViewDefinition(view));
				this.enqueuePersist(() => this.saveViewDDL(view));
				return;
			}
			case 'view_modified': {
				// Tags, or names a rename rewrote: the view yields the same rows.
				this.forgetStoredViewReads();
				const view = event.newObject;
				this.enqueuePersist(() => this.saveViewDDL(view));
				return;
			}
			case 'view_removed': {
				const { schemaName, objectName } = event;
				this.nameReadersOfPlainView(objectName);
				this.enqueuePersist(() => this.removeViewDDL(schemaName, objectName));
				return;
			}
			case 'lens_view_removed':
			case 'lens_view_replaced':
				this.nameReadersOfPlainView(event.objectName);
				return;
			case 'materialized_view_added':
				// Unified model: the payload is the maintained table itself.
				this.recordUncommittedAttach(event.newObject);
				this.refreshConnectedMaterializedView(event.schemaName, event.objectName, event.newObject);
				return;
			case 'materialized_view_modified':
				if (!sharesDerivation(event.oldObject, event.newObject)) this.recordUncommittedAttach(event.newObject);
				this.refreshConnectedMaterializedView(event.schemaName, event.objectName, event.newObject);
				return;
			case 'materialized_view_refreshed':
				// DDL is usually unchanged by a REFRESH (body/tags identical) → compare-skip,
				// but re-read tags in case they were updated alongside the refresh.
				this.refreshConnectedMaterializedView(event.schemaName, event.objectName, event.object);
				return;
			case 'materialized_view_removed': {
				const { schemaName, objectName } = event;
				this.forgetStaleMv(`${schemaName}.${objectName}`.toLowerCase());
				this.forgetStoredViewReads();
				// DROP MAINTAINED detaches catalog-only: the engine has already swapped the
				// catalog entry to a plain (derivation-less) schema before firing this event,
				// but a connected `StoreTable` still caches the maintained schema. The store's
				// `alterTable` reads that cache (`getSchema`), so a following structural ALTER
				// would spread the stale `derivation` onto the rebuilt schema and re-register
				// the table as a materialized view (rejecting the next ALTER). Refresh the cache
				// to the now-plain catalog entry. When the entry is gone entirely (DROP TABLE /
				// DROP MATERIALIZED VIEW), there is nothing to refresh — `destroy` retires it.
				const plain = this.subscribedDb?.schemaManager.getTable(schemaName, objectName);
				if (plain && !isMaintainedTable(plain)) {
					const connected = this.tables.get(`${schemaName}.${objectName}`.toLowerCase());
					if (connected) connected.updateSchema(plain);
				}
				this.enqueuePersist(() => this.removeMaterializedViewDDL(schemaName, objectName));
				return;
			}
			case 'assertion_added':
			case 'assertion_modified': {
				const assertion = event.newObject;
				this.enqueuePersist(() => this.saveAssertionDDL(assertion));
				return;
			}
			case 'assertion_removed': {
				const { schemaName, objectName } = event;
				this.enqueuePersist(() => this.removeAssertionDDL(schemaName, objectName));
				return;
			}
			// NOTE: removing a schema is a host-side DETACH, not a drop: the schema's persisted
			// catalog entries and view DDL have to survive it so the same store reopens with
			// its tables, views and assertions intact. Do not remove any of them here.
			case 'schema_removed':
				this.forgetStoredViewReads();
				return;
			default:
				return;
		}
	}

	/**
	 * Shared MV add/modify/refresh handling. Narrow defensively — a derivation-less
	 * payload would be an engine bug, so skip. Otherwise, mirror `table_modified`:
	 * synchronously refresh a connected `StoreTable`'s cached schema (so a tag change
	 * such as `quereus.sync.replicate` takes effect immediately without reopen) before
	 * enqueuing the catalog DDL persist.
	 */
	private refreshConnectedMaterializedView(schemaName: string, objectName: string, payload: TableSchema): void {
		if (!isMaintainedTable(payload)) return;
		const key = `${schemaName}.${objectName}`.toLowerCase();
		const connected = this.tables.get(key);
		if (connected) connected.updateSchema(payload);
		this.enqueuePersist(() => this.saveMaterializedViewDDL(payload));
	}

	/**
	 * Put a view on the record while the rows its attach wrote are uncommitted. Its catalog entry
	 * is written at once, outside the transaction, and until the commit it describes rows that are
	 * not stored. Called before that entry is queued, so that on an atomic provider the list naming
	 * the view is durable first; a crash between the two costs at most one refill.
	 *
	 * A view stored by another module has no rows here to protect.
	 */
	private recordUncommittedAttach(mv: TableSchema): void {
		if (!this.moduleCoordinator?.isInTransaction() || !this.ownsTableCatalogEntry(mv)) return;
		const name = recordName(mv);
		this.staleMvRecord.add(name);
		this.staleMvsAwaitingCommit.add(name);
		this.persistStaleMvSetIfChanged();
	}

	/**
	 * Add to {@link staleMvRecord} what the last session left on disk, once per subscription.
	 * Until this session has loaded a stored view it knows nothing about that view's rows, so
	 * whatever it writes has to carry over the doubt it found: the names on the durable set or in
	 * the marker, or every MV in the catalog when neither can be trusted
	 * (see {@link StoreModuleCatalog.takeStaleMvNames}). The names then leave by the ordinary
	 * rules of {@link updateStaleMvRecord}.
	 *
	 * Also finishes the rows of any `drop column` the last session left undone, because `create` and
	 * {@link rehydrateCatalog}, by which a session reaches a stored table, wait for this first. Then no
	 * view's rows are vouched for: the table may be a view's own, and no event announces the change to
	 * the views that read it.
	 *
	 * Runs only as a `persistQueue` task: events arrive while it reads, and its place in the queue
	 * is what puts it ahead of the writes they cause. Not run at `registerModule`, so that a module
	 * nobody uses never opens its catalog store. A failure leaves it to be tried again.
	 *
	 * @returns the catalog entries, if it had to read them, for a caller that needs them next
	 */
	private async seedStaleMvRecord(): Promise<CatalogEntry[] | undefined> {
		if (this.staleMvRecordSeeded) return undefined;
		const left = await this.takeStaleMvNames();
		const recovered = await this.recoverDroppedColumns();
		if (left && !recovered) {
			this.recordInQueue(left);
			this.staleMvRecordSeeded = true;
			return undefined;
		}
		const entries = await this.loadCatalogEntries();
		this.recordInQueue(materializedViewNames(entries));
		// A new database has nothing to repair, now or later.
		if (holdsNoRelations(entries)) await this.writeRulesLoaded();
		this.staleMvRecordSeeded = true;
		return entries;
	}

	/**
	 * Bring the rows and the catalog entry of every table with a note of a dropped column to the new
	 * layout, or back to the old one if the table is a materialized view's own. The narrowed indexes
	 * follow once the table is loaded ({@link rebuildNarrowedIndexes}; for a view's own table,
	 * {@link repairMaintainedTables}). A table that cannot be recovered keeps its note and is refused;
	 * the others go on.
	 *
	 * On an atomic provider too: it never writes a note, but an earlier version of it may have.
	 *
	 * @returns whether there was a note
	 */
	private async recoverDroppedColumns(): Promise<boolean> {
		const notes = await loadDroppedColumnNotes(await this.provider.getCatalogStore());
		for (const stored of notes) {
			this.unfinishedDrops.delete(stored.table);
			try {
				await this.recoverDroppedColumn(stored);
			} catch (e) {
				this.refuseUnfinishedDrop(stored.table, e);
			}
		}
		return notes.length > 0;
	}

	private async recoverDroppedColumn({ table, value }: StoredDroppedColumnNote): Promise<void> {
		const note = decodeDroppedColumnNote(value);
		const catalogStore = await this.provider.getCatalogStore();
		if (await catalogStore.get(buildCatalogKey(note.schemaName, note.tableName)) === undefined) {
			await deleteDroppedColumnNote(catalogStore, note);
			return;
		}
		if (note.phase === 'rows') {
			const dataStore = await this.getStore(note.schemaName, note.tableName, this.parseConfig(undefined));
			if (await catalogStore.get(buildMaterializedViewCatalogKey(note.schemaName, note.tableName)) !== undefined) {
				await undoDroppedColumn(dataStore, catalogStore, note);
				return;
			}
			await finishDroppedColumnRows(dataStore, catalogStore, note);
		}
		this.narrowedIndexNotes.set(table, note);
	}

	/**
	 * The last step of the recovery: rebuild the narrowed indexes of each loaded table from its rows and
	 * delete its note. A table that did not load keeps its note.
	 */
	private async rebuildNarrowedIndexes(db: Database): Promise<void> {
		for (const [name, note] of [...this.narrowedIndexNotes]) {
			const table = this.tables.get(name);
			if (!table || this.unfinishedDrops.has(name)) continue;
			const schema = table.getSchema();
			const narrowed = new Set(note.indexes.map(index => index.toLowerCase()));
			const indexes = (schema.indexes ?? []).filter(index => narrowed.has(index.name.toLowerCase()));
			try {
				// A narrowed index is never UNIQUE, so there is no duplicate to look for.
				await this.rebuildSecondaryIndexes(
					schema.schemaName, schema.name, table, { ...schema, indexes }, db.getKeyNormalizerResolver(), /*skipDuplicateCheck*/ true);
				await deleteDroppedColumnNote(await this.provider.getCatalogStore(), note);
				this.narrowedIndexNotes.delete(name);
			} catch (e) {
				this.refuseUnfinishedDrop(name, e);
			}
		}
	}

	/**
	 * Body of the `persistQueue` task that {@link rehydrateCatalog} starts with: seed the record,
	 * decide whether stored rows may be trusted, and load the catalog, which is scanned once even
	 * when the seed has to read it too.
	 */
	private async seedAndLoadCatalog(db: Database): Promise<LoadedCatalog> {
		const seedEntries = await this.seedStaleMvRecord();
		// A provider without an atomic commit is trusted for one rehydrate only: the marker spoke of
		// the last close, and a commit that failed halfway since then would have left no trace on
		// the record.
		const trustStoredRows = this.atomicProvider || !this.rehydrated;
		this.rehydrated = true;
		const loaded = seedEntries ?? await this.loadCatalogEntries();
		// NOTE: an earlier version ignores the record of unverified constraints. What it writes with
		// `foreign_keys` off is not on it, and a table it renames is on it under the old name, so after going
		// back to one and forward again such a constraint reads verified. The same revisit condition as below.
		this.forgetTablesWithoutEntry(loaded);
		// NOTE: accepted tradeoff — rows an earlier version writes after the repair are not repaired
		// again, because the entry is already there. Revisit if going back to a version from before
		// the entry and then forward again becomes a supported path.
		const repaired = recordsRulesLoaded(loaded);
		const repairAll = !trustStoredRows || !repaired;
		if (repaired) return { entries: loaded, trustStoredRows, repairAll, unrestored: [] };
		const { entries, changed, unrestored } = restoreLostRules(loaded, (schemaName, name) => {
			const table = db.schemaManager.getTable(schemaName, name);
			return table && new Set(table.columns.map(column => column.name.toLowerCase()));
		});
		// Before anything is imported: the first event of a maintained table replaces its view entry,
		// which until then is the only place that has these constraints.
		for (const { key, ddl } of changed) await this.replaceCatalogEntryIfChanged(key, () => ddl);
		return { entries, trustStoredRows, repairAll, unrestored };
	}

	/**
	 * Take off the record of unverified constraints the tables that are not in the catalog, as after a
	 * drop that was cut short. One created since `entries` were read is connected.
	 */
	private forgetTablesWithoutEntry(entries: readonly CatalogEntry[]): void {
		const stored = new Set(entries.filter(({ key }) => classifyCatalogKey(key) === 'table').map(({ key }) => parseTableCatalogKey(key)));
		this.verification.retain(table => stored.has(table) || this.tables.has(table));
	}

	/**
	 * Queue the write of the entry that ends the repair for this store, whether or not every table
	 * could be repaired: one that could not is on the record of stale views, so later opens refill
	 * and check it again. The entry must never be stored without that record.
	 */
	private recordRulesLoaded(): void {
		const names = this.updateStaleMvRecord();
		const since = this.staleMvsNamedInQueue.length;
		this.enqueuePersist(async () => {
			if (this.atomicProvider) await this.writeStaleMvNames(names, since);
			await this.writeRulesLoaded();
		});
	}

	/** Resolve once {@link seedStaleMvRecord} has run; reject if the catalog cannot be read. */
	protected async ensureStaleMvRecordSeeded(): Promise<void> {
		if (!this.staleMvRecordSeeded) await this.runOnPersistQueue(() => this.seedStaleMvRecord());
	}

	/** Put `names` on the record from within a `persistQueue` task. */
	private recordInQueue(names: Iterable<string>): void {
		for (const name of names) {
			this.staleMvRecord.add(name);
			this.staleMvsNamedInQueue.push(name);
		}
		// The sets queued so far were compared without these names; compare the next one afresh.
		this.lastPersistedStaleMvs = undefined;
	}

	/**
	 * Put on the record every stored view that the database does not hold and that may read a table
	 * or plain view called one of `changed`, and resolve once an atomic provider's durable set holds
	 * the names. A loaded view has its flags; nothing maintains or flags one that is only in the
	 * catalog, because the session has not rehydrated, its schema was detached or its import failed.
	 *
	 * To be awaited before the change takes effect, so that no crash can leave the change without
	 * the name. Naming too much costs a recompute at the next load: names are compared without
	 * their schema, and a change that then fails has still named its readers.
	 *
	 * It waits for the `persistQueue`, so a task on that queue must never call it. A change
	 * announced by an event cannot wait either; see {@link nameReadersOfPlainView}.
	 *
	 * @param unchanged asked only if there is a name to add; true when `changed` is not changing after all
	 */
	async nameUnloadedReaders(changed: Iterable<string>, unchanged?: () => Promise<boolean>): Promise<void> {
		await this.ensureStaleMvRecordSeeded();
		const reads = await this.loadStoredViewReads();
		if (this.unloadedViews(reads).length === 0) return;
		const readers = this.unrecordedReaders(reads, changed);
		if (readers.length > 0 && !await unchanged?.()) {
			for (const name of readers) this.staleMvRecord.add(name);
		}
		// Also for a name that was there already: its write may still be queued, or have failed.
		this.persistStaleMvSetIfChanged();
		await this.persistQueue;
	}

	/**
	 * {@link nameUnloadedReaders} for the tables a commit is about to write. A rolled-back
	 * transaction never gets here.
	 *
	 * NOTE: while any stored view is not loaded, each commit asks the coordinator about every open
	 * table. If a session with many tables runs that way for long, have the coordinator list the
	 * stores it holds writes for.
	 */
	private async nameReadersOfPendingWrites(): Promise<void> {
		if (this.storedViewReads && this.unloadedViews(this.storedViewReads).length === 0) return;
		const written = [...this.tables]
			.filter(([key]) => this.hasPendingWrites(key))
			.map(([, table]) => table.getSchema().name);
		if (written.length > 0) await this.nameUnloadedReaders(written);
	}

	private hasPendingWrites(tableKey: string): boolean {
		const store = this.stores.get(tableKey);
		if (!store) return false;
		const pending = this.getCoordinator().getPendingOpsForStore(store);
		return pending.puts.size > 0 || pending.deletes.size > 0;
	}

	/**
	 * {@link nameUnloadedReaders} for a plain or lens view that an event reports created, replaced or
	 * dropped. The names go on the record, and on an atomic provider into the durable set, in a
	 * `persistQueue` task, so call this before queueing the write of the view's own entry.
	 */
	private nameReadersOfPlainView(viewName: string, unchanged?: () => Promise<boolean>): void {
		// With every stored view loaded or named, what they read is of no use until one is unloaded,
		// and that discards the reading. So an ordinary session does not read the catalog again here.
		if (this.storedViewReads && this.unrecordedViews(this.storedViewReads).length === 0) return;
		this.forgetStoredViewReads();
		const asOf = this.storedViewReadsForgotten;
		const names = this.updateStaleMvRecord();
		const since = this.staleMvsNamedInQueue.length;
		this.enqueuePersist(async () => {
			await this.seedStaleMvRecord();
			// Read before this view's own entry is written, and kept all the same: a stored view
			// that reads this one is on the record from here on, and the others do not depend on it.
			const readers = this.unrecordedReaders(await this.readStoredViewReads(asOf), [viewName]);
			if (readers.length === 0 || await unchanged?.()) return;
			this.recordInQueue(readers);
			if (this.atomicProvider) await this.writeStaleMvNames(names, since);
		});
	}

	/** The stored views the database holds no maintained table for. */
	private unloadedViews(reads: StoredViewReads): string[] {
		if (reads.viewNames.length === 0) return [];
		const loaded = new Set(this.subscribedDb?.schemaManager.getAllMaintainedTables().map(recordName));
		return reads.viewNames.filter(name => !loaded.has(name));
	}

	private unrecordedViews(reads: StoredViewReads): string[] {
		return this.unloadedViews(reads).filter(name => !this.staleMvRecord.has(name));
	}

	private unrecordedReaders(reads: StoredViewReads, changed: Iterable<string>): string[] {
		const names = new Set([...changed].map(name => name.toLowerCase()));
		return this.unrecordedViews(reads).filter(view => reads.mayRead(view, names));
	}

	/** {@link storedViewReads}, read from the catalog if necessary; rejects if that fails. */
	private async loadStoredViewReads(): Promise<StoredViewReads> {
		while (!this.storedViewReads) {
			const asOf = this.storedViewReadsForgotten;
			await this.runOnPersistQueue(() => this.readStoredViewReads(asOf));
		}
		return this.storedViewReads;
	}

	/**
	 * Body of a `persistQueue` task, which the catalog writes of all earlier events have preceded.
	 * @param asOf {@link storedViewReadsForgotten} when the task was queued
	 */
	private async readStoredViewReads(asOf: number): Promise<StoredViewReads> {
		return this.storedViewReads ?? this.keepStoredViewReads(new StoredViewReads(await this.loadCatalogEntries()), asOf);
	}

	/** Keep `reads` unless an event since `asOf` may have made it out of date. */
	private keepStoredViewReads(reads: StoredViewReads, asOf: number): StoredViewReads {
		if (asOf === this.storedViewReadsForgotten) this.storedViewReads = reads;
		return reads;
	}

	private forgetStoredViewReads(): void {
		this.storedViewReads = undefined;
		this.storedViewReadsForgotten++;
	}

	/**
	 * Name the MVs whose refill or repair `rehydrateCatalog` is about to start, durably on an atomic
	 * provider. A refill can drop the stored table and fill a new one, and a crash in between can
	 * leave the table's catalog entry over a store without rows. An MV not on the record gets here
	 * when its definition, a view it reads or an uncommitted write made the engine decline to adopt
	 * it, or when {@link repairMaintainedTables} found it to need repair.
	 *
	 * Inside a transaction the name stays until the commit. The refill is stored at once, but may
	 * have read rows that are not, such as those the isolation wrapper holds back.
	 *
	 * NOTE: a memory-backed MV is always refilled, so it costs a synced write here at every open
	 * although it has no stored rows to protect; if a catalog with many of them opens slowly, have
	 * the engine pass the backing module's name and skip those.
	 */
	private async recordMvRefills(names: readonly string[]): Promise<void> {
		const inTransaction = !(this.subscribedDb?.getAutocommit() ?? true);
		for (const name of names) {
			this.staleMvRecord.add(name);
			if (inTransaction) this.staleMvsAwaitingCommit.add(name);
		}
		this.persistStaleMvSetIfChanged();
		await this.persistQueue;
	}

	/**
	 * Bring {@link staleMvRecord} up to date with the engine's flags and return its names, sorted.
	 * The single source of truth for both the clean-shutdown marker payload and the durable
	 * stale-MV set; a named MV refills on reopen, which makes it current. A name
	 *
	 * - **enters** while its maintained table is flagged, for either reason: `derivation.stale` —
	 *   row-time maintenance detached mid-session (a body-relevant
	 *   `table_modified`/`table_removed` on a source, or a cascade backing-invalidation) — or a
	 *   host's `Database.markMaterializedViewBehind`. {@link recordUncommittedAttach} adds a view
	 *   whose attach is not committed yet, {@link seedStaleMvRecord} the names the last session
	 *   left, `rehydrateCatalog` those it is about to refill or could not import, and
	 *   {@link nameUnloadedReaders} those that are not loaded while something they read changes;
	 * - **leaves** when its maintained table is not flagged and the rows that made it current are
	 *   committed (see {@link staleMvsAwaitingCommit}), or when the view is dropped or detached
	 *   ({@link forgetStaleMv});
	 * - **stays** while the database holds no maintained table of that name: its schema was
	 *   detached, its import failed, or the database is closed. None of these brings its stored
	 *   rows up to date.
	 *
	 * Memory-backed MVs that appear here are harmless — their catalog entries always refill (no
	 * phase-1 pre-existing backing), so withholding trust from them is a no-op.
	 *
	 * @param uncommitted whether the rows that made a view current may still be uncommitted
	 */
	private updateStaleMvRecord(uncommitted = this.moduleCoordinator?.isInTransaction() ?? false): string[] {
		for (const mv of this.subscribedDb?.schemaManager.getAllMaintainedTables() ?? []) {
			const name = recordName(mv);
			if (storedRowsMayDiffer(mv.derivation)) {
				this.staleMvRecord.add(name);
				this.staleMvsAwaitingCommit.delete(name);
			} else if (this.staleMvRecord.has(name) && !this.staleMvsAwaitingCommit.has(name)) {
				if (uncommitted) this.staleMvsAwaitingCommit.add(name);
				else this.staleMvRecord.delete(name);
			}
		}
		return [...this.staleMvRecord].sort();
	}

	/** Remove a dropped or detached MV from the record: it has no catalog entry left to adopt. */
	private forgetStaleMv(name: string): void {
		this.staleMvRecord.delete(name);
		this.staleMvsAwaitingCommit.delete(name);
	}

	/**
	 * Coordinator callback, run before the batch is written: the list naming an attached view has to
	 * be durable before its rows are. The writes queued ahead of it can outlast the statement, and
	 * a crash would then leave the new rows under the view's earlier definition.
	 *
	 * NOTE: a `persistQueue` task that commits on the coordinator would wait here for itself. Every
	 * task today only reads and writes the catalog.
	 */
	private async persistAwaitingMvsFirst(): Promise<void> {
		if (this.staleMvsAwaitingCommit.size > 0) await this.persistQueue;
	}

	/** Coordinator commit callback, run once the batch is written: every pending row is stored. */
	private releaseCommittedStaleMvs(): void {
		if (this.staleMvsAwaitingCommit.size === 0) return;
		this.staleMvsAwaitingCommit.clear();
		// The coordinator still reports its transaction as open while it runs callbacks.
		this.persistStaleMvSetIfChanged(false);
	}

	/**
	 * End the session's record at close, returning the names for the marker and the durable set.
	 * A refresh still uncommitted is discarded with the coordinator, so its name is among them, and
	 * a commit in a later session must not release it.
	 */
	protected closeStaleMvRecord(): string[] {
		const names = this.updateStaleMvRecord();
		this.staleMvsAwaitingCommit.clear();
		return names;
	}

	/**
	 * Update the record of stale MVs and, only when it differs from the last value
	 * enqueued this subscription (`StoreModuleBase.lastPersistedStaleMvs`), enqueue a `sync: true`
	 * point-write of it onto `StoreModuleBase.persistQueue`. The compare-skip keeps an unrelated
	 * `table_modified` (a tag swap that changes no MV's staleness) from costing an fsync.
	 *
	 * The update reads the stale and behind flags synchronously (the flags are current at
	 * listener-dispatch time); the field is updated synchronously at enqueue time, and
	 * `persistQueue` serializes the writes in order, so the field always names the last
	 * enqueued value. Riding `persistQueue` (rather than a bare `put`) also serializes
	 * this `sync` behind the triggering event's own source-DDL compare-write, so the
	 * stale-set becomes durable no-later-than the source DDL that caused the staleness —
	 * the ordering the adopt soundness argument depends on. For an attach the order is the
	 * reverse, list before catalog entry (see {@link recordUncommittedAttach}) and before the rows
	 * (see {@link persistAwaitingMvsFirst}). A name is removed only after the rows that made its
	 * view current are written, so a crash between the two costs one refill.
	 *
	 * NOTE: every behind mark, and every refresh that ends one, costs one synced write; if a
	 * host marks and refreshes at high frequency and this write shows up, batch it.
	 */
	private persistStaleMvSetIfChanged(uncommitted?: boolean): void {
		// On every provider: `closeAll` writes the record to the clean-shutdown marker.
		const names = this.updateStaleMvRecord(uncommitted);
		const json = JSON.stringify(names);
		// Only an atomic-capable session writes the durable set — it is the sole reader and
		// trust basis (see `StoreModuleBase.atomicProvider`); a non-atomic session's trust basis is the
		// clean-shutdown marker, so writing the set there is both useless and a soundness
		// hazard (it could be trusted by a later atomic reopen).
		if (!this.atomicProvider || json === this.lastPersistedStaleMvs) return;
		this.lastPersistedStaleMvs = json;
		const since = this.staleMvsNamedInQueue.length;
		this.enqueuePersist(async () => {
			try {
				await this.writeStaleMvNames(names, since);
			} catch (e) {
				// The baseline names a set that is not on disk; without it the next event writes again.
				this.lastPersistedStaleMvs = undefined;
				throw e;
			}
		});
	}

	/**
	 * Write the durable set from within a `persistQueue` task: `names`, the record when the task was
	 * queued, and what tasks have put on it since then, the seed included. Not the record as it now
	 * stands: a name that has left it may have left for an event whose catalog writes come later.
	 *
	 * Synced, as the delete of the clean-shutdown marker is, so that a crash leaves the last value
	 * written. A backend without a durability option ignores that.
	 *
	 * @param since length of {@link staleMvsNamedInQueue} when the task was queued
	 */
	private async writeStaleMvNames(names: readonly string[], since: number): Promise<void> {
		await this.seedStaleMvRecord();
		const all = new Set([...names, ...this.staleMvsNamedInQueue.slice(since)]);
		await this.writeStaleMvEntry(STALE_MVS_META_NAME, [...all].sort(), { sync: true });
	}
}
