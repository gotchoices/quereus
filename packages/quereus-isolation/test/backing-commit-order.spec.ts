/**
 * The order the database commits a transaction's connections in
 * (`TransactionManager.commitOrder`; docs/mv-backing-host.md § Cross-module atomicity):
 * covering connections first, since their commit writes into other modules' tables; then
 * ordinary connections; then maintained-table backing connections, a backing another
 * maintained table reads ahead of the backing reading it. So every source write a backing
 * derives from has been committed before the backing connection's `commit()` runs.
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule } from '@quereus/quereus';
import type { BackingHost, VirtualTableConnection } from '@quereus/quereus';
import { IsolationModule } from '../src/index.js';

/** The connection-registry internals this spec drives; `DatabaseInternal` is stripped from the published declarations. */
interface ConnectionRegistry {
	getAllConnections(): VirtualTableConnection[];
	removeConnection(connectionId: string): void;
}

describe('commit order of covering, ordinary and backing connections', () => {
	let db: Database;
	let internal: ConnectionRegistry;
	let isolated: IsolationModule;

	beforeEach(() => {
		db = new Database();
		internal = db as unknown as ConnectionRegistry;
		isolated = new IsolationModule({ underlying: new MemoryTableModule() });
		db.registerModule('isolated', isolated);
	});

	afterEach(async () => {
		await db.close();
	});

	function backingHost(table: string): BackingHost {
		return isolated.getBackingHost!(db, 'main', table)!;
	}

	function ownedBy(host: BackingHost): VirtualTableConnection {
		const owned = internal.getAllConnections().filter(c => host.ownsConnection(c));
		expect(owned).to.have.length(1);
		return owned[0];
	}

	/** Wraps `commit` on every registered connection to record the order the commit loop reaches them. */
	function recordCommitOrder(connections: readonly VirtualTableConnection[]): VirtualTableConnection[] {
		const order: VirtualTableConnection[] = [];
		for (const connection of connections) {
			const commit = connection.commit.bind(connection);
			(connection as { commit: VirtualTableConnection['commit'] }).commit = () => {
				order.push(connection);
				return commit();
			};
		}
		return order;
	}

	it('commits the covering connection first and backings last, in source-dependency order', async () => {
		await db.exec('create table src (id integer primary key, v text) using isolated');
		await db.exec('create materialized view u using isolated as select id, v from src');
		await db.exec('create table d (id integer primary key, v text) using isolated maintained as select id, v from u');
		// d's create fill read u, registering the memory connection u's host then reuses as
		// its backing connection — so u's would register ahead of d's. Drop it, as a module
		// that registers a connection per transaction would, so that u's backing connection
		// registers after d's and only the dependency order can put it first.
		internal.removeConnection(ownedBy(backingHost('u')).connectionId);

		await db.exec('begin');
		await db.exec("insert into src values (1, 'a')");

		const registered = internal.getAllConnections();
		const uBacking = ownedBy(backingHost('u'));
		const dBacking = ownedBy(backingHost('d'));
		const covering = registered.filter(c => c.isCovering);
		expect(covering.map(c => c.tableName.toLowerCase())).to.deep.equal(['main.src']);
		const backings = [uBacking, dBacking];
		const others = registered.filter(c => !covering.includes(c) && !backings.includes(c));
		expect(others, 'an ordinary connection takes part').to.not.be.empty;
		expect(registered.indexOf(dBacking), "d's backing registered before u's").to.be.lessThan(registered.indexOf(uBacking));
		expect(registered.indexOf(dBacking), "d's backing registered before the covering connection").to.be.lessThan(registered.indexOf(covering[0]));

		const order = recordCommitOrder(registered);
		await db.exec('commit');

		expect(order[0].connectionId, 'covering connection first').to.equal(covering[0].connectionId);
		expect(order.slice(-2).map(c => c.connectionId), 'backings last, the one d reads first').to.deep.equal([uBacking.connectionId, dBacking.connectionId]);
		expect(await rowsOf('d')).to.deep.equal([{ id: 1, v: 'a' }]);
	});

	it('a table whose derivation was dropped commits before a maintained table reading it', async () => {
		await db.exec('create table src (id integer primary key, v text) using isolated');
		await db.exec('create table mt (id integer primary key, v text) using isolated maintained as select id, v from src');
		// Resolves mt's memory connection as its backing; the connection outlives the derivation.
		await db.exec("insert into src values (1, 'a')");
		await db.exec('alter table mt drop maintained');
		await db.exec('create table x (id integer primary key, v text) using isolated maintained as select id, v from mt');

		await db.exec('begin');
		await db.exec("insert into mt values (2, 'b')");
		const registered = internal.getAllConnections();
		const xBacking = ownedBy(backingHost('x'));
		const mtUnderlying = registered.filter(c => !c.isCovering && c.tableName.toLowerCase() === 'main.mt');
		expect(mtUnderlying, "mt's memory connection takes part").to.have.length(1);

		const order = recordCommitOrder(registered);
		await db.exec('commit');

		expect(order.indexOf(mtUnderlying[0]), 'mt before the backing derived from it').to.be.lessThan(order.indexOf(xBacking));
		expect(await rowsOf('x')).to.deep.equal([{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);
	});

	async function rowsOf(table: string): Promise<unknown[]> {
		const rows: unknown[] = [];
		for await (const row of db.eval(`select id, v from ${table}`)) rows.push(row);
		return rows;
	}
});
