/**
 * When `StoreModule` has its provider drop its read caches: once as each transaction begins,
 * before the transaction reads anything, and ahead of an external write. What that is for is
 * shown over real caches in `quereus-plugin-indexeddb/test/cross-tab-cache.spec.ts`.
 */

import { expect } from 'chai';
import { Database, asyncIterableToArray } from '@quereus/quereus';
import { StoreModule, createIsolatedStoreModule } from '../src/index.js';
import { createInMemoryProvider } from '../src/testing/memory-provider.js';

for (const isolated of [false, true]) {
	describe(`read caches are dropped once per transaction (${isolated ? 'isolated' : 'bare'} store module)`, () => {
		let db: Database;
		let store: StoreModule;
		let drops: number;

		/** How many drops `work` caused. */
		async function dropsDuring(work: () => Promise<unknown>): Promise<number> {
			const before = drops;
			await work();
			return drops - before;
		}

		beforeEach(async () => {
			drops = 0;
			const provider = { ...createInMemoryProvider(), invalidateAllCaches: () => { drops++; } };
			const module = isolated ? createIsolatedStoreModule({ provider }) : new StoreModule(provider);
			store = module instanceof StoreModule ? module : module.underlying as StoreModule;
			db = new Database();
			db.registerModule('store', module);
			// The same module under a second name is still one set of caches.
			db.registerModule('store_again', module);
			await db.exec('create table p (id integer primary key) using store');
			await db.exec('create table t (id integer primary key, p integer references p(id), v integer) using store');
			await db.exec('insert into p values (1), (2)');
			await db.exec('insert into t values (1, 1, 0), (2, 2, 0)');
		});

		afterEach(() => db.close());

		it('an implicit transaction, however many rows and tables it reads', async () => {
			expect(await dropsDuring(() => db.exec('update t set v = v + 1, p = 2 where id in (select id from p)'))).to.equal(1);
		});

		it('an explicit transaction, however many statements it runs', async () => {
			expect(await dropsDuring(async () => {
				await db.exec('begin');
				await asyncIterableToArray(db.eval('select * from t join p on p.id = t.p'));
				await db.exec('update t set v = 1 where id = 1');
				await db.exec('savepoint s');
				await db.exec('update t set v = 2 where id = 2');
				await db.exec('commit');
			})).to.equal(1);
		});

		it('not for a read outside a transaction', async () => {
			expect(await dropsDuring(() => asyncIterableToArray(db.eval('select * from t where id = 1')))).to.equal(0);
		});

		it('for an external write, which has no transaction', async () => {
			expect(await dropsDuring(async () => store.getTableForExternalWrite(db, 'main', 't'))).to.equal(1);
		});
	});
}
