/**
 * `alter table … drop column` and `add column` cut short by a stop or a failed write.
 *
 * A stop is simulated by losing every durable write from the n-th on, for each n until none is
 * lost, and then opening the same storage with a new module.
 */

import { describe, it } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, QuereusError, StatusCode, asyncIterableToArray } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
import {
	InMemoryKVStore,
	StoreModule,
	buildDataKey,
	deserializeRow,
	serializeRow,
	type AtomicBatch,
	type KVStoreProvider,
	type WriteBatch,
} from '../src/index.js';
import { bytesToHex } from '../src/common/bytes.js';
import { DelegatingKVStore } from '../src/testing/kv-delegating-store.js';

/** What survives a session: each store's entries by store name. */
type Disk = Map<string, InMemoryKVStore>;

/** Asked before each durable write: false loses the write, a throw fails it. */
type WriteGate = () => boolean;

class GatedKVStore extends DelegatingKVStore {
	constructor(readonly durable: InMemoryKVStore, private readonly gate: WriteGate) {
		super(durable);
	}

	async put(key: Uint8Array, value: Uint8Array): Promise<void> {
		if (this.gate()) await this.durable.put(key, value);
	}

	async delete(key: Uint8Array): Promise<void> {
		if (this.gate()) await this.durable.delete(key);
	}

	batch(): WriteBatch {
		const batch = this.durable.batch();
		return {
			put: (key, value) => batch.put(key, value),
			delete: key => batch.delete(key),
			write: async () => { if (this.gate()) await batch.write(); },
			clear: () => batch.clear(),
		};
	}

	/** Closing an `InMemoryKVStore` erases it; closing a handle must not. */
	async close(): Promise<void> {}
}

function gatedAtomicBatch(gate: WriteGate): AtomicBatch {
	let ops: (() => Promise<void>)[] = [];
	const durable = (store: unknown): InMemoryKVStore => (store as GatedKVStore).durable;
	return {
		put(store, key, value) { ops.push(() => durable(store).put(key, value)); },
		delete(store, key) { ops.push(() => durable(store).delete(key)); },
		async write() {
			if (gate()) for (const op of ops) await op();
		},
		clear() { ops = []; },
	};
}

function gatedProvider(disk: Disk, gate: WriteGate, atomic: boolean): KVStoreProvider {
	const handles = new Map<string, GatedKVStore>();
	const open = async (name: string): Promise<GatedKVStore> => {
		if (!disk.has(name)) disk.set(name, new InMemoryKVStore());
		if (!handles.has(name)) handles.set(name, new GatedKVStore(disk.get(name)!, gate));
		return handles.get(name)!;
	};
	return {
		getStore: (schema, table) => open(`${schema}.${table}`),
		getIndexStore: (schema, table, index) => open(`${schema}.${table}_idx_${index}`),
		getStatsStore: () => open('__stats__'),
		getCatalogStore: () => open('__catalog__'),
		async closeStore() {},
		async closeIndexStore() {},
		async closeAll() {},
		async deleteIndexStore(schema, table, index) {
			if (!gate()) return;
			disk.delete(`${schema}.${table}_idx_${index}`);
			handles.delete(`${schema}.${table}_idx_${index}`);
		},
		...(atomic ? { beginAtomicBatch: () => gatedAtomicBatch(gate) } : {}),
	};
}

interface Session {
	db: Database;
	/** Set to intercept the writes from now on. */
	gate: WriteGate;
}

/** A new module over `disk` that has loaded whatever the catalog holds. */
async function openSession(disk: Disk, { atomic = true, wrapped = false } = {}): Promise<Session> {
	const db = new Database();
	const session: Session = { db, gate: () => true };
	const mod = new StoreModule(gatedProvider(disk, () => session.gate(), atomic));
	db.registerModule('store', wrapped ? new IsolationModule({ underlying: mod, overlay: new MemoryTableModule() }) : mod);
	expect((await mod.rehydrateCatalog(db)).errors).to.deep.equal([]);
	return session;
}

async function rows(db: Database): Promise<unknown[]> {
	return asyncIterableToArray(db.eval('select * from t order by id'));
}

function hasColumn(db: Database, name: string): boolean {
	return db.schemaManager.getTable('main', 't')!.columnIndexMap.has(name);
}

/** The exact entries of the named stores. */
async function entriesOf(disk: Disk, names: Iterable<string>): Promise<Record<string, string[]>> {
	const entries: Record<string, string[]> = {};
	for (const name of names) {
		entries[name] = (await asyncIterableToArray(disk.get(name)!.iterate()))
			.map(({ key, value }) => `${bytesToHex(key)} ${bytesToHex(value)}`);
	}
	return entries;
}

/** `a` is dropped: that narrows `ix_ab`, removes `ix_a`, and leaves the other two alone. */
const SETUP = `
	create table t (id integer primary key, a text, b text, c text, d text, constraint uq_c unique (c)) using store;
	create index ix_ab on t (a, b);
	create index ix_a on t (a);
	create index ix_d on t (d);
	insert into t values (1, 'a1', 'b1', 'c1', 'd1'), (2, 'a2', 'b2', 'c2', 'd2');
`;
const TABLE_STORES = ['main.t', 'main.t_idx_ix_ab', 'main.t_idx_uq_c', 'main.t_idx_ix_d'];

/** What the table yields and the exact bytes behind it, indexes included. */
async function stateOf(disk: Disk, db: Database): Promise<unknown> {
	return { rows: await rows(db), stored: await entriesOf(disk, TABLE_STORES) };
}

/**
 * Run `sql` on a new `SETUP` table with every write from the n-th on lost, for each n, handing
 * `check` what is left on disk. The last run loses nothing.
 */
async function afterEveryStop(sql: string, wrapped: boolean, check: (disk: Disk, stop: string) => Promise<void>): Promise<void> {
	for (let kept = 0, lost = true; lost; kept++) {
		const disk: Disk = new Map();
		const session = await openSession(disk, { wrapped });
		await session.db.exec(SETUP);
		let seen = 0;
		lost = false;
		session.gate = () => {
			if (seen++ < kept) return true;
			lost = true;
			return false;
		};
		// The session may trip over its own lost writes; only what it left behind matters.
		await session.db.exec(sql).catch(() => undefined);
		await check(disk, `after ${kept} writes`);
	}
}

for (const wrapped of [false, true]) {
	describe(`a column change cut short${wrapped ? ', behind the isolation wrapper' : ''}`, () => {
		it('drop column leaves the table entirely old or entirely new', async () => {
			const reference: Disk = new Map();
			const { db } = await openSession(reference, { wrapped });
			await db.exec(SETUP);
			const before = await stateOf(reference, db);
			await db.exec('alter table t drop column a');
			const after = await stateOf(reference, db);

			const outcomes = new Set<boolean>();
			await afterEveryStop('alter table t drop column a', wrapped, async (disk, stop) => {
				const next = await openSession(disk, { wrapped });
				const dropped = !hasColumn(next.db, 'a');
				outcomes.add(dropped);
				expect(await stateOf(disk, next.db), stop).to.deep.equal(dropped ? after : before);
				if (dropped) return;
				await next.db.exec('alter table t drop column a');
				expect(await stateOf(disk, next.db), `${stop}, run again`).to.deep.equal(after);
			});
			expect([...outcomes], 'stops on both sides of the write').to.have.members([false, true]);
		});

		it('a failed drop column leaves the table usable in the same session', async () => {
			const disk: Disk = new Map();
			const session = await openSession(disk, { wrapped });
			const { db } = session;
			await db.exec(SETUP);
			const before = await stateOf(disk, db);

			session.gate = () => { throw new Error('disk full'); };
			let refusal: unknown;
			await db.exec('alter table t drop column a').catch((e: unknown) => { refusal = e; });
			session.gate = () => true;

			expect(String(refusal)).to.contain('disk full');
			expect(await stateOf(disk, db)).to.deep.equal(before);
			await db.exec(`insert into t values (3, 'a3', 'b3', 'c3', 'd3')`);
			await db.exec('alter table t drop column a');
			expect(await rows(db)).to.deep.equal([1, 2, 3].map(id => ({ id, b: `b${id}`, c: `c${id}`, d: `d${id}` })));
		});

		it('add column run again repairs the table', async () => {
			await afterEveryStop(`alter table t add column e text default 'x'`, wrapped, async (disk, stop) => {
				const { db } = await openSession(disk, { wrapped });
				if (!hasColumn(db, 'e')) await db.exec(`alter table t add column e text default 'x'`);
				expect(await rows(db), stop).to.deep.equal(
					[1, 2].map(id => ({ id, a: `a${id}`, b: `b${id}`, c: `c${id}`, d: `d${id}`, e: 'x' })));
			});
		});
	});
}

for (const atomic of [true, false]) {
	it(`a row shorter than its table refuses drop and add column, ${atomic ? 'with' : 'without'} atomic batches`, async () => {
		const disk: Disk = new Map();
		const { db } = await openSession(disk, { atomic });
		await db.exec(SETUP);
		// Between two full rows, as when rows were written after the interrupted change.
		await db.exec(`insert into t values (3, 'a3', 'b3', 'c3', 'd3')`);
		const table = disk.get('main.t')!;
		const key = buildDataKey([2]);
		expect(deserializeRow((await table.get(key))!)).to.have.lengthOf(5);
		await table.put(key, serializeRow([2, 'b2', 'c2', 'd2']));
		const before = await entriesOf(disk, disk.keys());

		for (const sql of ['alter table t drop column a', `alter table t add column e text default 'x'`]) {
			let refusal: unknown;
			await db.exec(sql).catch((e: unknown) => { refusal = e; });
			expect(refusal, sql).to.be.instanceOf(QuereusError);
			expect((refusal as QuereusError).code, sql).to.equal(StatusCode.CORRUPT);
			expect((refusal as QuereusError).message).to.contain(
				`'main.t' declares 5 columns but stores a row of 4 values: an earlier schema change was interrupted`);
			expect(await entriesOf(disk, disk.keys()), sql).to.deep.equal(before);
		}
	});
}
