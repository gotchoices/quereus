/**
 * Adopt-without-refill at catalog rehydrate.
 *
 * The reopen matrix for the durable-backing adopt fast path: under a clean
 * shutdown (attested by the single-use `\x00meta\x00clean_shutdown` catalog
 * marker), a store-hosted maintained table whose backing phase 1 already
 * rehydrated (as a plain table under the MV's own name) is trusted as-is —
 * the MV registers without re-running its body. Any failed gate falls back
 * to the always-correct drop+refill.
 *
 * **Sentinel-divergence probe.** Each scenario plants a sentinel row directly
 * into the backing's physical KV store between sessions — content the body
 * would never produce. A post-reopen `select` of the MV serving the sentinel
 * PROVES the backing was adopted (no refill ran); the sentinel's absence
 * proves a refill. This is the adopt-vs-refill oracle throughout.
 *
 * Provider mirrors `view-mv-persistence.spec.ts`: persistent in-memory byte
 * maps whose `closeStore`/`closeAll` are no-ops, so a logical
 * `StoreModule.closeAll()` (which drains the persist queue and writes the
 * clean-shutdown marker) survives and a fresh module can reopen the same
 * storage. Skipping `StoreModule.closeAll()` therefore simulates a crash.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import {
	BUILTIN_SEMANTICS_EDITION, Database, INTEGER_TYPE, MemoryTableModule, TEXT_TYPE, asyncIterableToArray, createScalarFunction, scalarReturn,
	type SqlValue,
} from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
import {
	StoreModule,
	InMemoryKVStore,
	buildCatalogKey,
	buildDataKey,
	serializeRow,
	buildMetaCatalogKey,
	buildMaterializedViewCatalogKey,
	CLEAN_SHUTDOWN_META_NAME,
	MV_RULES_LOADED_META_NAME,
	STALE_MVS_META_NAME,
	type AtomicBatch,
	type KVStore,
	type KVStoreProvider,
	type RehydrationResult,
} from '../src/index.js';

type PersistentProvider = KVStoreProvider & {
	stores: Map<string, InMemoryKVStore>;
	_hardClose: () => void;
};

/** Have `store` call `changed` after each put, delete and batch; a batch counts as one write. */
function reportWrites(store: InMemoryKVStore, changed: () => Promise<void>): void {
	const put = store.put.bind(store);
	const del = store.delete.bind(store);
	store.put = async (key, value, options) => { await put(key, value, options); await changed(); };
	store.delete = async (key, options) => { await del(key, options); await changed(); };
	store.batch = () => {
		const ops: Array<() => Promise<void>> = [];
		return {
			put(key, value) { ops.push(() => put(key, value)); },
			delete(key) { ops.push(() => del(key)); },
			async write() {
				for (const op of ops) await op();
				ops.length = 0;
				await changed();
			},
			clear() { ops.length = 0; },
		};
	};
}

/**
 * A persistent in-memory provider mirroring `view-mv-persistence.spec.ts`: byte
 * maps whose `closeStore`/`closeAll` are no-ops, so a logical `StoreModule.closeAll()`
 * survives and a fresh module can reopen the same storage; skipping `closeAll()`
 * therefore simulates a crash.
 *
 * `opts.atomic` additionally exposes `beginAtomicBatch` — the capability the adopt
 * fast path's gate-5 drop hinges on (method PRESENCE is the gate, matching both the
 * coordinator wiring and `rehydrateCatalog`'s check). The batch is faithfully
 * all-or-nothing for these logical tests: in-memory has no torn-write crash, so
 * applying the queued ops sequentially on `write()` is atomic enough; what matters is
 * that the provider advertises the capability so rehydrate trusts the durable
 * stale-MV set instead of the crash-losable clean-shutdown marker.
 *
 * `opts.stores` lets two providers share one byte-map — used to model a capability
 * gained (upgrade) or lost (downgrade) BETWEEN sessions over the same on-disk store.
 *
 * `opts.onBatchWritten` runs once an atomic batch's rows are stored, before the commit
 * that wrote them goes on.
 *
 * `opts.onStoreChanged` runs after each write, batch or table deletion takes effect, before its
 * caller goes on.
 */
function createPersistentProvider(opts?: {
	atomic?: boolean;
	stores?: Map<string, InMemoryKVStore>;
	onBatchWritten?: () => Promise<void>;
	onStoreChanged?: (stores: ReadonlyMap<string, InMemoryKVStore>) => Promise<void>;
}): PersistentProvider {
	const stores = opts?.stores ?? new Map<string, InMemoryKVStore>();
	const changed = async (): Promise<void> => { await opts?.onStoreChanged?.(stores); };
	const watched = new WeakSet<InMemoryKVStore>();
	const getOrCreate = (key: string): InMemoryKVStore => {
		let s = stores.get(key);
		if (!s) {
			s = new InMemoryKVStore();
			stores.set(key, s);
		}
		if (opts?.onStoreChanged && !watched.has(s)) {
			watched.add(s);
			reportWrites(s, changed);
		}
		return s;
	};

	const beginAtomicBatch = (): AtomicBatch => {
		const ops: Array<{ store: KVStore; key: Uint8Array; value?: Uint8Array }> = [];
		return {
			put(store, key, value) { ops.push({ store, key, value }); },
			delete(store, key) { ops.push({ store, key }); },
			async write() {
				for (const op of ops) {
					if (op.value !== undefined) await op.store.put(op.key, op.value);
					else await op.store.delete(op.key);
				}
				ops.length = 0;
				await opts?.onBatchWritten?.();
			},
			clear() { ops.length = 0; },
		};
	};

	return {
		stores,
		async getStore(schemaName: string, tableName: string) {
			return getOrCreate(`${schemaName}.${tableName}`);
		},
		async getIndexStore(schemaName: string, tableName: string, indexName: string) {
			return getOrCreate(`${schemaName}.${tableName}_idx_${indexName}`);
		},
		async getStatsStore() {
			return getOrCreate('__stats__');
		},
		async getCatalogStore() {
			return getOrCreate('__catalog__');
		},
		async closeStore() { /* no-op: durable storage survives a logical close */ },
		async closeIndexStore() { /* no-op */ },
		async closeAll() { /* no-op: data survives module close, mirroring real disk */ },
		async deleteTableStores(schemaName: string, tableName: string, indexNames: readonly string[]) {
			// A refill's drop must destroy the physical stores (mirrors a real provider).
			stores.delete(`${schemaName}.${tableName}`);
			for (const i of indexNames) stores.delete(`${schemaName}.${tableName}_idx_${i}`);
			await changed();
		},
		...(opts?.atomic ? { beginAtomicBatch } : {}),
		_hardClose() {
			for (const s of stores.values()) void s.close();
			stores.clear();
		},
	};
}

/** A copy of everything the provider has stored: what a crash at this moment would leave. */
async function copyStores(stores: ReadonlyMap<string, InMemoryKVStore>): Promise<Map<string, InMemoryKVStore>> {
	const copy = new Map<string, InMemoryKVStore>();
	for (const [name, store] of stores) {
		const target = new InMemoryKVStore();
		for await (const { key, value } of store.iterate()) await target.put(key, value);
		copy.set(name, target);
	}
	return copy;
}

/** What the clean-shutdown marker or the durable stale-MV set holds, with `stale` as its names. */
function staleMvEntry(stale: readonly string[], edition = BUILTIN_SEMANTICS_EDITION): string {
	return JSON.stringify({ edition, stale });
}

async function rows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	return (await asyncIterableToArray(db.eval(sql))) as Record<string, unknown>[];
}

describe('materialized-view adopt-without-refill at rehydrate', () => {
	let provider: ReturnType<typeof createPersistentProvider>;

	beforeEach(() => { provider = createPersistentProvider(); });
	afterEach(() => { provider._hardClose(); });

	/** A fresh db + module over the shared provider (first session). */
	function open({ isolated = false } = {}): { db: Database; mod: StoreModule } {
		const db = new Database();
		const mod = new StoreModule(provider);
		db.registerModule('store', isolated
			? new IsolationModule({ underlying: mod, overlay: new MemoryTableModule() })
			: mod);
		return { db, mod };
	}

	/** A brand-new db + module rehydrates the same provider's catalog. */
	async function reopen(opts?: { isolated?: boolean }): Promise<{ db: Database; mod: StoreModule; result: RehydrationResult }> {
		const { db, mod } = open(opts);
		const result = await mod.rehydrateCatalog(db);
		return { db, mod, result };
	}

	/** What a crash after each write that `act` makes would leave, and then what `act` itself leaves. */
	async function crashesDuring(act: () => Promise<void>): Promise<Map<string, InMemoryKVStore>[]> {
		const crashes: Map<string, InMemoryKVStore>[] = [];
		provider = createPersistentProvider({
			atomic: true,
			stores: await copyStores(provider.stores),
			onStoreChanged: async now => { crashes.push(await copyStores(now)); },
		});
		await act();
		crashes.push(await copyStores(provider.stores));
		return crashes;
	}

	/** Plant a sentinel row directly in a backing's physical data store. */
	async function plantSentinel(storeName: string, row: number[]): Promise<void> {
		const s = provider.stores.get(storeName);
		expect(s, `physical store ${storeName} exists`).to.not.be.undefined;
		await s!.put(buildDataKey([row[0]]), serializeRow(row));
	}

	/** True when the catalog currently holds the clean-shutdown marker. */
	async function markerPresent(): Promise<boolean> {
		const catalog = await provider.getCatalogStore();
		return (await catalog.get(buildMetaCatalogKey(CLEAN_SHUTDOWN_META_NAME))) !== undefined;
	}

	/** The names in a stale-MV entry as JSON text, or undefined when the entry is absent. */
	async function staleNamesIn(metaName: string): Promise<string | undefined> {
		const catalog = await provider.getCatalogStore();
		const raw = await catalog.get(buildMetaCatalogKey(metaName));
		if (!raw) return undefined;
		const { edition, stale } = JSON.parse(new TextDecoder().decode(raw)) as { edition: unknown; stale: unknown };
		expect(edition, `edition of '${metaName}'`).to.equal(BUILTIN_SEMANTICS_EDITION);
		return JSON.stringify(stale);
	}

	/** The names in the clean-shutdown marker as JSON text, or undefined when it is absent. */
	const markerValue = (): Promise<string | undefined> => staleNamesIn(CLEAN_SHUTDOWN_META_NAME);

	/** The names in the durable stale-MV set as JSON text, or undefined when it is absent. */
	const durableStaleValue = (): Promise<string | undefined> => staleNamesIn(STALE_MVS_META_NAME);

	/** Overwrite each stale-MV entry the last session left with `content`. */
	async function rewriteStaleMvEntries(content: string): Promise<void> {
		const catalog = await provider.getCatalogStore();
		for (const name of [CLEAN_SHUTDOWN_META_NAME, STALE_MVS_META_NAME]) {
			const key = buildMetaCatalogKey(name);
			if (await catalog.get(key) !== undefined) await catalog.put(key, new TextEncoder().encode(content));
		}
	}

	/** Delete the durable stale-MV set entry (simulate a pre-ticket store / old code). */
	async function deleteDurableStale(): Promise<void> {
		const catalog = await provider.getCatalogStore();
		await catalog.delete(buildMetaCatalogKey(STALE_MVS_META_NAME));
	}

	/** Standard first session: store source + store-backed MV (+ a plain view so
	 *  every rehydrate phase runs alongside the meta marker), cleanly closed. */
	async function seedSession(): Promise<void> {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10), (2, 20)');
		await db.exec('create materialized view mv using store as select id, v from src');
		await db.exec('create view plain as select id from src');
		await mod.closeAll();
	}

	/** Why a view's stored rows can lack a source change, and what puts `mv` in that state. */
	const LAGGING = {
		stale: db => db.exec('alter table src alter column v set data type text'),
		behind: async db => { db.markMaterializedViewBehind('main', 'mv'); },
	} satisfies Record<string, (db: Database) => Promise<void>>;

	/** A session whose `mv` stores row 1 while its body yields rows 1 and 2. */
	async function openLagging(cause: keyof typeof LAGGING): Promise<{ db: Database; mod: StoreModule }> {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv using store as select id from src where v <> 5');
		await LAGGING[cause](db);
		await db.exec('insert into src values (2, 20)');
		return { db, mod };
	}

	/** Reopen the store and check that `mv` serves what its body yields. */
	async function expectReopenServesBothRows(): Promise<void> {
		const { db, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db, 'select id from mv order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
	}

	it('adopts a store backing after a clean shutdown: the sentinel survives and serves', async () => {
		await seedSession();
		expect(await markerPresent(), 'closeAll wrote the marker').to.equal(true);
		await plantSentinel('main.mv', [99, 990]);

		const { db, result } = await reopen();
		expect(result.errors, 'marker + tables + view + MV rehydrate cleanly').to.have.lengthOf(0);
		expect(result.materializedViews).to.deep.equal(['main.mv']);
		expect(await markerPresent(), 'marker consumed (single-use)').to.equal(false);

		// The sentinel is served through the MV — the body was NOT re-run.
		expect(await rows(db, 'select id, v from mv order by id'))
			.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 99, v: 990 }]);

		// Adopted, not just registered: row-time maintenance is live.
		await db.exec('insert into src values (3, 30)');
		await db.exec('delete from src where id = 1');
		expect(await rows(db, 'select id, v from mv order by id'))
			.to.deep.equal([{ id: 2, v: 20 }, { id: 3, v: 30 }, { id: 99, v: 990 }]);

		const mv = db.schemaManager.getMaintainedTable('main', 'mv')!;
		expect(mv.vtabModuleName).to.equal('store');
		expect(mv.derivation.stale ?? false).to.equal(false);
		expect(db.schemaManager.getTable('main', 'mv')!.vtabModuleName).to.equal('store');
	});

	it('the marker is single-use: a second rehydrate without an intervening close refills', async () => {
		await seedSession();
		await plantSentinel('main.mv', [99, 990]);

		// First reopen consumes the marker and adopts (sentinel preserved).
		const r1 = await reopen();
		expect(r1.result.errors).to.have.lengthOf(0);
		expect(await rows(r1.db, 'select id from mv where id = 99')).to.deep.equal([{ id: 99 }]);

		// Second reopen WITHOUT closing r1 (a crash after the first open): no
		// marker, so the adopt gate fails and the backing refills — divergence heals.
		const r2 = await reopen();
		expect(r2.result.errors).to.have.lengthOf(0);
		expect(await rows(r2.db, 'select id, v from mv order by id'), 'refilled from the body')
			.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);

		// A clean close re-arms the fast path for the next open.
		await r2.mod.closeAll();
		await plantSentinel('main.mv', [98, 980]);
		const r3 = await reopen();
		expect(r3.result.errors).to.have.lengthOf(0);
		expect(await rows(r3.db, 'select id from mv where id = 98'), 'adopts again after clean close')
			.to.deep.equal([{ id: 98 }]);
	});

	it('no marker — a skipped closeAll (simulated crash) refills', async () => {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv using store as select id, v from src');
		// Flush the MV catalog entry WITHOUT the clean close (no marker written).
		await mod.whenCatalogPersisted();
		expect(await markerPresent(), 'no marker without closeAll').to.equal(false);
		await plantSentinel('main.mv', [99, 990]);

		const { db: db2, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db2, 'select id, v from mv order by id'), 'sentinel scrubbed by the refill')
			.to.deep.equal([{ id: 1, v: 10 }]);
	});

	// `select distinct` is maintained only by a full rebuild, which a create over a source past the
	// limit is refused for. A stored view exists already.
	it('a view whose source is past the full-rebuild size limit reopens maintained, adopted or refilled', async () => {
		const reopenPastLimit = async (): Promise<{ db: Database; result: RehydrationResult }> => {
			const { db, mod } = open();
			await db.exec('pragma materialized_view_rebuild_row_threshold = 1');
			return { db, result: await mod.rehydrateCatalog(db) };
		};
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10), (2, 20)');
		await db.exec('create materialized view mv using store as select distinct v from src');
		await mod.closeAll();
		await plantSentinel('main.mv', [99]);

		const adopted = await reopenPastLimit();
		expect(adopted.result.errors).to.have.lengthOf(0);
		expect(await rows(adopted.db, 'select v from mv order by v'), 'adopted: the sentinel is served')
			.to.deep.equal([{ v: 10 }, { v: 20 }, { v: 99 }]);
		await adopted.db.exec('insert into src values (3, 30)');
		expect(await rows(adopted.db, 'select v from mv order by v'), 'maintained after the adopt')
			.to.deep.equal([{ v: 10 }, { v: 20 }, { v: 30 }]);

		// The adopting session was not closed, so nothing vouches for the rows now.
		await plantSentinel('main.mv', [99]);
		const refilled = await reopenPastLimit();
		expect(refilled.result.errors).to.have.lengthOf(0);
		expect(await rows(refilled.db, 'select v from mv order by v'), 'refilled from the body')
			.to.deep.equal([{ v: 10 }, { v: 20 }, { v: 30 }]);
		await refilled.db.exec('insert into src values (4, 40)');
		expect(await rows(refilled.db, 'select v from mv order by v'), 'maintained after the refill')
			.to.deep.equal([{ v: 10 }, { v: 20 }, { v: 30 }, { v: 40 }]);
	});

	it('a source shape change between sessions fails the shape gate: refill matches the new shape', async () => {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv using store as select * from src');
		await mod.closeAll();

		// Session 2: widen the source so the `select *` body re-plans wider than
		// the persisted 2-column backing, then close cleanly (marker present —
		// every gate but shape passes on the next open).
		const s2 = await reopen();
		expect(s2.result.errors).to.have.lengthOf(0);
		await s2.db.exec('alter table src add column w integer default 7');
		await s2.mod.closeAll();
		await plantSentinel('main.mv', [99, 990]);

		const { db: db3, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db3, 'select id, v, w from mv order by id'), 'refilled to the re-planned 3-column shape')
			.to.deep.equal([{ id: 1, v: 10, w: 7 }]);
		expect(await rows(db3, 'select count(*) as n from mv where id = 99')).to.deep.equal([{ n: 0 }]);
	});

	it('a table-form IMPLICIT MV reshapes on reopen after a source widening (live-create channel)', async () => {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		// The IMPLICIT `create table … maintained as` form (no rename-list clause):
		// records derivation.columns = undefined, so its `select *` body reshapes its
		// source on reopen — the table-form analogue of the sugar `select *` test above,
		// authored through the LIVE-create channel this ticket fixed.
		await db.exec('create table mv (id integer primary key, v integer) using store maintained as select * from src');
		await mod.closeAll();

		// Session 2: widen the source so the `select *` body re-plans wider than the
		// persisted 2-column backing, then close cleanly (marker present).
		const s2 = await reopen();
		expect(s2.result.errors).to.have.lengthOf(0);
		await s2.db.exec('alter table src add column w integer default 7');
		await s2.mod.closeAll();
		await plantSentinel('main.mv', [99, 990]);

		const { db: db3, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db3, 'select id, v, w from mv order by id'), 'refilled to the re-planned 3-column shape')
			.to.deep.equal([{ id: 1, v: 10, w: 7 }]);
		expect(await rows(db3, 'select count(*) as n from mv where id = 99')).to.deep.equal([{ n: 0 }]);
	});

	it('a declared-column arity mismatch under trust errors per-entry without dropping the backing', async () => {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv (a, b) using store as select * from src');
		await mod.closeAll();

		// Session 2: widen the source so the `select *` body produces three columns
		// under the two-column declared list — the entry can never materialize.
		const s2 = await reopen();
		expect(s2.result.errors).to.have.lengthOf(0);
		await s2.db.exec('alter table src add column w integer default 7');
		await s2.mod.closeAll();
		await plantSentinel('main.mv', [99, 990]);

		// The `alter table src` marked mv stale, so closeAll's marker names it —
		// which would force the *refill* path (drop-then-rebuild, covered by the
		// stale-at-close tests). Re-arm full trust here to isolate the *adopt* path's
		// handling of a body that can never materialize: its arity check fires BEFORE
		// any drop (`tryAdoptPreExistingBacking`), so the durable backing survives as a
		// plain table for a later DDL fix instead of being destroyed for nothing.
		const catalog = await provider.getCatalogStore();
		await catalog.put(buildMetaCatalogKey(CLEAN_SHUTDOWN_META_NAME), new TextEncoder().encode(staleMvEntry([])));

		const { db: db3, result } = await reopen();
		expect(result.errors, 'one per-entry error').to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/2 declared columns but body produces 3/i);
		expect(db3.schemaManager.getMaintainedTable('main', 'mv'), 'no MV record').to.be.undefined;
		// The durable backing was NOT dropped first (the refill arm would have
		// destroyed the rows before raising the same error): it stays a plain table.
		expect(db3.schemaManager.getTable('main', 'mv'), 'backing still registered').to.not.be.undefined;
		expect(await provider.stores.get('main.mv')!.get(buildDataKey([99])), 'sentinel row preserved').to.not.be.undefined;
	});

	it('refill-path twin: a declared-column arity mismatch errors per-entry without dropping the backing', async () => {
		// Guards assertDeclaredColumnArity's placement ABOVE the adopt/refill branch in
		// importMaterializedView. Unlike the adopt-path twin above (which manually re-arms
		// `[]` to force trust), this test does NOT re-arm the marker — the `alter table src`
		// in session 2 marks mv stale-at-close, so closeAll writes a marker naming it and
		// session 3 takes the REFILL path. The arity guard fires BEFORE the DROP, so the
		// durable backing is preserved as a plain table instead of being destroyed for nothing.
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv (a, b) using store as select * from src');
		await mod.closeAll();

		// Session 2: widen the source so the `select *` body produces 3 columns under
		// the 2-column declared list — the entry can never materialize. The alter marks
		// mv stale-at-close; closeAll writes a marker naming it (no re-arm needed).
		const s2 = await reopen();
		expect(s2.result.errors).to.have.lengthOf(0);
		await s2.db.exec('alter table src add column w integer default 7');
		await s2.mod.closeAll();
		// Do NOT re-arm `[]` — stale-at-close set already names mv, forcing the REFILL path.
		await plantSentinel('main.mv', [99, 990]);

		const { db: db3, result } = await reopen();
		expect(result.errors, 'one per-entry error').to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/2 declared columns but body produces 3/i);
		expect(db3.schemaManager.getMaintainedTable('main', 'mv'), 'no MV record').to.be.undefined;
		// The durable backing was NOT dropped before the error: assertDeclaredColumnArity fires
		// above the drop in importMaterializedView, so rows survive for a later DDL fix.
		expect(db3.schemaManager.getTable('main', 'mv'), 'backing still registered').to.not.be.undefined;
		expect(await provider.stores.get('main.mv')!.get(buildDataKey([99])), 'sentinel row preserved').to.not.be.undefined;
	});

	it('a memory source fails the same-module gate: refill every reopen', async () => {
		const { db, mod } = open();
		// An anchor store table establishes persistence; the source is MEMORY.
		await db.exec('create table anchor (id integer primary key) using store');
		await db.exec('create table memsrc (id integer primary key, v integer)');
		await db.exec('insert into memsrc values (1, 10)');
		await db.exec('create materialized view mv using store as select id, v from memsrc');
		await mod.closeAll();
		await plantSentinel('main.mv', [99, 990]);

		// The memory source does not persist — recreate it (fresh content) BEFORE
		// rehydrating, so the body plans; the cross-module gate still forces refill
		// (the persisted backing rows are stale relative to the just-recreated source).
		const { db: db2, mod: mod2 } = open();
		await db2.exec('create table memsrc (id integer primary key, v integer)');
		await db2.exec('insert into memsrc values (1, 11), (2, 22)');
		const result = await mod2.rehydrateCatalog(db2);
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db2, 'select id, v from mv order by id'), 'refilled from the fresh memory source')
			.to.deep.equal([{ id: 1, v: 11 }, { id: 2, v: 22 }]);
	});

	/**
	 * A backing whose primary key is a TEXT column with NO explicit `collate`.
	 *
	 * The store keys such a column under its table-level key collation K (default
	 * NOCASE — `reconcilePkCollations`), so the PERSISTED backing reads
	 * `COLLATE NOCASE` while the body's output type says BINARY. Until the engine
	 * ran the derived shape through the module's own `normalizeCreateSchema`, gate 2
	 * compared the post-reconcile persisted schema against a pre-reconcile derived
	 * shape and refilled EVERY reopen — a full body re-execution proportional to the
	 * source data. These pin the fast path AND the divergences that must still refill.
	 */
	describe('text primary-key backing (module-normalized collation)', () => {
		/** Plant a sentinel into a TEXT-keyed backing. The physical key must be encoded
		 *  under the same per-column key collation the backing declares, else the row
		 *  lands off-key. */
		async function plantTextSentinel(storeName: string, row: SqlValue[], collation = 'NOCASE'): Promise<void> {
			const s = provider.stores.get(storeName);
			expect(s, `physical store ${storeName} exists`).to.not.be.undefined;
			await s!.put(buildDataKey([row[0]], undefined, undefined, [collation]), serializeRow(row));
		}

		/** Source + a group-by MV whose backing PK is the implicit-collation text column `a`. */
		async function seedTextKeyed(moduleClause = 'using store'): Promise<void> {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, a text not null, b integer) using store');
			await db.exec("insert into src values (1, 'x', 10), (2, 'y', 20)");
			await db.exec(`create materialized view mv ${moduleClause} as select a, count(*) as n, sum(b) as s from src group by a`);
			await mod.closeAll();
		}

		it('adopts across a clean reopen — and again on a second consecutive reopen', async () => {
			await seedTextKeyed();
			await plantTextSentinel('main.mv', ['zz', 7, 700]);

			const s2 = await reopen();
			expect(s2.result.errors).to.have.lengthOf(0);
			expect(s2.result.materializedViews).to.deep.equal(['main.mv']);
			// The sentinel serves ⇒ the body was NOT re-run. Pre-fix this refilled.
			expect(await rows(s2.db, 'select a, n, s from mv order by a'), 'adopted — sentinel served')
				.to.deep.equal([
					{ a: 'x', n: 1, s: 10 }, { a: 'y', n: 1, s: 20 }, { a: 'zz', n: 7, s: 700 },
				]);
			// Adopted, not merely registered: row-time maintenance is armed.
			await s2.db.exec("insert into src values (3, 'x', 5)");
			expect(await rows(s2.db, 'select a, n, s from mv where a = \'x\''))
				.to.deep.equal([{ a: 'x', n: 2, s: 15 }]);

			// The first adopt must leave the backing in a state the NEXT open also accepts.
			await s2.mod.closeAll();
			const s3 = await reopen();
			expect(s3.result.errors).to.have.lengthOf(0);
			expect(await rows(s3.db, 'select a, n, s from mv order by a'), 'adopts again on the second reopen')
				.to.deep.equal([
					{ a: 'x', n: 2, s: 15 }, { a: 'y', n: 1, s: 20 }, { a: 'zz', n: 7, s: 700 },
				]);
		});

		it("a non-default `using store(collation = 'BINARY')` backing adopts (K read from the backing's own args)", async () => {
			// K comes from the BACKING's stored module args, not a session default and not
			// the source's args: the persisted backing keys `a` under BINARY here, and the
			// derived shape must normalize to the same.
			await seedTextKeyed("using store(collation = 'BINARY')");
			await plantTextSentinel('main.mv', ['zz', 7, 700], 'BINARY');

			const { db, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db, 'select a, n, s from mv order by a'), 'adopted under a non-default K')
				.to.deep.equal([
					{ a: 'x', n: 1, s: 10 }, { a: 'y', n: 1, s: 20 }, { a: 'zz', n: 7, s: 700 },
				]);
		});

		it('a GENUINE collation divergence still fails the shape gate and refills', async () => {
			// The property that keeps the fix from degenerating into "ignore collation on
			// PK columns": normalization only supplies K to an IMPLICIT collation, so an
			// EXPLICIT one the persisted backing does not carry is still a real shape
			// change and must still rebuild.
			await seedTextKeyed();

			// Session 2: declare the source column RTRIM. `set collate` carries the standing
			// of a CREATE-time COLLATE clause, and a non-BINARY collation persists in the
			// source's DDL — so on reopen the body publishes an EXPLICIT RTRIM output
			// collation, which the store's reconcile leaves alone. The backing is still
			// NOCASE: the live ALTER marks the view stale rather than re-collating it.
			const s2 = await reopen();
			expect(s2.result.errors).to.have.lengthOf(0);
			await s2.db.exec('alter table src alter column a set collate rtrim');
			expect(s2.db.schemaManager.getTable('main', 'mv')!.columns[0].collation,
				'the live backing keeps the collation it was built under').to.equal('NOCASE');
			await s2.mod.closeAll();

			// Re-arm FULL trust (as the arity tests do) so gate 2 — not the stale-at-close
			// marker — is what decides.
			const catalog = await provider.getCatalogStore();
			await catalog.put(buildMetaCatalogKey(CLEAN_SHUTDOWN_META_NAME), new TextEncoder().encode(staleMvEntry([])));
			await plantTextSentinel('main.mv', ['zz', 7, 700]);

			const { db: db3, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db3, 'select a, n, s from mv order by a'), 'refilled — the sentinel is scrubbed')
				.to.deep.equal([{ a: 'x', n: 1, s: 10 }, { a: 'y', n: 1, s: 20 }]);
			// The refill rebuilt the backing at the collation the body actually produces.
			expect(db3.schemaManager.getTable('main', 'mv')!.columns[0].collation).to.equal('RTRIM');
		});

		it('a table-form key declared `collate binary` keeps its own declaration and still adopts', async () => {
			// The other reading of an implicit body collation. `create table … maintained`
			// freezes a DECLARED shape, and a text key declared `collate binary` opts out of
			// the store's K — so the module's reconcile is a no-op and the backing keys
			// BINARY. Normalization must not push it to K: that would refill this table on
			// every reopen (and make `refresh` misread a no-op as a physical re-key), the
			// exact bug this ticket removes, in mirror image. See `normalizeBackingShape`
			// § two-valued compatibility.
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, a text not null, b integer) using store');
			await db.exec("insert into src values (1, 'x', 10), (2, 'y', 20)");
			await db.exec('create table mv (a text not null collate binary primary key, n integer not null) '
				+ 'using store maintained as select a, count(*) as n from src group by a');
			expect(db.schemaManager.getTable('main', 'mv')!.columns[0].collation,
				'the declaration wins over the store K').to.equal('BINARY');
			await db.exec('refresh materialized view mv');
			await mod.closeAll();
			await plantTextSentinel('main.mv', ['zz', 7], 'BINARY');

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select a, n from mv order by a'), 'adopted — sentinel served')
				.to.deep.equal([{ a: 'x', n: 1 }, { a: 'y', n: 1 }, { a: 'zz', n: 7 }]);
			expect(db2.schemaManager.getTable('main', 'mv')!.columns[0].collation).to.equal('BINARY');
		});

		it('an `any`-typed primary key column is untouched by normalization (still adopts)', async () => {
			// `reconcilePkCollations` deliberately gates on `isTextual`, so an `any` PK keeps
			// its BINARY. The hook inherits that — it must not start rewriting `any`.
			const { db, mod } = open();
			await db.exec('create table src (k any primary key, v integer) using store');
			await db.exec("insert into src values ('a', 1), (2, 20)");
			await db.exec('create materialized view mv using store as select k, v from src');
			await mod.closeAll();
			await plantTextSentinel('main.mv', ['zz', 99], 'BINARY');

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select count(*) as c from mv'), 'adopted — sentinel present')
				.to.deep.equal([{ c: 3 }]);
		});
	});

	describe('MV-over-MV', () => {
		it('both store-backed adopt under a clean shutdown (trust composes across fixpoint rounds)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			// `amv` reads `zmv` but sorts FIRST by catalog key order. zmv's plain
			// table pre-exists from phase 1, so amv's body PLANS — the ordering gate
			// defers it (zmv's own MV entry is still pending) — and the adopt must
			// survive the deferred round (backing NOT dropped) and compose via the
			// adopt ledger in round 2.
			await db.exec('create materialized view zmv using store as select id, v from src');
			await db.exec('create materialized view amv using store as select id, v from zmv');
			await mod.closeAll();
			await plantSentinel('main.zmv', [98, 980]);
			await plantSentinel('main.amv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(result.materializedViews).to.have.members(['main.zmv', 'main.amv']);
			expect(await rows(db2, 'select id from zmv where id >= 90'), 'upstream adopted')
				.to.deep.equal([{ id: 98 }]);
			// 99 present (amv's own rows kept) and 98 ABSENT (a refill from the
			// adopted zmv would have copied 98 in and dropped 99).
			expect(await rows(db2, 'select id from amv where id >= 90'), 'dependent adopted, not refilled')
				.to.deep.equal([{ id: 99 }]);
		});

		it('a refilled upstream forces the dependent to refill (adopt-ledger gate)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view zmv using store as select * from src');
			await db.exec('create materialized view amv using store as select id, v from zmv');
			await mod.closeAll();

			// Perturb the UPSTREAM's shape only: zmv (`select *`) refills next open;
			// amv's own gates (shape `id, v`, store sources, marker) all still pass.
			const s2 = await reopen();
			expect(s2.result.errors).to.have.lengthOf(0);
			await s2.db.exec('alter table src add column w integer default 7');
			await s2.mod.closeAll();
			await plantSentinel('main.zmv', [98, 980]);
			await plantSentinel('main.amv', [99, 990]);

			const { db: db3, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db3, 'select id, v, w from zmv order by id'), 'upstream refilled to the new shape')
				.to.deep.equal([{ id: 1, v: 10, w: 7 }]);
			expect(await rows(db3, 'select id, v from amv order by id'), 'dependent refilled despite its own gates passing')
				.to.deep.equal([{ id: 1, v: 10 }]);
		});

		it('a memory upstream forces the store dependent to refill (module gate)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view mv1 as select id, v from src');
			await db.exec('create materialized view mv2 using store as select id, v from mv1');
			await mod.closeAll();
			await plantSentinel('main.mv2', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// mv1's memory backing was itself just recomputed; mv2 must follow it.
			expect(await rows(db2, 'select id, v from mv2 order by id'), 'dependent over a memory upstream refilled')
				.to.deep.equal([{ id: 1, v: 10 }]);
		});
	});

	it('adopt followed by a registration failure leaves the backing as a plain table (rows preserved)', async () => {
		await seedSession();
		// Hand-edit the persisted MV body: shape-identical (same projection, keys
		// preserved through the filter) so every adopt gate passes, but the
		// non-deterministic filter trips the row-time gate inside
		// registerMaterializedView — AFTER the adopt path has registered the backing.
		const catalog = await provider.getCatalogStore();
		await catalog.put(
			buildMaterializedViewCatalogKey('main', 'mv'),
			new TextEncoder().encode('create materialized view main.mv using store as select id, v from src where random() <> 0'),
		);
		await plantSentinel('main.mv', [99, 990]);

		const { db, result } = await reopen();
		expect(result.errors, 'one per-entry error').to.have.lengthOf(1);
		expect(result.errors[0].error.message).to.match(/non-deterministic/i);
		expect(db.schemaManager.getMaintainedTable('main', 'mv'), 'no MV record').to.be.undefined;
		// The durable backing was NOT dropped: it reverts to a plain table and the
		// rows (sentinel included) survive for a later retry to adopt.
		expect(db.schemaManager.getTable('main', 'mv'), 'backing still registered').to.not.be.undefined;
		const backingStore = provider.stores.get('main.mv')!;
		expect(await backingStore.get(buildDataKey([99])), 'sentinel row preserved').to.not.be.undefined;
	});

	it('catalog fixed point: bytes after an adopt session equal bytes after a refill session', async () => {
		await seedSession();

		const snapshot = async (): Promise<Array<[string, string]>> => {
			const catalog = await provider.getCatalogStore();
			const dec = new TextDecoder();
			const out: Array<[string, string]> = [];
			for await (const e of catalog.iterate({ gte: new Uint8Array(0), lt: new Uint8Array([0xff]) })) {
				out.push([Array.from(e.key).join(','), dec.decode(e.value)]);
			}
			return out;
		};

		// Adopt session: marker present → adopt; clean close.
		const adoptSession = await reopen();
		expect(adoptSession.result.errors).to.have.lengthOf(0);
		await adoptSession.mod.closeAll();
		const afterAdopt = await snapshot();

		// Refill session: consume the marker without closing (simulated crash),
		// then reopen again — no marker → refill; clean close.
		await reopen();
		const refillSession = await reopen();
		expect(refillSession.result.errors).to.have.lengthOf(0);
		await refillSession.mod.closeAll();
		const afterRefill = await snapshot();

		expect(afterAdopt, 'an adopted and a refilled MV leave identical catalog bytes').to.deep.equal(afterRefill);
	});

	describe('stale-at-close exclusion', () => {
		it('a stale-at-close MV refills even under a clean shutdown (structural alter + post-stale DML)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src');
			// A shape-shifting structural ALTER on the PROJECTED column v (drop not null
			// shifts the body's output nullability) fires a body-RELEVANT `table_modified`
			// on src ⇒ mv goes stale and its row-time maintenance detaches. Pin the trigger.
			// (A value-disjoint structural ALTER — e.g. a bare unprojected ADD COLUMN — no
			// longer stales: it recompiles the MV in place; see 53.4 sqllogic.)
			await db.exec('alter table src alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale, 'shape-shifting alter marked the MV stale')
				.to.equal(true);
			// NOT propagated to the backing (maintenance detached) — the divergence.
			await db.exec('insert into src (id, v) values (3, 30)');
			await mod.closeAll();
			expect(await markerValue(), 'marker names the stale MV').to.equal('["main.mv"]');
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors, 'rehydrate clean').to.have.lengthOf(0);
			// Refilled: the post-stale row is present and both the sentinel and the
			// behind-backing are scrubbed. A stale adopt would have served [1,2,99].
			expect(await rows(db2, 'select id, v from mv order by id'), 'refilled to current source content')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }]);
			expect(db2.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false, 'refill cleared staleness')
				.to.equal(false);
			// Re-armed, not merely flag-cleared: a post-reopen source write now reaches
			// the refilled backing (the very maintenance that was detached at close).
			await db2.exec('insert into src (id, v) values (4, 40)');
			expect(await rows(db2, 'select id, v from mv order by id'), 'live maintenance re-armed after refill')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }, { id: 4, v: 40 }]);
		});

		it('a stale-then-refreshed MV adopts (refresh clears the flag before close)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src');
			await db.exec('alter table src alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale).to.equal(true);
			// refresh re-materializes and re-arms maintenance, clearing `stale`.
			await db.exec('refresh materialized view mv');
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false, 'refresh cleared staleness')
				.to.equal(false);
			// Post-refresh DML now propagates to the backing again.
			await db.exec('insert into src (id, v) values (3, 30)');
			await mod.closeAll();
			expect(await markerValue(), 'nothing stale at close').to.equal('[]');
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Adopted: the sentinel survives and serves (a refill would scrub it).
			expect(await rows(db2, 'select id, v from mv order by id'), 'adopted (not stale at close)')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }, { id: 99, v: 990 }]);
		});

		it('fine-grained: only the stale-at-close MV refills, the live one adopts', async () => {
			const { db, mod } = open();
			await db.exec('create table a (id integer primary key, v integer) using store');
			await db.exec('create table b (id integer primary key, v integer) using store');
			await db.exec('insert into a values (1, 10)');
			await db.exec('insert into b values (1, 100)');
			await db.exec('create materialized view amv using store as select id, v from a');
			await db.exec('create materialized view bmv using store as select id, v from b');
			// Only `a` is altered (a shape-shifting drop not null on the projected column
			// v) ⇒ only amv goes stale; bmv stays live.
			await db.exec('alter table a alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'amv')!.derivation.stale, 'amv stale').to.equal(true);
			expect(db.schemaManager.getMaintainedTable('main', 'bmv')!.derivation.stale ?? false, 'bmv live').to.equal(false);
			await mod.closeAll();
			expect(await markerValue(), 'marker names only the stale MV').to.equal('["main.amv"]');
			await plantSentinel('main.amv', [99, 990]);
			await plantSentinel('main.bmv', [98, 980]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id from amv where id = 99'), 'stale amv refilled — sentinel scrubbed')
				.to.deep.equal([]);
			expect(await rows(db2, 'select id from bmv where id = 98'), 'live bmv adopted — sentinel survives')
				.to.deep.equal([{ id: 98 }]);
		});

		it('MV-over-MV: a stale upstream cascades, both refill', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv1 using store as select id, v from src');
			await db.exec('create materialized view mv2 using store as select id, v from mv1');
			// A body-relevant ALTER on mv1's source (a shape-shifting drop not null on
			// the projected column v) marks mv1 stale; the backing-invalidation cascade
			// (synthetic `table_modified` on `mv1`) marks mv2 stale too.
			await db.exec('alter table src alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'mv1')!.derivation.stale, 'mv1 stale').to.equal(true);
			expect(db.schemaManager.getMaintainedTable('main', 'mv2')!.derivation.stale, 'mv2 stale (cascade)').to.equal(true);
			await mod.closeAll();
			expect(JSON.parse((await markerValue())!), 'both MVs in the stale set')
				.to.have.members(['main.mv1', 'main.mv2']);
			await plantSentinel('main.mv1', [98, 980]);
			await plantSentinel('main.mv2', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Both refilled end-to-end: sentinels scrubbed, content correct.
			expect(await rows(db2, 'select id, v from mv1 order by id'), 'upstream refilled')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
			expect(await rows(db2, 'select id, v from mv2 order by id'), 'dependent refilled')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
		});

		it('a close that observed no schema writes an empty stale set (next session adopts)', async () => {
			// Session 1: seed + clean close.
			await seedSession();
			await plantSentinel('main.mv', [99, 990]);

			// Session 2a: a module never registered on any Database, so it observed no
			// schema and has no names to write.
			const unregistered = new StoreModule(provider);
			await unregistered.closeAll();
			expect(await markerValue(), 'unobserved close writes an empty stale set').to.equal('[]');

			// Session 2b: a registered module that never rehydrates and never touches a
			// store table. It IS subscribed, so it enumerates its own (empty) db and
			// reaches the same empty set — re-arming the fast path rather than skipping
			// the marker or writing garbage.
			const { mod: mod2 } = open();
			await mod2.closeAll();
			expect(await markerValue(), 'registered-but-idle close writes an empty stale set').to.equal('[]');

			// Session 3: adopts (empty stale set ⇒ full trust) — the sentinel survives.
			const { db: db3, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db3, 'select id from mv where id = 99'), 'adopted under empty stale set')
				.to.deep.equal([{ id: 99 }]);
		});

		it('a close that discards an uncommitted refresh still names the MV', async () => {
			const { db, mod } = await openLagging('stale');
			await db.exec('begin');
			await db.exec('refresh materialized view mv');
			await mod.closeAll();
			expect(await markerValue()).to.equal('["main.mv"]');
			await expectReopenServesBothRows();
		});

		it('closing the database before the module still names the MV', async () => {
			const { db, mod } = await openLagging('stale');
			await db.close();
			await mod.closeAll();
			expect(await markerValue()).to.equal('["main.mv"]');
			await expectReopenServesBothRows();
		});

		it('a garbage (legacy bare-flag) marker payload degrades to refill', async () => {
			await seedSession();
			// Overwrite the JSON marker with the legacy bare '1' (pre-payload format):
			// parses to a number, not a string array ⇒ conservative parse ⇒ refill all.
			const catalog = await provider.getCatalogStore();
			await catalog.put(buildMetaCatalogKey(CLEAN_SHUTDOWN_META_NAME), new TextEncoder().encode('1'));
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id from mv where id = 99'), 'garbage payload ⇒ refill (sentinel scrubbed)')
				.to.deep.equal([]);
		});
	});

	describe('rows an engine of another semantics edition computed', () => {
		const SENTINEL = 'select id from mv where id = 99';
		/** A clean close with nothing stale, under the edition before the current one. */
		const OLDER_ENTRY = staleMvEntry([], BUILTIN_SEMANTICS_EDITION - 1);

		/** A session of an older engine, which computed row 99 and left `content` when it closed. */
		async function seedOlderSession(content: string): Promise<void> {
			await seedSession();
			await plantSentinel('main.mv', [99, 990]);
			await rewriteStaleMvEntries(content);
		}

		for (const atomic of [true, false]) {
			const setting = `${atomic ? 'atomic' : 'non-atomic'} provider`;

			for (const [format, content] of [
				['the edition before', OLDER_ENTRY],
				['a bare array, as earlier versions write', '[]'],
			]) {
				it(`are recomputed at the first open only, with one warning (${setting}, ${format})`, async () => {
					provider = createPersistentProvider({ atomic });
					await seedOlderSession(content);

					const warnings: string[] = [];
					const realWarn = console.warn;
					console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
					let first: Awaited<ReturnType<typeof reopen>>;
					try { first = await reopen(); } finally { console.warn = realWarn; }
					expect(first.result.errors).to.have.lengthOf(0);
					expect(await rows(first.db, SENTINEL)).to.deep.equal([]);
					expect(warnings).to.have.lengthOf(1);
					expect(warnings[0]).to.match(/semantics edition/);

					// On an atomic provider the list is right as soon as the open is done, without a close.
					await (atomic ? first.mod.whenCatalogPersisted() : first.mod.closeAll());
					await plantSentinel('main.mv', [99, 990]);
					const second = await reopen();
					expect(second.result.errors).to.have.lengthOf(0);
					expect(await rows(second.db, SENTINEL)).to.deep.equal([{ id: 99 }]);
				});
			}

			it(`are recomputed by the second open when the source is missing at the first (${setting})`, async () => {
				provider = createPersistentProvider({ atomic });
				await seedOlderSession(OLDER_ENTRY);
				const catalog = await provider.getCatalogStore();
				const sourceKey = buildCatalogKey('main', 'src');
				const source = (await catalog.get(sourceKey))!;
				await catalog.delete(sourceKey);
				const first = await reopen();
				expect(first.result.errors).to.have.lengthOf(1);
				await first.mod.closeAll();

				await catalog.put(sourceKey, source);
				const { db, result } = await reopen();
				expect(result.errors).to.have.lengthOf(0);
				expect(await rows(db, 'select id from mv order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
			});
		}

		it('are never adopted after a crash at any write of the first open', async () => {
			provider = createPersistentProvider({ atomic: true });
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view a1 using store as select id, v from src');
			await db.exec('create materialized view b2 using store as select id, v from a1');
			await mod.closeAll();
			for (const name of ['main.a1', 'main.b2']) await plantSentinel(name, [99, 990]);
			await rewriteStaleMvEntries(OLDER_ENTRY);

			const crashes = await crashesDuring(async () => {
				const { mod: upgraded, result } = await reopen();
				expect(result.errors).to.have.lengthOf(0);
				await upgraded.whenCatalogPersisted();
			});
			for (const [i, left] of crashes.entries()) {
				provider = createPersistentProvider({ atomic: true, stores: left });
				const { db: next, result } = await reopen();
				expect(result.errors, `crash ${i}`).to.have.lengthOf(0);
				for (const name of ['a1', 'b2']) {
					expect(await rows(next, `select id from ${name}`), `${name} after crash ${i}`).to.deep.equal([{ id: 1 }]);
				}
			}
		});
	});

	describe('a session that has not rehydrated', () => {
		for (const atomic of [true, false]) {
			for (const cause of ['stale', 'behind'] as const) {
				const setting = `${atomic ? 'atomic' : 'non-atomic'} provider, ${cause} MV`;

				/** A crash that leaves `mv` lacking a source row. */
				const crashLagging = async (): Promise<void> => {
					provider = createPersistentProvider({ atomic });
					const { mod } = await openLagging(cause);
					await mod.whenCatalogPersisted();
				};

				it(`runs DDL first and then rehydrates: the MV still refills (${setting})`, async () => {
					await crashLagging();
					const { db, mod } = open();
					await db.exec('create table memt (a integer primary key)');
					expect((await mod.rehydrateCatalog(db)).errors).to.have.lengthOf(0);
					expect(await rows(db, 'select id from mv order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
				});

				it(`closes without rehydrating: the next session still refills the MV (${setting})`, async () => {
					await crashLagging();
					await open().mod.closeAll();
					expect(await markerValue()).to.equal('["main.mv"]');
					await expectReopenServesBothRows();
				});
			}
		}

		it('crashes: the marker of the clean close before it no longer vouches for its views', async () => {
			await seedSession();
			const { db, mod } = open();
			await db.exec('create table src2 (id integer primary key) using store');
			await db.exec('create materialized view mv2 using store as select id from src2');
			db.markMaterializedViewBehind('main', 'mv2');
			await db.exec('insert into src2 values (1)');
			await mod.whenCatalogPersisted();

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id from mv2')).to.deep.equal([{ id: 1 }]);
		});

		it('reads an unreadable durable list as naming every stored MV, whatever the marker says', async () => {
			provider = createPersistentProvider({ atomic: true });
			await seedSession();
			const catalog = await provider.getCatalogStore();
			await catalog.put(buildMetaCatalogKey(STALE_MVS_META_NAME), new TextEncoder().encode('1'));
			await open().mod.closeAll();
			expect(await durableStaleValue()).to.equal('["main.mv"]');
		});
	});

	describe('an attach whose transaction has not committed', () => {
		const ATTACH = 'alter table mv set maintained as select id, v from src';
		/** Each attaches a body yielding rows 1 and 2 to an `mv` that stores row 1 or nothing. */
		const ATTACHES = [
			{
				to: 'a plain table',
				before: 'create table mv (id integer primary key, v integer) using store; insert into mv values (1, 10)',
				attach: ATTACH,
			},
			{
				to: 'the table it creates',
				before: undefined,
				attach: 'create table mv (id integer primary key, v integer) using store maintained as select id, v from src',
			},
			{
				to: 'a view with another body',
				before: 'create materialized view mv using store as select id, v from src where id < 2',
				attach: ATTACH,
			},
		];

		/** A session that has run `attach` in a transaction it leaves open. */
		async function openAttaching({ before, attach }: typeof ATTACHES[number]): Promise<{ db: Database; mod: StoreModule }> {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			if (before) await db.exec(before);
			await db.exec('begin');
			await db.exec(attach);
			return { db, mod };
		}

		for (const attaching of ATTACHES) {
			it(`refills after a crash (attached to ${attaching.to})`, async () => {
				provider = createPersistentProvider({ atomic: true });
				const { mod } = await openAttaching(attaching);
				await mod.whenCatalogPersisted();
				expect(await durableStaleValue()).to.equal('["main.mv"]');
				await expectReopenServesBothRows();
			});

			it(`refills after a clean close without an atomic provider (attached to ${attaching.to})`, async () => {
				const { mod } = await openAttaching(attaching);
				await mod.closeAll();
				await expectReopenServesBothRows();
			});

			it(`leaves the durable list at the commit (attached to ${attaching.to})`, async () => {
				provider = createPersistentProvider({ atomic: true });
				const { db, mod } = await openAttaching(attaching);
				await db.exec('commit');
				await mod.whenCatalogPersisted();
				expect(await durableStaleValue()).to.equal('[]');
			});
		}

		it('refills after a rollback, whatever commits next', async () => {
			provider = createPersistentProvider({ atomic: true });
			const { db, mod } = await openAttaching(ATTACHES[0]);
			await db.exec('rollback');
			await db.exec('create table other (id integer primary key) using store');
			await db.exec('insert into other values (1)');
			await mod.whenCatalogPersisted();
			await expectReopenServesBothRows();
		});

		it('is on the durable list before its rows are stored, however slow the catalog writes are', async () => {
			let listWhenRowsLanded: string | undefined;
			provider = createPersistentProvider({
				atomic: true,
				onBatchWritten: async () => { listWhenRowsLanded = await durableStaleValue(); },
			});
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src where id < 2');
			await mod.whenCatalogPersisted();
			const catalog = await provider.getCatalogStore();
			const put = catalog.put.bind(catalog);
			catalog.put = async (key, value, options) => {
				await new Promise(resolve => setTimeout(resolve, 10));
				await put(key, value, options);
			};
			await db.exec(ATTACH);
			await mod.whenCatalogPersisted();
			expect(listWhenRowsLanded).to.equal('["main.mv"]');
			expect(await durableStaleValue()).to.equal('[]');
		});

		it('is on the durable list before the catalog entry of its view is stored', async () => {
			let listWhenEntryStored: string | undefined;
			let entryStored = false;
			provider = createPersistentProvider({
				atomic: true,
				onStoreChanged: async () => {
					const catalog = await provider.getCatalogStore();
					if (entryStored || !await catalog.get(buildMaterializedViewCatalogKey('main', 'mv'))) return;
					entryStored = true;
					listWhenEntryStored = await durableStaleValue();
				},
			});
			const { mod } = await openAttaching(ATTACHES[0]);
			await mod.whenCatalogPersisted();
			expect(listWhenEntryStored).to.equal('["main.mv"]');
		});
	});

	it('a crash after any write of a rehydrate leaves every MV correct at the next open', async () => {
		/** A session in which `label` returns text; it returned an integer in the first one. */
		const openWithLabel = (returnType = TEXT_TYPE): { db: Database; mod: StoreModule } => {
			const session = open();
			session.db.registerFunction(createScalarFunction(
				{ name: 'label', numArgs: 1, deterministic: true, returnType: scalarReturn(returnType) },
				v => (returnType === TEXT_TYPE ? `#${String(v)}` : v),
			));
			return session;
		};
		provider = createPersistentProvider({ atomic: true });
		const { db, mod } = openWithLabel(INTEGER_TYPE);
		await db.exec('create table src (id integer primary key) using store');
		await db.exec('insert into src values (1)');
		await db.exec('create materialized view a1 using store as select id from src');
		await db.exec('create materialized view a2 using store as select id from src');
		db.markMaterializedViewBehind('main', 'a1');
		db.markMaterializedViewBehind('main', 'a2');
		await db.exec('insert into src values (2)');
		// Neither is on the list, but the next session refills both: `labelled` because its column
		// has another type there, `dependent` because it reads `labelled`.
		await db.exec('create materialized view labelled using store as select id, label(id) as l from src');
		await db.exec('create materialized view dependent using store as select id from labelled');
		await mod.whenCatalogPersisted();
		expect(await durableStaleValue()).to.equal('["main.a1","main.a2"]');

		const crashes = await crashesDuring(async () => {
			const rehydrating = openWithLabel();
			expect((await rehydrating.mod.rehydrateCatalog(rehydrating.db)).errors).to.have.lengthOf(0);
			await rehydrating.mod.whenCatalogPersisted();
		});
		expect(await durableStaleValue()).to.equal('[]');

		for (const [i, left] of crashes.entries()) {
			provider = createPersistentProvider({ atomic: true, stores: left });
			const next = openWithLabel();
			expect((await next.mod.rehydrateCatalog(next.db)).errors, `crash ${i}`).to.have.lengthOf(0);
			for (const name of ['a1', 'a2', 'labelled', 'dependent']) {
				expect(await rows(next.db, `select id from ${name} order by id`), `${name} after crash ${i}`)
					.to.deep.equal([{ id: 1 }, { id: 2 }]);
			}
		}
	});

	it('a crash after any write of a rehydrate leaves a chain of MVs correct, though only its first was named', async () => {
		provider = createPersistentProvider({ atomic: true });
		const first = open();
		await first.db.exec('create table src (id integer primary key) using store');
		await first.db.exec('create table src2 (id integer primary key) using store');
		await first.db.exec('create materialized view a1 using store as select id from src');
		await first.db.exec('create materialized view b3 using store as select id from src2');
		await first.db.exec('create materialized view c2 using store as select id from a1');
		await first.db.exec('create materialized view d4 using store as select id from c2');
		await first.mod.closeAll();
		const writing = open();
		for (const name of ['src', 'src2']) {
			await writing.db.exec(`create table if not exists ${name} (id integer primary key) using store`);
			await writing.db.exec(`insert into ${name} values (1)`);
		}
		await writing.mod.whenCatalogPersisted();
		expect(await durableStaleValue()).to.equal('["main.a1","main.b3"]');

		const crashes = await crashesDuring(async () => {
			const { mod, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			await mod.whenCatalogPersisted();
		});
		expect(await durableStaleValue()).to.equal('[]');

		for (const [i, left] of crashes.entries()) {
			provider = createPersistentProvider({ atomic: true, stores: left });
			const { db, result } = await reopen();
			expect(result.errors, `crash ${i}`).to.have.lengthOf(0);
			for (const name of ['a1', 'b3', 'c2', 'd4']) {
				expect(await rows(db, `select id from ${name}`), `${name} after crash ${i}`).to.deep.equal([{ id: 1 }]);
			}
		}
	});

	describe('something a stored view reads changes while the view is not loaded', () => {
		interface Session { db: Database; mod: StoreModule }
		interface UnloadedChange {
			what: string;
			/** Views the first session creates before the materialized view. */
			views?: string;
			/** Body of the materialized view; `select id, v from main.src` if not given. */
			body?: string;
			/**
			 * The view is `s.mv`, and a session that has loaded it detaches schema `s`. Otherwise it is
			 * `main.mv`, and the session opens `src` with `create table if not exists`, never rehydrating.
			 */
			detached?: true;
			/** How the session opens the stored table, if not with {@link DECLARE}. */
			declare?: string;
			isolated?: true;
			change?: (session: Session) => Promise<void>;
		}

		const DECLARE = 'create table if not exists src (id integer primary key, v text) using store;'
			+ ' create index if not exists src_v on src (v)';
		const INSERT = "insert into src values (3, 'c')";
		const UPSTREAM = 'create materialized view up using store as select id, v from src';
		const insert = ({ db }: Session): Promise<void> => db.exec(INSERT);

		/** Insert in a transaction, rehydrate inside it, and end it with `end`. */
		const rehydrateInTransaction = (end: string) => async ({ db, mod }: Session): Promise<void> => {
			await db.exec(`begin; ${INSERT}`);
			expect((await mod.rehydrateCatalog(db)).errors).to.have.lengthOf(0);
			await db.exec(end);
		};

		const OPENED: UnloadedChange = { what: 'an insert into a table declared again', change: insert };
		const DETACHED: UnloadedChange = { what: 'an insert after its schema was detached', detached: true, change: insert };
		const CHANGES: UnloadedChange[] = [
			OPENED,
			{
				what: 'an insert it reads through two plain views',
				views: 'create view p1 as select id, v from src; create view p2 as select id, v from p1',
				body: 'select id, v from p2',
				change: insert,
			},
			{
				what: 'an insert it reads inside a with clause',
				body: 'with x as (select id, v from src) select id, v from x',
				change: insert,
			},
			{
				what: 'rows applied past the transaction coordinator',
				change: async ({ db, mod }) => {
					await mod.getTableForExternalWrite(db, 'main', 'src')!
						.applyExternalRowChanges([{ op: 'upsert', row: [3, 'c'] }]);
				},
			},
			{
				what: 'its source dropped and created empty',
				change: ({ db }) => db.exec(`drop table src; ${DECLARE}`),
			},
			{
				what: 'another table renamed to the name of its source',
				change: ({ db }) => db.exec('create table other (id integer primary key, v text) using store;'
					+ " insert into other values (9, 'z'); alter table src rename to gone; alter table other rename to src"),
			},
			{
				what: 'a collation set on a column it only filters on',
				body: "select id from src where v = 'A'",
				change: ({ db }) => db.exec('alter table src alter column v set collate nocase'),
			},
			{
				what: 'its source declared with another collation',
				body: "select id from src where v = 'A'",
				declare: 'create table if not exists src (id integer primary key, v text collate nocase) using store',
			},
			{
				what: 'the materialized view it reads created with another body',
				views: UPSTREAM,
				body: 'select id, v from up',
				change: ({ db }) => db.exec(`${UPSTREAM} where id > 1`),
			},
			{
				what: 'the plain view it reads created with another body',
				views: 'create view p1 as select id, v from src',
				body: 'select id, v from p1',
				change: ({ db }) => db.exec('create view p1 as select id, v from src where id > 1'),
			},
			{
				what: 'a delete from its own stored table',
				declare: 'create table if not exists mv (id integer primary key, v text) using store',
				change: ({ db }) => db.exec('delete from mv'),
			},
			{ what: 'an insert committed after a rehydrate', change: rehydrateInTransaction('commit') },
			{ what: 'an insert committed after a rehydrate (isolated)', isolated: true, change: rehydrateInTransaction('commit') },
			{
				what: 'an insert rolled back after a rehydrate, whatever commits next (isolated)',
				isolated: true,
				change: rehydrateInTransaction('rollback; insert into unread values (1)'),
			},
			DETACHED,
			{
				what: 'an insert after a detach, then attached again',
				detached: true,
				change: async ({ db, mod }) => {
					await db.exec(INSERT);
					db.schemaManager.addSchema('s');
					expect((await mod.rehydrateCatalog(db)).errors).to.have.lengthOf(0);
				},
			},
			{
				what: 'an insert that reaches it through a loaded view',
				detached: true,
				views: UPSTREAM,
				body: 'select id, v from main.up',
				change: insert,
			},
			{
				what: 'the plain view it reads dropped and created with another body after a detach',
				detached: true,
				views: 'create view p1 as select id, v from src',
				body: 'select id, v from main.p1',
				change: ({ db }) => db.exec('drop view p1; create view p1 as select id, v from src where id > 1'),
			},
		];

		const viewName = ({ detached }: UnloadedChange): string => (detached ? 's.mv' : 'main.mv');

		async function seed(setup: UnloadedChange): Promise<void> {
			const { db, mod } = open(setup);
			if (setup.detached) db.schemaManager.addSchema('s');
			await db.exec(`${DECLARE}; insert into src values (1, 'a'), (2, 'b')`);
			await db.exec('create table unread (id integer primary key) using store');
			if (setup.views) await db.exec(setup.views);
			await db.exec(`create materialized view ${viewName(setup)} using store as ${setup.body ?? 'select id, v from main.src'}`);
			await mod.closeAll();
		}

		/** Run the change in a session over the seeded store that does not have the view loaded. */
		async function changeUnloaded(setup: UnloadedChange): Promise<Session> {
			const session = open(setup);
			if (setup.detached) {
				expect((await session.mod.rehydrateCatalog(session.db)).errors).to.have.lengthOf(0);
				session.db.schemaManager.removeSchema('s');
			} else {
				await session.db.exec(setup.declare ?? DECLARE);
			}
			await setup.change?.(session);
			await session.mod.whenCatalogPersisted();
			return session;
		}

		async function reopenUnloaded(setup: UnloadedChange): Promise<{ db: Database; errors: RehydrationResult['errors'] }> {
			const { db, mod } = open(setup);
			if (setup.detached) db.schemaManager.addSchema('s');
			return { db, errors: (await mod.rehydrateCatalog(db)).errors };
		}

		/** Check that the view serves what a refresh of it yields. */
		async function expectCurrent(db: Database, setup: UnloadedChange, when: string): Promise<void> {
			const read = `select * from ${viewName(setup)} order by 1`;
			const served = await rows(db, read);
			await db.exec(`refresh materialized view ${viewName(setup)}`);
			expect(served, when).to.deep.equal(await rows(db, read));
		}

		for (const setup of CHANGES) {
			it(`recomputes the view after a crash at any write: ${setup.what}`, async () => {
				provider = createPersistentProvider({ atomic: true });
				await seed(setup);
				const crashes = await crashesDuring(async () => { await changeUnloaded(setup); });
				for (const [i, left] of crashes.entries()) {
					provider = createPersistentProvider({ atomic: true, stores: left });
					const { db, errors } = await reopenUnloaded(setup);
					// Halfway through a drop or rename the view has no source, so it is not loaded.
					const finished = i === crashes.length - 1;
					if (finished) expect(errors).to.have.lengthOf(0);
					if (errors.length === 0) await expectCurrent(db, setup, `crash ${i} of ${crashes.length}`);
				}
			});
		}

		for (const setup of [OPENED, DETACHED]) {
			it(`recomputes the view after a clean close without an atomic provider: ${setup.what}`, async () => {
				await seed(setup);
				await (await changeUnloaded(setup)).mod.closeAll();
				const { db, errors } = await reopenUnloaded(setup);
				expect(errors).to.have.lengthOf(0);
				await expectCurrent(db, setup, 'after the close');
			});
		}

		it('names a detached view when the lens view it reads is deployed again', async () => {
			provider = createPersistentProvider({ atomic: true });
			const { db, mod } = open();
			await db.exec(DECLARE);
			const deploy = (body: string): Promise<void> => db.exec(
				`declare lens for app over main { view item as ${body} }; apply schema app`);
			await db.exec('declare logical schema app { table item { id integer primary key, v text } }');
			await deploy('select id, v from main.src');
			db.schemaManager.addSchema('s');
			await db.exec('create materialized view s.mv using store as select id, v from app.item');
			db.schemaManager.removeSchema('s');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue()).to.equal('[]');

			await deploy('select id, v from main.src where id > 1');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue()).to.equal('["s.mv"]');
		});

		const HARMLESS: UnloadedChange[] = [
			{ what: 'its source is only declared' },
			{ what: 'an insert into its source is rolled back', change: ({ db }) => db.exec(`begin; ${INSERT}; rollback`) },
			{
				what: 'a table it does not read is written',
				declare: 'create table if not exists unread (id integer primary key) using store',
				change: ({ db }) => db.exec('insert into unread values (1)'),
			},
		];
		for (const setup of HARMLESS) {
			it(`still adopts the view after a crash when ${setup.what}`, async () => {
				provider = createPersistentProvider({ atomic: true });
				await seed(setup);
				await changeUnloaded(setup);
				const stored = provider.stores.get('main.mv')!;
				await stored.put(buildDataKey([99]), serializeRow([99, 'sentinel']));
				const { db, errors } = await reopenUnloaded(setup);
				expect(errors).to.have.lengthOf(0);
				expect(await rows(db, 'select v from mv where id = 99')).to.deep.equal([{ v: 'sentinel' }]);
			});
		}
	});

	describe('engine importCatalog arm (no rehydrateCatalog)', () => {
		/** Replays the persisted catalog through importCatalog by hand: phase-1 the
		 *  table bundles, then the MV entry with the given options. */
		async function manualImport(options?: { trustBackings?: boolean; adoptedBackings?: Set<string> }): Promise<Database> {
			const { db, mod } = open();
			const ddls = await mod.loadAllDDL();
			// The meta marker is filtered out of loadAllDDL — only DDL remains.
			expect(ddls.every(d => /^create/i.test(d)), 'loadAllDDL returns only DDL').to.equal(true);
			// A maintained table persists as the canonical `create table … maintained as`
			// form (the unified model), so the MV arm matches that clause as well as the
			// `create materialized view` sugar; the real rehydrateCatalog classifies by
			// catalog key prefix (loadAllDDL discards the keys this hand-replay lacks).
			const isMv = (d: string): boolean => /^create materialized view/i.test(d) || /\bmaintained\s+as\b/i.test(d);
			const isView = (d: string): boolean => /^create view/i.test(d);
			await db.schemaManager.importCatalog(ddls.filter(d => !isMv(d) && !isView(d)));
			await db.schemaManager.importCatalog(ddls.filter(isView));
			await db.schemaManager.importCatalog(ddls.filter(isMv), options);
			return db;
		}

		it('without options, a pre-existing backing refills even when every other gate passes', async () => {
			await seedSession();
			expect(await markerPresent(), 'marker present but irrelevant to the engine').to.equal(true);
			await plantSentinel('main.mv', [99, 990]);

			const db = await manualImport(/* no options */);
			expect(await rows(db, 'select id, v from mv order by id'), 'default is the always-correct refill')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
		});

		it('with trustBackings, the engine adopts (gate check without the store wrapper)', async () => {
			await seedSession();
			await plantSentinel('main.mv', [99, 990]);

			const db = await manualImport({ trustBackings: true, adoptedBackings: new Set() });
			expect(await rows(db, 'select id from mv where id = 99')).to.deep.equal([{ id: 99 }]);
		});

		it('trustBackings does not bypass the other-module CONSTRAINT arm', async () => {
			const { db } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			// A MEMORY table squatting on the MV's own name: not ours to adopt OR
			// drop, trust notwithstanding.
			await db.exec('create table mv (id integer primary key, v integer)');
			let message = '';
			try {
				await db.schemaManager.importCatalog(
					['create materialized view main.mv using store as select id, v from src'],
					{ trustBackings: true, adoptedBackings: new Set() },
				);
			} catch (e) {
				message = (e as Error).message;
			}
			expect(message).to.match(/already exists in module 'memory', not the MV's backing module 'store'/i);
			expect(db.schemaManager.getTable('main', 'mv')!.vtabModuleName, 'squatter untouched').to.equal('memory');
		});
	});

	// A provider WITHOUT `beginAtomicBatch` (the default here) keeps gate 5 exactly as
	// before: it NEVER writes the durable stale-set (the write is gated on the capability —
	// the set's sole reader/truster is an atomic provider, so a non-atomic session writing
	// it would be useless and a soundness hazard for a later atomic reopen). The
	// clean-shutdown marker alone governs trust — the parity guarantee for any minimal
	// provider.
	it('without beginAtomicBatch the durable stale-set is never written — the marker governs (parity)', async () => {
		const { db, mod } = open();
		await db.exec('create table src (id integer primary key, v integer) using store');
		await db.exec('insert into src values (1, 10)');
		await db.exec('create materialized view mv using store as select id, v from src');
		// Drain the persist queue WITHOUT a clean close: a non-atomic provider enqueues no
		// durable-set write at all, so the entry stays absent.
		await mod.whenCatalogPersisted();
		expect(await durableStaleValue(), 'non-atomic provider never writes the durable set').to.be.undefined;
		expect(await markerPresent(), 'no marker (crash)').to.equal(false);
		await plantSentinel('main.mv', [99, 990]);

		const { db: db2, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		// No capability ⇒ marker path ⇒ no marker ⇒ refill. The sentinel is scrubbed.
		expect(await rows(db2, 'select id from mv where id = 99'), 'no capability ⇒ marker path ⇒ refilled')
			.to.deep.equal([]);
	});

	// The genuine DOWNGRADE direction the comment above only gestured at: a store WRITTEN by
	// an atomic session (durable set present on disk) then REOPENED by a non-atomic provider
	// over the same byte-map. The non-atomic reopen must IGNORE the on-disk set and fall back
	// to the marker — proving the read is gated, not just the write.
	it('an atomic-written durable set is ignored when reopened non-atomic — the marker governs (true downgrade)', async () => {
		const shared = new Map<string, InMemoryKVStore>();
		// Session 1: atomic provider, clean close ⇒ writes BOTH the marker and the durable set.
		const atomicProvider = createPersistentProvider({ atomic: true, stores: shared });
		const mod1 = new StoreModule(atomicProvider);
		const db1 = new Database();
		db1.registerModule('store', mod1);
		await db1.exec('create table src (id integer primary key, v integer) using store');
		await db1.exec('insert into src values (1, 10)');
		await db1.exec('create materialized view mv using store as select id, v from src');
		await mod1.closeAll();
		// The atomic session left the durable set on disk.
		const catalog1 = await atomicProvider.getCatalogStore();
		expect((await catalog1.get(buildMetaCatalogKey(STALE_MVS_META_NAME))) !== undefined,
			'atomic clean close wrote the durable set').to.equal(true);

		// Session 2: NON-atomic provider over the SAME byte-map. The marker (from the clean
		// close) governs; the on-disk durable set is not consulted. Adopts via the marker.
		const plainProvider = createPersistentProvider({ stores: shared });
		const mod2 = new StoreModule(plainProvider);
		const db2 = new Database();
		db2.registerModule('store', mod2);
		const result = await mod2.rehydrateCatalog(db2);
		expect(result.errors).to.have.lengthOf(0);
		// Marker present from the clean close ⇒ non-stale MV adopts (live-at-close).
		expect(await rows(db2, 'select id, v from mv order by id')).to.deep.equal([{ id: 1, v: 10 }]);
		await mod2.closeAll();
	});

	it('a non-atomic session that crashes leaves no durable set for a later atomic one to trust', async () => {
		const stores = new Map<string, InMemoryKVStore>();
		provider = createPersistentProvider({ atomic: true, stores });
		await seedSession();
		provider = createPersistentProvider({ stores });
		expect((await reopen()).result.errors).to.have.lengthOf(0);
		// What a commit torn by the crash leaves: a row in the backing that the source lacks.
		await plantSentinel('main.mv', [99, 990]);

		provider = createPersistentProvider({ atomic: true, stores });
		const { db, result } = await reopen();
		expect(result.errors).to.have.lengthOf(0);
		expect(await rows(db, 'select id from mv order by id')).to.deep.equal([{ id: 1 }, { id: 2 }]);
	});

	describe('the declared rules and indexes of a maintained table', () => {
		/**
		 * `mt` maintained from `src`, with one rule of each kind and an index. The rows from id 100
		 * on only make the index cheaper than a scan.
		 */
		async function createRuledTable(db: Database): Promise<void> {
			await db.exec('create table parent (id integer primary key) using store');
			await db.exec('insert into parent values (1), (2)');
			await db.exec('create table src (id integer primary key, v integer, p integer) using store');
			await db.exec('insert into src values (1, 1, 1), (2, 2, 1)');
			await db.exec(`insert into src values ${Array.from({ length: 20 }, (_, i) => `(${100 + i}, ${100 + i}, 1)`).join()}`);
			await db.exec(`create table mt (id integer primary key, v integer, p integer,
				constraint ck check (v > 0), constraint uq unique (v), constraint fk foreign key (p) references parent (id))
				using store maintained as select id, v, p from src`);
			await db.exec('create index mt_p on mt (p)');
		}

		/** The ids of `mt`'s rows with `condition`, which the plan must read through an index. */
		async function idsThroughIndex(db: Database, condition: string): Promise<unknown[]> {
			const sql = `select id from mt where ${condition} order by id`;
			const plan = await rows(db, `select op from query_plan('${sql}')`);
			expect(plan.map(step => step.op), `plan of: ${sql}`).to.include('INDEXSEEK');
			return (await rows(db, sql)).map(row => row.id);
		}

		async function expectRefused(db: Database, srcRow: string, rule: RegExp): Promise<void> {
			let refusal: unknown;
			try { await db.exec(`insert into src values ${srcRow}`); } catch (e) { refusal = e; }
			expect(String(refusal), `insert of ${srcRow}`).to.match(rule);
		}

		for (const isolated of [false, true]) {
			for (const path of ['adopt', 'refill'] as const) {
				it(`hold at each reopen that ends in ${path === 'adopt' ? 'an adopt' : 'a refill'}${isolated ? ', behind the isolation wrapper' : ''}`, async () => {
					const first = open({ isolated });
					await createRuledTable(first.db);
					if (path === 'refill') first.db.markMaterializedViewBehind('main', 'mt');
					await first.db.exec('insert into src values (3, 3, 2)');
					await first.mod.closeAll();
					// Tells an adopt, which keeps the row, from a refill.
					await plantSentinel('main.mt', [99, 990, 1]);
					const ids = path === 'adopt' ? [1, 2, 3, 99] : [1, 2, 3];

					for (const added of [4, 5]) {
						const { db, mod, result } = await reopen({ isolated });
						expect(result.errors).to.have.lengthOf(0);
						expect((await rows(db, 'select id from mt where id < 100 order by id')).map(row => row.id)).to.deep.equal(ids);

						await expectRefused(db, '(50, -5, 1)', /CHECK constraint failed: ck/);
						await expectRefused(db, '(50, 1, 1)', /UNIQUE constraint failed: uq/);
						await expectRefused(db, '(50, 50, 7)', /FOREIGN KEY constraint failed: fk/);

						await db.exec(`insert into src values (${added}, ${added}, 2)`);
						ids.push(added);
						ids.sort((a, b) => a - b);
						expect(await idsThroughIndex(db, 'p = 2')).to.deep.equal(ids.filter(id => id > 2 && id < 99));
						await mod.closeAll();
					}
				});
			}
		}

		it('are repaired once in a database an earlier version opened', async () => {
			provider = createPersistentProvider({ atomic: true });
			const first = open();
			await createRuledTable(first.db);
			await first.mod.closeAll();
			// What a session that had lost the rules could write: a duplicate, in no index store.
			await plantSentinel('main.src', [3, 2, 2]);
			await plantSentinel('main.mt', [3, 2, 2]);
			await (await provider.getCatalogStore()).delete(buildMetaCatalogKey(MV_RULES_LOADED_META_NAME));

			// The repair is done after the first open, and the duplicate is still reported at the second.
			for (const attempt of ['repairing open', 'next open']) {
				const { db, mod, result } = await reopen();
				expect(result.errors.map(({ error }) => error.message), attempt).to.have.lengthOf(1);
				expect(result.errors[0].error.message).to.match(/UNIQUE constraint failed: uq \(v\).*'main\.mt'.*key: 2/);
				expect(await rows(db, 'select id, v from mt where id < 100 order by id'), attempt)
					.to.deep.equal([{ id: 1, v: 1 }, { id: 2, v: 2 }, { id: 3, v: 2 }]);
				expect(db.schemaManager.getMaintainedTable('main', 'mt'), attempt).to.equal(undefined);
				if (attempt === 'next open') await db.exec('update src set v = 3 where id = 3');
				await mod.closeAll();
			}

			const { db, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db, 'select v from mt where id = 3')).to.deep.equal([{ v: 3 }]);
			expect(await idsThroughIndex(db, 'p = 2')).to.deep.equal([3]);
			await db.exec('delete from src where id = 3');
			expect(await idsThroughIndex(db, 'p = 2')).to.deep.equal([]);
		});

		it('are put back where an earlier version removed them from the table entry, except those that no longer fit', async () => {
			const first = open();
			await createRuledTable(first.db);
			await first.mod.closeAll();
			// What version 6.4.0 left when it refilled the table at a reopen, and `ck` was then added again:
			// only the view entry still has the other rules, and it was not told of a dropped column of
			// `src`, a renamed parent or a dropped column of a parent. The nameless CHECK is how versions
			// before 5.6.0 saved one.
			const catalog = await provider.getCatalogStore();
			const columns = 'id integer not null primary key, v integer not null, p integer not null';
			const save = (key: Uint8Array, ddl: string): Promise<void> => catalog.put(key, new TextEncoder().encode(ddl));
			await save(buildCatalogKey('main', 'mt'), `create table main.mt (${columns}, constraint ck check (v > 0)) using store`);
			await save(buildMaterializedViewCatalogKey('main', 'mt'), `create table main.mt (${columns}, w integer not null,
				constraint ck check (v > 0), constraint cw check (w > 0), constraint uq unique (v),
				constraint fk foreign key (p) references parent (id), constraint renamed foreign key (v) references old_parent (id),
				constraint code foreign key (v) references parent (code), check (v < 1000))
				using store maintained as select * from src`);
			await catalog.delete(buildMetaCatalogKey(MV_RULES_LOADED_META_NAME));

			for (const attempt of ['repairing open', 'next open']) {
				const { db, mod, result } = await reopen();
				expect(result.errors.map(({ error }) => error.message.replace(/^.*'main.mt', /, '')), attempt).to.deep.equal(attempt === 'next open' ? [] : [
					"and it cannot be put back: the table no longer has column 'w'",
					"and it cannot be put back: there is no table 'main.old_parent'",
					"and it cannot be put back: table 'main.parent' has no column 'code'",
				]);
				if (attempt === 'repairing open') {
					expect(result.errors[0].ddl).to.match(/^alter table main\.mt add constraint cw check .*\(w > 0\)$/);
				}
				await expectRefused(db, '(50, -5, 1)', /CHECK constraint failed: ck/);
				await expectRefused(db, '(50, 1000, 1)', /CHECK constraint failed: _check_\d/);
				await expectRefused(db, '(50, 1, 1)', /UNIQUE constraint failed: uq/);
				await expectRefused(db, '(50, 50, 7)', /FOREIGN KEY constraint failed: fk/);
				await mod.closeAll();
			}
		});

		it('do not hide the rows that break them from a query, when the import fails over those rows', async () => {
			const first = open();
			await createRuledTable(first.db);
			await first.mod.closeAll();
			for (const name of ['main.src', 'main.mt']) await plantSentinel(name, [3, -5, 7]);
			await (await provider.getCatalogStore()).delete(buildMetaCatalogKey(MV_RULES_LOADED_META_NAME));

			const { db, result } = await reopen();
			expect(result.errors.map(({ error }) => error.message)).to.have.lengthOf(1);
			expect(result.errors[0].error.message).to.match(/CHECK constraint failed: ck/);
			expect(await rows(db, 'select id from mt where not (v > 0)')).to.deep.equal([{ id: 3 }]);
			expect(await rows(db, 'select id from mt where not exists (select 1 from parent where parent.id = mt.p)')).to.deep.equal([{ id: 3 }]);
		});
	});

	describe('atomic-commit domain (gate 5 dropped for same-module backings)', () => {
		// Override the shared provider with an atomic-capable one (exposes beginAtomicBatch).
		// Mocha runs this AFTER the parent beforeEach, so it replaces the non-atomic default;
		// the parent afterEach still tears the (replaced) provider down.
		beforeEach(() => { provider = createPersistentProvider({ atomic: true }); });

		/** A session that creates a store source + store-backed MV WITHOUT a clean close
		 *  (a crash): flushes the durable stale-set, leaves no marker. */
		async function crashAfterSeed(): Promise<void> {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src');
			await mod.whenCatalogPersisted();
		}

		it('a non-stale backing adopts across a crash with NO marker — gate 4 alone governs', async () => {
			await crashAfterSeed();
			expect(await markerPresent(), 'no marker without closeAll (a crash)').to.equal(false);
			expect(await durableStaleValue(), 'durable stale-set written incrementally: nothing stale').to.equal('[]');
			await plantSentinel('main.mv', [99, 990]);

			const { db, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(result.materializedViews).to.deep.equal(['main.mv']);
			// Adopted despite the missing marker: the sentinel survives and serves — proof
			// the body was NOT re-run (the crash-divergence window is closed by the atomic
			// commit domain, so gate 4 alone governs).
			expect(await rows(db, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 99, v: 990 }]);
			// Live maintenance is armed on the adopted backing.
			await db.exec('insert into src values (3, 30)');
			await db.exec('delete from src where id = 1');
			expect(await rows(db, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 2, v: 20 }, { id: 3, v: 30 }, { id: 99, v: 990 }]);
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false).to.equal(false);
		});

		it('a stale-at-close MV refills across a crash — driven by the durable stale-set, not the lost marker', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src');
			// A shape-shifting structural ALTER on the projected column v stales mv and
			// detaches its row-time maintenance.
			await db.exec('alter table src alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale, 'alter staled mv').to.equal(true);
			// NOT propagated to the backing (maintenance detached) — the divergence.
			await db.exec('insert into src (id, v) values (3, 30)');
			await mod.whenCatalogPersisted();
			expect(await markerPresent(), 'crash: no marker').to.equal(false);
			expect(await durableStaleValue(), 'durable stale-set names mv').to.equal('["main.mv"]');
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Refilled: sentinel + behind-backing scrubbed, post-stale row present. A stale
			// adopt would have served [1,2,99]. Proves the LOGICAL-staleness window stays
			// sound under the dropped gate.
			expect(await rows(db2, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }]);
			expect(db2.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false, 'refill cleared staleness')
				.to.equal(false);
		});

		it('residual content-stale hole: a value-semantics ALTER on a read-only-in-WHERE column refills after a crash', async () => {
			const { db, mod } = open();
			await db.exec("create table src (id integer primary key, v integer, g text not null default 'keep') using store");
			await db.exec("insert into src values (1, 10, 'keep'), (2, 20, 'keep')");
			// `g` is read ONLY in the WHERE predicate, never projected → the projected
			// backing shape is (id, v).
			await db.exec("create materialized view mv using store as select id, v from src where g <> 'skip'");
			// A collation change on `g` (a read column) is content-relevant but shape-stable:
			// gate 2 (backingShapeMatches over (id, v)) passes, yet the engine declines the
			// in-place recompile and marks mv stale. Pin the trigger (the specific hole).
			await db.exec('alter table src alter column g set collate nocase');
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale,
				'value-semantics ALTER on a read column staled mv (projected shape unchanged)').to.equal(true);
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue(), 'durable stale-set names mv').to.equal('["main.mv"]');
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Must REFILL (sentinel scrubbed): the durable stale-set closes the hole that
			// gates 2/3/4 alone would have adopted straight through.
			expect(await rows(db2, 'select id from mv where id = 99'), 'refilled — sentinel scrubbed').to.deep.equal([]);
			expect(await rows(db2, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
		});

		it('capability present but no durable stale-set yet falls back to the marker path (upgrade)', async () => {
			// A clean close writes BOTH the marker and the stale-set; delete the stale-set to
			// model a store written by pre-ticket code (capability gained on reopen, no entry).
			await seedSession();
			await deleteDurableStale();
			expect(await durableStaleValue(), 'no stale-set entry (old store)').to.be.undefined;
			expect(await markerPresent(), 'marker present from the clean close').to.equal(true);
			await plantSentinel('main.mv', [99, 990]);

			const { db, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Adopts via the marker fallback (clean shutdown, not stale-at-close).
			expect(await rows(db, 'select id from mv where id = 99'), 'adopted via the marker fallback')
				.to.deep.equal([{ id: 99 }]);
		});

		it('a stale-then-refreshed MV adopts across a crash (refresh cleared it from the durable set)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv using store as select id, v from src');
			await db.exec('alter table src alter column v drop not null'); // stale
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale).to.equal(true);
			await db.exec('refresh materialized view mv'); // re-materialize + re-arm, clears stale
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false).to.equal(false);
			await db.exec('insert into src (id, v) values (3, 30)'); // maintained into the backing again
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue(), 'refresh recomputed the durable set to empty').to.equal('[]');
			expect(await markerPresent(), 'crash: no marker').to.equal(false);
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			// Adopted: the now-healthy backing's sentinel survives (a refill would scrub it).
			expect(await rows(db2, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }, { id: 99, v: 990 }]);
		});

		for (const ending of ['clean close', 'crash'] as const) {
			it(`an MV marked behind its sources refills after a ${ending}`, async () => {
				const { db, mod } = open();
				await db.exec('create table src (id integer primary key, v integer) using store');
				await db.exec('insert into src values (1, 10), (2, 20)');
				await db.exec('create materialized view mv using store as select id, v from src');
				db.markMaterializedViewBehind('main', 'mv');
				await db.exec('insert into src values (3, 30)'); // not maintained into the backing
				await (ending === 'crash' ? mod.whenCatalogPersisted() : mod.closeAll());
				await plantSentinel('main.mv', [99, 990]);

				const { db: db2, result } = await reopen();
				expect(result.errors).to.have.lengthOf(0);
				expect(await rows(db2, 'select id, v from mv order by id'))
					.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 3, v: 30 }]);
				// Current again: the rows above came from the backing, not from the body.
				expect(db2.isMaintenanceLive('main', 'mv')).to.equal(true);
			});
		}

		for (const cause of ['stale', 'behind'] as const) {
			it(`a ${cause} MV stays on the durable list until its refresh commits`, async () => {
				const { db, mod } = await openLagging(cause);
				await db.exec('begin');
				await db.exec('refresh materialized view mv');
				await mod.whenCatalogPersisted();
				expect(await durableStaleValue(), 'refresh not committed').to.equal('["main.mv"]');
				// `db` stays open below, so a second session over its stores is what a crash here leaves.
				await expectReopenServesBothRows();
			});

			it(`a ${cause} MV leaves the durable list once its refresh commits`, async () => {
				const { db, mod } = await openLagging(cause);
				await db.exec('begin');
				await db.exec('refresh materialized view mv');
				await db.exec('commit');
				await mod.whenCatalogPersisted();
				expect(await durableStaleValue()).to.equal('[]');
			});
		}

		it('a list write that fails fails its statement, and is made again at the next schema event', async () => {
			await seedSession();
			const { db } = await reopen();
			const catalog = await provider.getCatalogStore();
			const put = catalog.put.bind(catalog);
			const listKey = buildMetaCatalogKey(STALE_MVS_META_NAME).join();
			catalog.put = async (key, value, options) => {
				if (key.join() === listKey) throw new Error('disk full');
				await put(key, value, options);
			};
			let raised: unknown;
			try {
				await LAGGING.stale(db);
			} catch (e) {
				raised = e;
			}
			// An app that exits here would serve the view's old rows from now on.
			expect(String(raised)).to.match(/in effect for this session but was not saved: disk full/);
			catalog.put = put;
			expect(await durableStaleValue()).to.equal('[]');

			await db.exec('create table memt (a integer primary key)');
			expect(await durableStaleValue()).to.equal('["main.mv"]');
		});

		it('an autocommit refresh shortens the durable list only after its rows are written', async () => {
			let listWhenRowsLanded: string | undefined;
			provider = createPersistentProvider({
				atomic: true,
				onBatchWritten: async () => { listWhenRowsLanded = await durableStaleValue(); },
			});
			const { db, mod } = await openLagging('stale');
			await db.exec('refresh materialized view mv');
			await mod.whenCatalogPersisted();
			expect(listWhenRowsLanded).to.equal('["main.mv"]');
			expect(await durableStaleValue()).to.equal('[]');
		});

		it('rolling back the refreshes of two MVs leaves both on the durable list', async () => {
			const { db, mod } = await openLagging('stale');
			await db.exec('create materialized view mv2 using store as select id from src where v <> 6');
			db.markMaterializedViewBehind('main', 'mv2');
			await db.exec('begin');
			await db.exec('refresh materialized view mv');
			await db.exec('refresh materialized view mv2');
			const written: string[] = [];
			const catalog = await provider.getCatalogStore();
			const put = catalog.put.bind(catalog);
			const listKey = buildMetaCatalogKey(STALE_MVS_META_NAME).join();
			catalog.put = async (key, value, options) => {
				if (key.join() === listKey) written.push(new TextDecoder().decode(value));
				await put(key, value, options);
			};
			await db.exec('rollback');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue()).to.equal('["main.mv","main.mv2"]');
			expect(written, 'no shorter list was written on the way').to.deep.equal([]);
		});

		it('an MV one session could not import refills in the next, even if that session crashed', async () => {
			const registerTwice = (db: Database): void =>
				db.createScalarFunction('twice', { numArgs: 1, deterministic: true }, v => Number(v) * 2);
			const { db, mod } = open();
			registerTwice(db);
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view mv using store as select id, v from src where twice(v) > 0');
			await mod.closeAll();

			const { db: db2, result: failed } = await reopen(); // `twice` is not registered
			expect(failed.errors).to.have.lengthOf(1);
			// Checked before any further await: the name is durable once rehydrate returns.
			expect(await durableStaleValue()).to.equal('["main.mv"]');
			await db2.exec('insert into src values (2, 20)'); // nothing maintains mv

			const { db: db3, mod: mod3 } = open();
			registerTwice(db3);
			expect((await mod3.rehydrateCatalog(db3)).errors).to.have.lengthOf(0);
			expect(await rows(db3, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
			await mod3.whenCatalogPersisted();
			expect(await durableStaleValue(), 'imported again').to.equal('[]');
		});

		it('an MV marked behind and then refreshed adopts', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view mv using store as select id, v from src');
			db.markMaterializedViewBehind('main', 'mv');
			await db.exec('insert into src values (2, 20)');
			await db.exec('refresh materialized view mv');
			await mod.closeAll();
			await plantSentinel('main.mv', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id, v from mv order by id'))
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }, { id: 99, v: 990 }]);
		});

		it('MV-over-MV: a stale upstream forces both to refill across a crash (cascade in the durable set)', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			await db.exec('create materialized view mv1 using store as select id, v from src');
			await db.exec('create materialized view mv2 using store as select id, v from mv1');
			// A body-relevant ALTER on mv1's source stales mv1; the backing-invalidation
			// cascade (synthetic table_modified on mv1) stales mv2 too.
			await db.exec('alter table src alter column v drop not null');
			expect(db.schemaManager.getMaintainedTable('main', 'mv1')!.derivation.stale, 'mv1 stale').to.equal(true);
			expect(db.schemaManager.getMaintainedTable('main', 'mv2')!.derivation.stale, 'mv2 stale (cascade)').to.equal(true);
			await mod.whenCatalogPersisted();
			expect(JSON.parse((await durableStaleValue())!), 'both MVs in the durable set')
				.to.have.members(['main.mv1', 'main.mv2']);
			expect(await markerPresent(), 'crash: no marker').to.equal(false);
			await plantSentinel('main.mv1', [98, 980]);
			await plantSentinel('main.mv2', [99, 990]);

			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id, v from mv1 order by id'), 'upstream refilled')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
			expect(await rows(db2, 'select id, v from mv2 order by id'), 'dependent refilled')
				.to.deep.equal([{ id: 1, v: 10 }, { id: 2, v: 20 }]);
		});

		it('listener ordering: a source ALTER\'s stale flag is visible in the persisted durable stale-set', async () => {
			// The engine MV manager subscribes in the Database constructor — before the
			// store's lazy subscription — so its listener runs first and the store's
			// recompute observes the already-updated stale flags. Asserted end-to-end: the
			// durable entry written DURING the ALTER event names the just-staled MV.
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view mv using store as select id, v from src');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue(), 'nothing stale yet').to.equal('[]');

			await db.exec('alter table src alter column v drop not null');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue(), 'the ALTER event observed the post-transition stale flag')
				.to.equal('["main.mv"]');
		});

		it('a memory-backed MV named in the durable stale-set is harmless (always refills)', async () => {
			const { db, mod } = open();
			// A store source establishes persistence; the MV itself is MEMORY-hosted.
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10)');
			await db.exec('create materialized view memmv as select id, v from src');
			await db.exec('alter table src alter column v drop not null'); // stales memmv
			expect(db.schemaManager.getMaintainedTable('main', 'memmv')!.derivation.stale).to.equal(true);
			await mod.whenCatalogPersisted();
			expect(JSON.parse((await durableStaleValue())!), 'memory MV named in the durable set')
				.to.include('main.memmv');

			// Reopen: a memory MV has no phase-1 durable backing, so withholding trust is a
			// no-op — it refills from the (store-persisted) source regardless.
			const { db: db2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id, v from memmv order by id')).to.deep.equal([{ id: 1, v: 10 }]);
		});

		it('rename-restore conservatism: a no-event clear yields a sound (wasteful) refill across a crash', async () => {
			const { db, mod } = open();
			await db.exec('create table src (id integer primary key, v integer) using store');
			await db.exec('insert into src values (1, 10), (2, 20)');
			// A `select *` body follows a source column rename (pure name shift).
			await db.exec('create materialized view mv using store as select * from src');
			await mod.whenCatalogPersisted();
			expect(await durableStaleValue(), 'nothing stale yet').to.equal('[]');

			// The rename stales mv DURING the event (the store writes the durable name),
			// then restoreUnaffectedMaterializedViews restores it — firing NO clear event.
			await db.exec('alter table src rename column v to v2');
			await mod.whenCatalogPersisted();
			expect(db.schemaManager.getMaintainedTable('main', 'mv')!.derivation.stale ?? false, 'restored live')
				.to.equal(false);
			expect(await durableStaleValue(), 'durable set over-names the restored MV (the clear fired no event)')
				.to.equal('["main.mv"]');
			expect(await markerPresent(), 'crash: no marker').to.equal(false);

			// Reopen across the crash: the durable set names mv → conservative refill.
			// Wasteful (the backing was actually current) but SOUND — content matches the body.
			const { db: db2, mod: mod2, result } = await reopen();
			expect(result.errors).to.have.lengthOf(0);
			expect(await rows(db2, 'select id, v2 from mv order by id'), 'refill is sound (correct content)')
				.to.deep.equal([{ id: 1, v2: 10 }, { id: 2, v2: 20 }]);

			// The next clean close recomputes the drift away (mv is not stale at close).
			await mod2.closeAll();
			expect(await durableStaleValue(), 'clean close corrected the over-naming').to.equal('[]');
		});

		it('catalog fixed point: clean atomic-domain reopen cycles converge to identical catalog bytes', async () => {
			// In the atomic domain, the durable stale-set ([]) makes every clean reopen adopt.
			// Two clean adopt+close cycles must leave byte-identical catalog — including the
			// new meta entries (marker + durable stale-set). (The adopt-vs-refill byte parity
			// is covered by the non-atomic 'catalog fixed point' test above.)
			await seedSession();

			const snapshot = async (): Promise<Array<[string, string]>> => {
				const catalog = await provider.getCatalogStore();
				const dec = new TextDecoder();
				const out: Array<[string, string]> = [];
				for await (const e of catalog.iterate({ gte: new Uint8Array(0), lt: new Uint8Array([0xff]) })) {
					out.push([Array.from(e.key).join(','), dec.decode(e.value)]);
				}
				return out;
			};

			const first = await reopen();
			expect(first.result.errors).to.have.lengthOf(0);
			await first.mod.closeAll();
			const afterFirst = await snapshot();

			const second = await reopen();
			expect(second.result.errors).to.have.lengthOf(0);
			await second.mod.closeAll();
			const afterSecond = await snapshot();

			expect(afterFirst, 'two clean adopt sessions converge to identical catalog bytes').to.deep.equal(afterSecond);
		});
	});
});
