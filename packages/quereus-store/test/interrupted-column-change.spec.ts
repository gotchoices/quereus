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
	buildMetaCatalogKey,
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
	const remove = (name: string): void => {
		disk.delete(name);
		handles.delete(name);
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
			if (gate()) remove(`${schema}.${table}_idx_${index}`);
		},
		async deleteTableStores(schema, table, indexes) {
			for (const name of [`${schema}.${table}`, ...indexes.map(index => `${schema}.${table}_idx_${index}`)]) {
				if (gate()) remove(name);
			}
		},
		...(atomic ? { beginAtomicBatch: () => gatedAtomicBatch(gate) } : {}),
	};
}

interface Session {
	db: Database;
	mod: StoreModule;
	/** Set to intercept the writes from now on. */
	gate: WriteGate;
}

/** How the module is set up: with or without atomic batches, on its own or behind the isolation wrapper. */
interface Setup {
	atomic?: boolean;
	wrapped?: boolean;
}

/** A new module over `disk` that has loaded nothing yet. */
function newSession(disk: Disk, { atomic = true, wrapped = false }: Setup = {}): Session {
	const db = new Database();
	const mod = new StoreModule(gatedProvider(disk, () => session.gate(), atomic));
	const session: Session = { db, mod, gate: () => true };
	db.registerModule('store', wrapped ? new IsolationModule({ underlying: mod, overlay: new MemoryTableModule() }) : mod);
	return session;
}

/** A new module over `disk` that has loaded whatever the catalog holds. */
async function openSession(disk: Disk, setup: Setup = {}): Promise<Session> {
	const session = newSession(disk, setup);
	expect((await session.mod.rehydrateCatalog(session.db)).errors).to.deep.equal([]);
	return session;
}

/** Loses every write after the first `kept`; `lost` tells whether there was one. */
function stopAfter(kept: number): { gate: WriteGate; lost: () => boolean } {
	let seen = 0;
	return { gate: () => seen++ < kept, lost: () => seen > kept };
}

/** Fails the writes for which `fails` returns true, given how many came before. */
function failWrites(fails: (index: number) => boolean): WriteGate {
	let seen = 0;
	return () => {
		if (fails(seen++)) throw new Error('disk full');
		return true;
	};
}

/** The message of the error `sql` is refused with. */
async function refusalOf(db: Database, sql: string): Promise<string> {
	try {
		await db.exec(sql);
	} catch (e) {
		return String(e);
	}
	throw new Error(`not refused: ${sql}`);
}

function copyOf(disk: Disk): Promise<Disk> {
	return Promise.all([...disk].map(async ([name, store]): Promise<[string, InMemoryKVStore]> => {
		const copy = new InMemoryKVStore();
		for await (const { key, value } of store.iterate()) await copy.put(key, value);
		return [name, copy];
	})).then(stores => new Map(stores));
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

/** What the table holds before and after a `drop column` that nothing interrupts. */
async function referenceStates(setup: Setup): Promise<{ before: unknown; after: unknown }> {
	const disk: Disk = new Map();
	const { db } = await openSession(disk, setup);
	await db.exec(SETUP);
	const before = await stateOf(disk, db);
	await db.exec('alter table t drop column a');
	return { before, after: await stateOf(disk, db) };
}

/**
 * Run `sql` on a new `SETUP` table with every write from the n-th on lost, for each n, handing
 * `check` what is left on disk. The last run loses nothing.
 */
async function afterEveryStop(sql: string, setup: Setup, check: (disk: Disk, stop: string) => Promise<void>): Promise<void> {
	for (let kept = 0, lost = true; lost; kept++) {
		const disk: Disk = new Map();
		const session = await openSession(disk, setup);
		await session.db.exec(SETUP);
		const stop = stopAfter(kept);
		session.gate = stop.gate;
		// The session may trip over its own lost writes; only what it left behind matters.
		await session.db.exec(sql).catch(() => undefined);
		lost = stop.lost();
		await check(disk, `after ${kept} writes`);
	}
}

for (const wrapped of [false, true]) {
	const composition = wrapped ? ', behind the isolation wrapper' : '';

	for (const atomic of [true, false]) {
		const setup: Setup = { atomic, wrapped };

		describe(`drop column cut short, ${atomic ? 'with' : 'without'} atomic batches${composition}`, () => {
			it('leaves the table entirely old or entirely new', async () => {
				const { before, after } = await referenceStates(setup);
				const outcomes = new Set<boolean>();
				await afterEveryStop('alter table t drop column a', setup, async (disk, stop) => {
					const next = await openSession(disk, setup);
					const dropped = !hasColumn(next.db, 'a');
					outcomes.add(dropped);
					expect(await stateOf(disk, next.db), stop).to.deep.equal(dropped ? after : before);
					if (dropped) return;
					await next.db.exec('alter table t drop column a');
					expect(await stateOf(disk, next.db), `${stop}, run again`).to.deep.equal(after);
				});
				expect([...outcomes], 'stops on both sides of the write').to.have.members([false, true]);
			});

			it('leaves the table usable in the same session when nothing could be written', async () => {
				const disk: Disk = new Map();
				const session = await openSession(disk, setup);
				const { db } = session;
				await db.exec(SETUP);
				const before = await stateOf(disk, db);

				session.gate = failWrites(() => true);
				expect(await refusalOf(db, 'alter table t drop column a')).to.contain('disk full');
				session.gate = () => true;

				expect(await stateOf(disk, db)).to.deep.equal(before);
				await db.exec(`insert into t values (3, 'a3', 'b3', 'c3', 'd3')`);
				await db.exec('alter table t drop column a');
				expect(await rows(db)).to.deep.equal([1, 2, 3].map(id => ({ id, b: `b${id}`, c: `c${id}`, d: `d${id}` })));
			});
		});
	}

	describe(`drop column finished by the next session${composition}`, () => {
		const setup: Setup = { atomic: false, wrapped };

		it('is finished by a third if the second is cut short, and leaves the table alone from then on', async () => {
			const { after } = await referenceStates(setup);
			await afterEveryStop('alter table t drop column a', setup, async (left, stop) => {
				if (!hasColumn((await openSession(await copyOf(left), setup)).db, 'a')) {
					// The second session loads the catalog, or only opens and closes the store.
					for (const loads of [true, false]) {
						for (let kept = 0, lost = true; lost; kept++) {
							const disk = await copyOf(left);
							const second = newSession(disk, setup);
							const secondStop = stopAfter(kept);
							second.gate = secondStop.gate;
							await (loads ? second.mod.rehydrateCatalog(second.db) : second.mod.closeAll()).catch(() => undefined);
							lost = secondStop.lost();

							const label = `${stop}, then ${kept} of a session that ${loads ? 'loads' : 'does not load'} the table`;
							const third = await openSession(disk, setup);
							expect(await stateOf(disk, third.db), label).to.deep.equal(after);
							// The rows are now as long as before the drop.
							await third.db.exec(`alter table t add column e text default 'x'`);
							const widened = [1, 2].map(id => ({ id, b: `b${id}`, c: `c${id}`, d: `d${id}`, e: 'x' }));
							expect(await rows(third.db), label).to.deep.equal(widened);
							expect(await rows((await openSession(disk, setup)).db), `${label}, reopened`).to.deep.equal(widened);
						}
					}
				}
			});
		});

		// The writes of the statement: 0 the note, 1 the rows, 2 and 3 the narrowed index, 4 the catalog entry.
		it('leaves the table as it was if only the rows cannot be written', async () => {
			const { before } = await referenceStates(setup);
			const disk: Disk = new Map();
			const session = await openSession(disk, setup);
			await session.db.exec(SETUP);
			session.gate = failWrites(index => index === 1);
			expect(await refusalOf(session.db, 'alter table t drop column a')).to.contain('disk full');
			expect(await stateOf(disk, session.db)).to.deep.equal(before);
			expect(await stateOf(disk, (await openSession(disk, setup)).db), 'reopened').to.deep.equal(before);
		});

		for (const { failure, fails } of [
			{ failure: 'the rows and the removal of the note', fails: (index: number) => index >= 1 },
			{ failure: 'the clearing of the index', fails: (index: number) => index === 2 },
			{ failure: 'the index entries', fails: (index: number) => index === 3 },
			{ failure: 'the catalog entry', fails: (index: number) => index === 4 },
		]) {
			it(`refuses the table until then if writing ${failure} fails`, async () => {
				const { after } = await referenceStates(setup);
				const disk: Disk = new Map();
				const session = await openSession(disk, setup);
				const { db } = session;
				await db.exec(SETUP);
				session.gate = failWrites(fails);
				expect(await refusalOf(db, 'alter table t drop column a')).to.contain('disk full');
				session.gate = () => true;

				for (const sql of [
					'select * from t',
					`insert into t values (3, 'a3', 'b3', 'c3', 'd3')`,
					'alter table t drop column a',
					'alter table t add column e text',
					'alter table t rename to u',
					'create index ix_b on t (b)',
					'drop index ix_d',
					`alter table t set tags (note = 'x')`,
				]) {
					expect(await refusalOf(db, sql), sql).to.contain(`dropping a column of 'main.t' was interrupted; re-open the database`);
				}
				const reopened = await copyOf(disk);
				expect(await stateOf(reopened, (await openSession(reopened, setup)).db)).to.deep.equal(after);

				// Dropping the table ends it as well, and the note must not reach its successor.
				await db.exec('drop table t');
				await db.exec(`create table t (id integer primary key, v text, w text, x text, y text) using store`);
				await db.exec(`insert into t values (1, 'v', 'w', 'x', 'y')`);
				const successor = [{ id: 1, v: 'v', w: 'w', x: 'x', y: 'y' }];
				expect(await rows(db)).to.deep.equal(successor);
				expect(await rows((await openSession(disk, setup)).db), 'reopened').to.deep.equal(successor);
			});
		}

		it('is undone where the column belongs to a materialized view, which is recomputed', async () => {
			const interruptions: { how: string; gate: () => WriteGate }[] = [
				...[1, 2, 3, 4].map(kept => ({ how: `stop after ${kept}`, gate: () => stopAfter(kept).gate })),
				...[2, 3, 4].map(n => ({ how: `failure of ${n}`, gate: () => failWrites(index => index === n) })),
			];
			for (const { how, gate } of interruptions) {
				const disk: Disk = new Map();
				const session = await openSession(disk, setup);
				await session.db.exec(`
					create table s (id integer primary key, a text, b text) using store;
					insert into s values (1, 'a1', 'b1'), (2, 'a2', 'b2');
					create table t (id integer primary key, a text, b text) using store maintained as select id, a, b from s;
					create index ix on t (a, b);
				`);
				session.gate = gate();
				await session.db.exec('alter table t set maintained as select id, b from s').catch(() => undefined);
				// After a failed write the session can still close cleanly, which vouches for the stored views.
				if (how.startsWith('failure')) {
					session.gate = () => true;
					await session.mod.closeAll();
				}

				const { db } = await openSession(disk, setup);
				expect(await rows(db), how).to.deep.equal([1, 2].map(id => ({ id, a: `a${id}`, b: `b${id}` })));
				expect(await asyncIterableToArray(db.eval(`select id from t where a = 'a2'`)), `${how}, by index`).to.deep.equal([{ id: 2 }]);
			}
		});
	});

	it(`add column cut short is repaired by running it again${composition}`, async () => {
		await afterEveryStop(`alter table t add column e text default 'x'`, { wrapped }, async (disk, stop) => {
			const { db } = await openSession(disk, { wrapped });
			if (!hasColumn(db, 'e')) await db.exec(`alter table t add column e text default 'x'`);
			expect(await rows(db), stop).to.deep.equal(
				[1, 2].map(id => ({ id, a: `a${id}`, b: `b${id}`, c: `c${id}`, d: `d${id}`, e: 'x' })));
		});
	});
}

it('a dropped column is not cut again after a session that declares the table instead of loading it', async () => {
	const disk: Disk = new Map();
	const first = await openSession(disk, { atomic: false });
	await first.db.exec(SETUP);
	first.gate = stopAfter(1).gate;
	await first.db.exec('alter table t drop column a').catch(() => undefined);

	// The recovery cannot rebuild the index here, so the note is still there when the rows grow again.
	const { db } = newSession(disk, { atomic: false });
	await db.exec('create table t (id integer primary key, b text, c text, d text) using store');
	await db.exec(`alter table t add column e text default 'x'`);

	expect(await rows((await openSession(disk, { atomic: false })).db)).to.deep.equal(
		[1, 2].map(id => ({ id, b: `b${id}`, c: `c${id}`, d: `d${id}`, e: 'x' })));
});

it('drop column cut short also shortens a row that an interrupted add column left too long', async () => {
	const disk: Disk = new Map();
	const session = await openSession(disk, { atomic: false });
	await session.db.exec(SETUP);
	await disk.get('main.t')!.put(buildDataKey([2]), serializeRow([2, 'a2', 'b2', 'c2', 'd2', 'extra']));
	// The note is stored and the rows are not.
	session.gate = stopAfter(1).gate;
	await session.db.exec('alter table t drop column a').catch(() => undefined);
	await openSession(disk, { atomic: false });
	expect(deserializeRow((await disk.get('main.t')!.get(buildDataKey([2])))!)).to.deep.equal([2, 'b2', 'c2', 'd2']);
});

it('a note of a dropped column that cannot be read is kept, and only its table is refused', async () => {
	const disk: Disk = new Map();
	await (await openSession(disk)).db.exec(`${SETUP} create table u (id integer primary key) using store; insert into u values (7);`);
	const key = buildMetaCatalogKey('dropping_column\x00main.t');
	await disk.get('__catalog__')!.put(key, new TextEncoder().encode('{"phase":"rows"}'));

	const { db, mod } = newSession(disk, { atomic: false });
	const { errors } = await mod.rehydrateCatalog(db);
	expect(errors.map(e => e.ddl)).to.deep.equal(['<drop column of main.t>']);
	expect(await refusalOf(db, 'select * from t')).to.contain('re-open the database');
	expect(await asyncIterableToArray(db.eval('select * from u'))).to.deep.equal([{ id: 7 }]);
	expect(await disk.get('__catalog__')!.get(key)).to.not.equal(undefined);
});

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
