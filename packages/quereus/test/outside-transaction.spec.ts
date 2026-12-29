import { expect } from 'chai';
import { Database } from '../src/index.js';

/**
 * Calls that wait for an open transaction to end instead of joining it:
 * `Database.runOutsideTransaction` and the `outsideTransaction` option
 * (docs/usage.md § Running Outside a Transaction).
 */
describe('Running outside a transaction', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec('create table t (id integer primary key, v text)');
	});

	afterEach(async () => { await db.close(); });

	/** Resolves once every call made before it has had the execution mutex. */
	const mutexReached = async (): Promise<void> => { await db.get('select 1'); };

	const idsInT = async (): Promise<number[]> => {
		const ids: number[] = [];
		for await (const row of db.eval('select id from t order by id')) ids.push(Number(row.id));
		return ids;
	};

	for (const end of ['commit', 'rollback']) {
		it(`runOutsideTransaction waits for a ${end}, a second transaction included`, async () => {
			let began = false;
			await db.exec('begin');
			const waiting = db.runOutsideTransaction(async () => { began = true; return db.getAutocommit(); });
			await mutexReached();
			expect(began, 'before the transaction ended').to.equal(false);

			// Queued before the first transaction ends, so it gets the mutex ahead of the waiter.
			const ending = db.exec(end);
			const second = db.exec('begin');
			await Promise.all([ending, second]);
			await mutexReached();
			expect(began, 'inside the second transaction').to.equal(false);

			await db.exec(end);
			expect(await waiting, 'no transaction open while the work ran').to.equal(true);
		});
	}

	for (const transaction of [false, true]) {
		it(`exec keeps its rows when the transaction it waited for rolls back (transaction: ${transaction})`, async () => {
			await db.exec('begin');
			await db.exec(`insert into t values (1, 'theirs')`);
			const waiting = db.exec(`insert into t values (2, 'ours')`, undefined, { transaction, outsideTransaction: true });
			await mutexReached();
			expect(await idsInT()).to.deep.equal([1]);
			await db.exec('rollback');
			await waiting;
			expect(await idsInT()).to.deep.equal([2]);
		});
	}

	it('ingestExternalRowWrite writes after the transaction with the option, and inside it without', async () => {
		const wroteInTransaction = async (outsideTransaction?: boolean): Promise<boolean> => {
			let inTransaction: boolean | undefined;
			await db.exec('begin');
			const ingesting = db.ingestExternalRowWrite(async () => {
				inTransaction = !db.getAutocommit();
				return [];
			}, { outsideTransaction });
			await mutexReached();
			// Without the option the call must finish while the transaction is still open.
			if (!outsideTransaction) await ingesting;
			await db.exec('commit');
			await ingesting;
			return inTransaction!;
		};
		expect(await wroteInTransaction(true)).to.equal(false);
		expect(await wroteInTransaction()).to.equal(true);
	});

	it('refreshAllMaterializedViews refreshes a view the transaction it waited for created', async () => {
		await db.exec('begin');
		const refreshing = db.refreshAllMaterializedViews({ outsideTransaction: true });
		await mutexReached();
		await db.exec('create materialized view mv as select id, v from t');
		await db.exec('commit');
		expect(await refreshing).to.deep.equal([{ schemaName: 'main', name: 'mv' }]);
	});

	it('close() during the wait rejects the waiting call, and its work never runs', async () => {
		let ran = false;
		await db.exec('begin');
		const outcome = db.runOutsideTransaction(async () => { ran = true; })
			.then(() => 'resolved', (error: Error) => error.message);
		await mutexReached();
		await db.close();
		expect(await outcome).to.equal('Database is closed');
		expect(ran).to.equal(false);
	});
});
