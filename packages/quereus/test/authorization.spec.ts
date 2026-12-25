/**
 * Tests for statement authorization (`PrepareOptions.authorizer`, planner/authorization.ts):
 * every statement kind, relation and function a statement reaches is asked about while it
 * plans, so a statement limited to some tables reaches nothing else, by any route.
 */

import { expect } from 'chai';
import { AuthorizationError, Database, type AuthorizationRequest, type Authorizer } from '../src/index.js';
import type { SqlValue } from '../src/common/types.js';

const EXPOSED = new Set(['main.pub', 'main.child', 'main.pubview', 'main.leakview']);
const STATEMENTS = new Set(['select', 'insert', 'update', 'delete', 'values']);
const FUNCTIONS = new Set(['count', 'upper', 'coalesce', 'max']);

/** Allows the exposed relations, the four DML kinds, a few functions, and whatever the schema itself reads. */
function limitedTo(seen: AuthorizationRequest[]): Authorizer {
	return (request) => {
		seen.push(request);
		switch (request.action) {
			case 'statement': return STATEMENTS.has(request.statement);
			case 'function': return request.origin === 'schema' || FUNCTIONS.has(request.name.toLowerCase());
			default: return request.origin === 'schema' || EXPOSED.has(`${request.schema}.${request.name}`.toLowerCase());
		}
	};
}

describe('statement authorization', () => {
	let db: Database;
	let seen: AuthorizationRequest[];

	beforeEach(async () => {
		db = new Database();
		seen = [];
		await db.exec(`
			create table Hidden (id integer primary key, secret text);
			create table Pub (id integer primary key, v text, hid integer null references Hidden(id));
			create table Child (id integer primary key, pid integer references Pub(id));
			create view PubView as select id, v from Pub;
			create view LeakView as select id, secret from Hidden;
			insert into Hidden values (1, 'shh');
			insert into Pub values (1, 'a', null), (2, 'b', null);
		`);
	});

	afterEach(async () => {
		await db.close();
	});

	async function run(sql: string, authorizer: Authorizer = limitedTo(seen)): Promise<Record<string, SqlValue>[]> {
		const stmt = db.prepare(sql, undefined, { authorizer });
		try {
			const rows: Record<string, SqlValue>[] = [];
			for await (const row of stmt.all()) rows.push(row);
			return rows;
		} finally {
			await stmt.finalize();
		}
	}

	async function refusal(sql: string): Promise<AuthorizationRequest> {
		try {
			await run(sql);
		} catch (error) {
			expect(error, String(error)).to.be.instanceOf(AuthorizationError);
			return (error as AuthorizationError).request;
		}
		throw new Error(`expected a refusal: ${sql}`);
	}

	describe('what it allows', () => {
		it('reads and writes the exposed tables, and asks about each', async () => {
			expect(await run('select id, upper(v) as v from Pub order by id')).to.deep.equal([{ id: 1, v: 'A' }, { id: 2, v: 'B' }]);
			await run(`insert into Pub (id, v) values (3, 'c')`);
			await run(`update Pub set v = 'cc' where id = 3`);
			await run('delete from Pub where id = 3');
			const asked = seen.map((r) => r.action === 'statement' ? `statement:${r.statement}` : r.action === 'function' ? `function:${r.name}` : `${r.action}:${r.name}`);
			expect(asked).to.include.members(['statement:select', 'read:Pub', 'function:upper', 'insert:Pub', 'update:Pub', 'delete:Pub']);
		});

		it('reads an exposed view whose body reads only exposed tables', async () => {
			expect(await run('select count(*) as n from PubView')).to.deep.equal([{ n: 2 }]);
		});

		it('asks about the tables a foreign key reads with origin schema', async () => {
			await run('insert into Child values (1, 1)');
			expect(seen).to.deep.include({ action: 'read', schema: 'main', name: 'Pub', origin: 'schema' });
			await run('update Pub set hid = 1 where id = 1');
			expect(seen).to.deep.include({ action: 'read', schema: 'main', name: 'Hidden', origin: 'schema' });
		});

		it('changes nothing for a statement prepared without one', async () => {
			const rows: Record<string, SqlValue>[] = [];
			for await (const row of db.eval('select secret from Hidden')) rows.push(row);
			expect(rows).to.deep.equal([{ secret: 'shh' }]);
		});
	});

	describe('what it refuses, by every route to a table', () => {
		for (const [route, sql] of [
			['directly', 'select * from Hidden'],
			['by schema', 'select * from main.Hidden'],
			['through the committed pseudo-schema', 'select * from committed.Hidden'],
			['in a scalar subquery', 'select (select secret from Hidden) as s from Pub'],
			['in exists', 'select id from Pub where exists (select 1 from Hidden)'],
			['in a join', 'select Pub.id from Pub join Hidden on Hidden.id = Pub.id'],
			['in a union', 'select v from Pub union select secret from Hidden'],
			['in a CTE', 'with h as (select * from Hidden) select * from h'],
			['through a view', 'select * from LeakView'],
			['as an insert source', 'insert into Pub (id, v) select id + 10, secret from Hidden'],
			['in an update value', 'update Pub set v = (select secret from Hidden where id = 1)'],
		] as const) {
			it(`a hidden table ${route}`, async () => {
				expect(await refusal(sql)).to.deep.include({ action: 'read', name: 'Hidden' });
			});
		}

		it('a write to a hidden table', async () => {
			expect(await refusal(`insert into Hidden values (2, 'x')`)).to.deep.include({ action: 'insert', name: 'Hidden' });
			expect(await refusal(`update Hidden set secret = 'x'`)).to.deep.include({ action: 'update', name: 'Hidden' });
			expect(await refusal('delete from Hidden')).to.deep.include({ action: 'delete', name: 'Hidden' });
		});

		it('a write through an exposed view to a hidden table', async () => {
			expect(await refusal(`insert into LeakView (id, secret) values (5, 'x')`)).to.deep.include({ name: 'Hidden' });
			expect(await refusal(`update LeakView set secret = 'x'`)).to.deep.include({ name: 'Hidden' });
		});

		it('a write to a hidden table inside a data-modifying CTE', async () => {
			expect(await refusal(`with w as (insert into Hidden values (3, 'x') returning id) select count(*) as n from w`))
				.to.deep.include({ action: 'insert', name: 'Hidden' });
		});

		it('an aggregate or window function not allowed', async () => {
			expect(await refusal('select sum(id) as s from Pub')).to.deep.include({ action: 'function', name: 'sum' });
			expect(await refusal('select row_number() over (order by id) as r from Pub')).to.deep.include({ action: 'function', name: 'row_number' });
		});

		it('a function not allowed, including the catalog functions', async () => {
			expect(await refusal('select * from schema()')).to.deep.include({ action: 'function', name: 'schema' });
			expect(await refusal(`select * from table_info('Hidden')`)).to.deep.include({ action: 'function', name: 'table_info' });
			expect(await refusal('select lower(v) from Pub')).to.deep.include({ action: 'function', name: 'lower' });
		});

		for (const sql of [
			'create table T (id integer primary key)',
			'drop table Hidden',
			'create view V as select * from Hidden',
			'alter table Pub add column w text',
			'pragma schema_path = main',
			'begin',
			'analyze',
			'declare schema main { table T (id integer primary key) }',
		]) {
			it(`a statement of another kind: ${sql}`, async () => {
				expect((await refusal(sql)).action).to.equal('statement');
			});
		}

		it('leaves the data unchanged when it refuses a write', async () => {
			await refusal(`insert into Hidden values (2, 'x')`);
			const rows: Record<string, SqlValue>[] = [];
			for await (const row of db.eval('select count(*) as n from Hidden')) rows.push(row);
			expect(rows).to.deep.equal([{ n: 1 }]);
		});
	});

	describe('re-planning', () => {
		it('asks again when the schema changes under a prepared statement', async () => {
			let refusePub = false;
			const authorizer: Authorizer = (request) => request.action !== 'read' || request.name !== 'Pub' || !refusePub;
			const stmt = db.prepare('select count(*) as n from Pub', undefined, { authorizer });
			try {
				for await (const _row of stmt.all()) { /* drain */ }
				refusePub = true;
				await db.exec('create index PubV on Pub (v)');
				let refused: unknown;
				try {
					for await (const _row of stmt.all()) { /* drain */ }
				} catch (error) {
					refused = error;
				}
				expect(refused).to.be.instanceOf(AuthorizationError);
			} finally {
				await stmt.finalize();
			}
		});
	});
});
