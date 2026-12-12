/**
 * A logical table whose module names a **whole-row relation** is read and written
 * through that relation (ticket `bug-decomposition-write-skips-whole-row-table-checks`,
 * docs/lens-default-mapper.md § The whole-row relation).
 *
 * A `primary-storage` advertisement that sets `storage.rowRelation` names the basis
 * table presenting the decomposition's rows whole. When the logical table has no
 * `view T as ...` override, its default lens is then the name-matched projection over
 * that relation for reads AND writes — an ordinary single-source slot carrying no
 * advertisement — instead of the `anchor ⋈ members` join whose writes fan out per
 * member. Everything these tests assert about a lens write is therefore the DML
 * executor's own behaviour on one table: the relation's CHECK / NOT NULL rules, its
 * defaults, materialized-view maintenance, global assertions, foreign-key checks and
 * actions, conflict clauses, RETURNING and plan invalidation. The fan-out skipped all
 * of it, because nothing wrote the whole table — test 1 keeps that path, and the
 * defect it carries, visible.
 *
 * One group covers the field's single effect on a table that DOES have an override
 * (ticket `feat-sparse-override-may-read-the-whole-row-relation`): an override
 * covering only some logical columns whose `FROM` tables are all the relation
 * deploys, where without the field it is refused as a re-anchor.
 */

import { expect } from 'chai';
import { Database } from '../src/index.js';
import { WholeRowMemberModule } from './util/whole-row-module.js';
import type { Database as DatabaseType } from '../src/core/database.js';
import type { Schema } from '../src/schema/schema.js';
import type { BasisRelationRef, MappingAdvertisement } from '../src/vtab/mapping-advertisement.js';

/** The ticket's basis table: two CHECKs, one nullable column. */
const WHOLE_T = 'create table t (id integer primary key, v integer, w integer null, '
	+ 'constraint v_pos check (v > 0), constraint vw check (w is null or w > v))';
/** The ticket's logical table, mapped name-for-name onto {@link WHOLE_T}. */
const LOGICAL_T = 'table t { id integer primary key, v integer, w integer null }';
/** The per-column members of `t` — one per logical column, the `id` member the anchor. */
const MEMBERS_T = [
	'create table t__col_id (id integer primary key) using wrm',
	'create table t__col_v (id integer primary key, value integer) using wrm',
	'create table t__col_w (id integer primary key, value integer) using wrm',
];

interface DeployOptions {
	/** DDL for the whole table (default {@link WHOLE_T}). */
	readonly whole?: string;
	/** Member table DDL, run after the whole table (default {@link MEMBERS_T}). */
	readonly members?: readonly string[];
	/** Logical schema body (default {@link LOGICAL_T}). */
	readonly logical?: string;
	/** Basis statements run before the whole table — a pragma. */
	readonly first?: readonly string[];
	/** Basis statements run after the whole table, before the members — a view, an assertion, a sibling table. */
	readonly pre?: readonly string[];
	/** Statements run after the deploy — seed rows, a child table. */
	readonly post?: readonly string[];
	/** Body of the `declare lens` block (default empty, so every table takes its default body). */
	readonly lens?: string;
}

/**
 * Registers `mod` as `wrm`, builds the basis, and deploys logical schema `app` over
 * `main` with the lens body {@link DeployOptions.lens} — empty by default, so every
 * logical table takes its default body. A test that expects the deploy itself to fail
 * wraps this in {@link expectThrows}.
 */
async function deploy(db: Database, mod: WholeRowMemberModule, opts: DeployOptions = {}): Promise<void> {
	db.registerModule('wrm', mod);
	for (const sql of opts.first ?? []) await db.exec(sql);
	await db.exec(opts.whole ?? WHOLE_T);
	for (const sql of opts.pre ?? []) await db.exec(sql);
	for (const sql of opts.members ?? MEMBERS_T) await db.exec(sql);
	await db.exec(`declare logical schema app { ${opts.logical ?? LOGICAL_T} }`);
	await db.exec(`declare lens for app over main { ${opts.lens ?? ''} }`);
	await db.exec('apply schema app');
	for (const sql of opts.post ?? []) await db.exec(sql);
}

async function rows(db: Database, sql: string): Promise<Array<Record<string, unknown>>> {
	const out: Array<Record<string, unknown>> = [];
	for await (const r of db.eval(sql)) out.push(r as Record<string, unknown>);
	return out;
}

async function expectThrows(fn: () => Promise<unknown>, matcher: RegExp): Promise<void> {
	let threw = false;
	try {
		await fn();
	} catch (e) {
		threw = true;
		const msg = e instanceof Error ? e.message : String(e);
		expect(msg, `error message should match ${matcher}`).to.match(matcher);
	}
	expect(threw, 'expected the operation to throw').to.be.true;
}

/** Every row of `t`, through whichever relation the caller names. */
function tRows(db: Database, from: string): Promise<Array<Record<string, unknown>>> {
	return rows(db, `select id, v, w from ${from} order by id`);
}

/** The double with `storage.rowRelation` replaced, for the validation table. */
class RebasedModule extends WholeRowMemberModule {
	constructor(readonly rowRelation: BasisRelationRef) { super(); }
	override getMappingAdvertisements(db: DatabaseType, basis: Schema): readonly MappingAdvertisement[] {
		return super.getMappingAdvertisements(db, basis).map(ad =>
			ad.storage ? { ...ad, storage: { ...ad.storage, rowRelation: this.rowRelation } } : ad);
	}
}

/** The double advertising whole table `tw` as the rows of logical table `t`, by an empty-schema reference. */
class RenamedWholeModule extends WholeRowMemberModule {
	override getMappingAdvertisements(db: DatabaseType, basis: Schema): readonly MappingAdvertisement[] {
		return super.getMappingAdvertisements(db, basis).map(ad => ad.storage
			? { ...ad, logicalTable: 't', storage: { ...ad.storage, rowRelation: { schema: '', table: 'tw' } } }
			: ad);
	}
}

describe('lens whole-row relation: the unchanged fan-out', () => {
	it('without the field the lens still reads and writes the members', async () => {
		// Guards the test double AND keeps the defect visible: the member writes land in
		// the whole table with none of its rules firing (`v = -1` violates `v_pos`).
		const db = new Database();
		const mod = new WholeRowMemberModule();
		mod.advertiseRowRelation = false;
		try {
			await deploy(db, mod);
			await db.exec('begin');
			await db.exec('insert into main.t values (1, 10, 20)');
			expect(await tRows(db, 'app.t')).to.deep.equal([{ id: 1, v: 10, w: 20 }]);
			expect(mod.memberScans, 'the member join scans the members').to.not.be.empty;

			await db.exec('insert into app.t (id, v) values (2, -1)');
			expect(mod.memberWrites).to.deep.equal(['t__col_id:insert', 't__col_v:insert']);
			expect(await tRows(db, 'main.t')).to.deep.equal([
				{ id: 1, v: 10, w: 20 },
				{ id: 2, v: -1, w: null },
			]);

			await db.exec('rollback');
			expect(await tRows(db, 'main.t')).to.deep.equal([]);
		} finally {
			await db.close();
		}
	});
});

describe('lens whole-row relation: validation at advertisement resolution', () => {
	const cases: Array<{ label: string; ref: BasisRelationRef; pre?: readonly string[]; message: RegExp }> = [
		{
			label: 'a table that does not exist',
			ref: { schema: 'main', table: 'nope' },
			message: /rowRelation references basis relation 'main\.nope', which does not exist/,
		},
		{
			label: 'a member of the decomposition',
			ref: { schema: 'main', table: 't__col_v' },
			message: /is also member 't__col_v'/,
		},
		{
			label: 'a materialized view over the whole table',
			ref: { schema: 'main', table: 'mv_t' },
			pre: ['create materialized view mv_t as select id, v, w from t'],
			message: /must be an ordinary writable table/,
		},
		{
			label: 'a table missing a mapped column',
			ref: { schema: 'main', table: 'other' },
			pre: ['create table other (id integer primary key)'],
			message: /has no column 'v'/,
		},
	];

	for (const { label, ref, pre, message } of cases) {
		it(`rejects ${label}`, async () => {
			const db = new Database();
			try {
				await expectThrows(
					() => deploy(db, new RebasedModule(ref), { pre }),
					/advertisement for logical table 'app\.t' is invalid/,
				);
				// The same aggregated error carries the sited reason.
				await expectThrows(() => db.exec('apply schema app'), message);
				// Thrown before any catalog change: no slot was registered.
				expect(db.schemaManager.getSchema('app')?.getLensSlot('t')).to.be.undefined;
			} finally {
				await db.close();
			}
		});
	}
});

describe('lens whole-row relation: the lens addresses the whole table', () => {
	it('reads and writes the relation, touching no member', async () => {
		const db = new Database();
		const mod = new WholeRowMemberModule();
		try {
			await deploy(db, mod);
			await db.exec('insert into app.t (id, v) values (1, 10)');
			expect(await tRows(db, 'app.t')).to.deep.equal([{ id: 1, v: 10, w: null }]);
			expect(mod.memberScans, 'no member is read').to.deep.equal([]);
			expect(mod.memberWrites, 'no member is written').to.deep.equal([]);

			const lens = await rows(db, "select * from quereus_effective_lens('app', 't')");
			expect(lens.map(r => r.effective_sql)).to.deep.equal(Array(3).fill('select id, v, w from main.t'));
			// An ordinary single-source slot: there is no member to attribute a column to.
			expect(lens.map(r => r.advertisement_anchor)).to.deep.equal([null, null, null]);
			expect(lens.map(r => r.advertised_member)).to.deep.equal([null, null, null]);
			expect(lens.map(r => r.source)).to.deep.equal(['default', 'default', 'default']);
		} finally {
			await db.close();
		}
	});

	it('addresses the relation the advertisement names, not the logical namesake', async () => {
		// Two shapes nothing else pins: the relation need not be the logical table's
		// namesake, and an empty `schema` on the reference means the basis schema. A
		// same-shaped `main.t` exists, so a body found by the logical table's own name
		// would read and write THAT and every other test here would still pass.
		const db = new Database();
		try {
			await deploy(db, new RenamedWholeModule(), {
				whole: 'create table tw (id integer primary key, v integer, w integer null, constraint v_pos check (v > 0))',
				pre: ['create table t (id integer primary key, v integer, w integer null)'],
				members: [
					'create table tw__col_id (id integer primary key) using wrm',
					'create table tw__col_v (id integer primary key, value integer) using wrm',
					'create table tw__col_w (id integer primary key, value integer) using wrm',
				],
			});
			const lens = await rows(db, "select * from quereus_effective_lens('app', 't')");
			expect(lens.map(r => r.effective_sql)).to.deep.equal(Array(3).fill('select id, v, w from main.tw'));

			await db.exec('insert into app.t (id, v) values (1, 10)');
			expect(await tRows(db, 'main.tw')).to.deep.equal([{ id: 1, v: 10, w: null }]);
			expect(await tRows(db, 'main.t'), 'the namesake is untouched').to.deep.equal([]);
			await expectThrows(
				() => db.exec('insert into app.t (id, v) values (2, -1)'),
				/CHECK constraint failed: v_pos/,
			);
		} finally {
			await db.close();
		}
	});

	it('refuses a write the whole table CHECK rules reject', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule());
			await expectThrows(
				() => db.exec('insert into app.t (id, v) values (1, -1)'),
				/CHECK constraint failed: v_pos/,
			);
			await expectThrows(
				() => db.exec('insert into app.t (id, v, w) values (2, 5, 1)'),
				/CHECK constraint failed: vw/,
			);
			await db.exec('insert into app.t (id, v, w) values (2, 5, 9)');
			await expectThrows(
				() => db.exec('update app.t set v = -1 where id = 2'),
				/CHECK constraint failed: v_pos/,
			);
			expect(await tRows(db, 'main.t')).to.deep.equal([{ id: 2, v: 5, w: 9 }]);
		} finally {
			await db.close();
		}
	});

	it('refuses a write the whole table NOT NULL rules reject', async () => {
		// The logical column is nullable, so the lens admits the omission; the relation's
		// own NOT NULL is what refuses it — the fan-out left `v` null instead.
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				whole: 'create table t (id integer primary key, v integer, w integer null)',
				logical: 'table t { id integer primary key, v integer null, w integer null }',
			});
			await expectThrows(() => db.exec('insert into app.t (id) values (1)'), /NOT NULL constraint failed: t\.v/);
		} finally {
			await db.close();
		}
	});

	it('takes the relation declared default for a column the statement omits', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				whole: 'create table t (id integer primary key, v integer default 7, w integer null)',
			});
			await db.exec('insert into app.t (id) values (1)');
			expect(await tRows(db, 'main.t')).to.deep.equal([{ id: 1, v: 7, w: null }]);
			// An update keeps the stored value of a column it does not assign.
			await db.exec('update app.t set w = 9 where id = 1');
			expect(await tRows(db, 'main.t')).to.deep.equal([{ id: 1, v: 7, w: 9 }]);
		} finally {
			await db.close();
		}
	});
});

describe('lens whole-row relation: the whole table post-write pipeline runs', () => {
	it('maintains a materialized view over the whole table', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				pre: ['create materialized view mv as select id, v from t'],
			});
			await db.exec('insert into app.t (id, v) values (1, 10), (2, 20)');
			await db.exec('update app.t set v = 21 where id = 2');
			await db.exec('delete from app.t where id = 1');
			expect(await rows(db, 'select id, v from mv order by id')).to.deep.equal([{ id: 2, v: 21 }]);
		} finally {
			await db.close();
		}
	});

	it('checks a global assertion over the whole table', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				pre: ['create assertion no_bad check (not exists (select 1 from t where v = 666))'],
			});
			await expectThrows(
				() => db.exec('insert into app.t (id, v) values (3, 666)'),
				/Integrity assertion failed: no_bad/,
			);
		} finally {
			await db.close();
		}
	});

	it('runs a basis foreign key on-delete cascade', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				first: ['pragma foreign_keys = true'],
				post: [
					'create table c (id integer primary key, tid integer references t(id) on delete cascade)',
					'insert into main.t values (1, 1, null), (2, 2, null)',
					'insert into main.c values (10, 1), (20, 2)',
				],
			});
			await db.exec('delete from app.t where id = 1');
			expect(await rows(db, 'select id, tid from main.c order by id')).to.deep.equal([{ id: 20, tid: 2 }]);
		} finally {
			await db.close();
		}
	});

	it('reaches a prepared lens write with a constraint added after it was prepared', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule());
			const stmt = await db.prepare('insert into app.t (id, v) values (?, ?)');
			try {
				await stmt.run([1, 50]);
				await db.exec('alter table main.t add constraint v_small check (v < 100)');
				await expectThrows(() => stmt.run([2, 500]), /CHECK constraint failed: v_small/);
			} finally {
				await stmt.finalize();
			}
		} finally {
			await db.close();
		}
	});
});

describe('lens whole-row relation: conflict clauses, upsert and RETURNING', () => {
	it('acts on the logical row, as a direct write to the relation does', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				whole: 'create table t (id integer primary key, v integer, w integer null)',
				post: ['insert into main.t values (1, 10, 20)'],
			});
			await db.exec('insert or ignore into app.t (id, v) values (1, 99), (2, 5)');
			expect(await tRows(db, 'app.t')).to.deep.equal([
				{ id: 1, v: 10, w: 20 },
				{ id: 2, v: 5, w: null },
			]);

			await db.exec('insert or replace into app.t (id, v) values (1, 11)');
			expect(await tRows(db, 'app.t')).to.deep.equal([
				{ id: 1, v: 11, w: null },
				{ id: 2, v: 5, w: null },
			]);

			await db.exec('insert into app.t (id, v) values (2, 7) on conflict (id) do update set v = excluded.v');
			expect(await rows(db, 'select id, v, w from app.t where id = 2')).to.deep.equal([{ id: 2, v: 7, w: null }]);

			expect(await rows(db, 'insert into app.t (id, v) values (3, 8) returning id, v, w'))
				.to.deep.equal([{ id: 3, v: 8, w: null }]);
		} finally {
			await db.close();
		}
	});

	it('resolves singleton conflict clauses as the direct write does', async () => {
		// The `primary key ()` oracle of `bug-decomposition-conflict-clause-orphans-member-rows`
		// § Second arm: through this lens every case gives the direct-basis result, because
		// the lens write IS the direct basis write.
		const cases: Array<{ seed?: string; stmt: string; expected: Record<string, unknown> }> = [
			{ seed: "(1, 'a')", stmt: "insert or replace into app.s values (2, 'b')", expected: { a: 2, b: 'b' } },
			{ seed: "(1, 'a')", stmt: 'insert or replace into app.s values (2, null)', expected: { a: 2, b: null } },
			{ seed: "(1, 'a')", stmt: 'insert or replace into app.s (a) values (3)', expected: { a: 3, b: null } },
			{ stmt: "insert or replace into app.s values (1, 'a'), (2, null)", expected: { a: 2, b: null } },
			{ seed: "(1, 'a')", stmt: "insert or ignore into app.s values (2, 'b')", expected: { a: 1, b: 'a' } },
			{ stmt: "insert or ignore into app.s values (1, null), (2, 'b')", expected: { a: 1, b: null } },
			{ seed: "(1, 'a')", stmt: "insert into app.s values (3, 'c') on conflict do nothing", expected: { a: 1, b: 'a' } },
			{ seed: "(1, 'a')", stmt: "insert into app.s values (3, 'c') on conflict do update set b = excluded.b", expected: { a: 1, b: 'c' } },
		];

		for (const { seed, stmt, expected } of cases) {
			const db = new Database();
			try {
				await deploy(db, new WholeRowMemberModule(), {
					whole: 'create table s (a integer, b text null, primary key ())',
					members: [
						'create table s__col_a (value integer, primary key ()) using wrm',
						'create table s__col_b (value text, primary key ()) using wrm',
					],
					logical: 'table s { a integer, b text null, primary key () }',
					post: seed ? [`insert into main.s values ${seed}`] : [],
				});
				await db.exec(stmt);
				expect(await rows(db, 'select a, b from main.s'), `${seed ?? '(empty)'} | ${stmt}`)
					.to.deep.equal([expected]);
			} finally {
				await db.close();
			}
		}
	});
});

describe('lens whole-row relation: logical rules and logical foreign keys', () => {
	it('enforces a logical CHECK on the relation write', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				whole: 'create table t (id integer primary key, v integer, w integer null)',
				logical: 'table t { id integer primary key, v integer, w integer null, constraint lv check (v < 1000) }',
			});
			await expectThrows(
				() => db.exec('insert into app.t (id, v) values (1, 5000)'),
				/CHECK constraint failed: lens:lv/,
			);
		} finally {
			await db.close();
		}
	});

	const fkCases: Array<{
		action: string;
		expectDelete?: RegExp;
		child: Array<Record<string, unknown>>;
		parent: readonly number[];
	}> = [
		{ action: 'cascade', child: [{ id: 20, tid: 2 }], parent: [2] },
		{ action: 'set null', child: [{ id: 10, tid: null }, { id: 20, tid: 2 }], parent: [2] },
		{
			action: 'restrict',
			expectDelete: /FOREIGN KEY constraint failed: DELETE on 't' violates RESTRICT/,
			child: [{ id: 10, tid: 1 }, { id: 20, tid: 2 }],
			parent: [1, 2],
		},
	];

	for (const { action, expectDelete, child, parent } of fkCases) {
		it(`runs a logical foreign key on delete ${action}`, async () => {
			const db = new Database();
			try {
				await deploy(db, new WholeRowMemberModule(), {
					whole: 'create table t (id integer primary key, v integer, w integer null)',
					pre: ['create table c (id integer primary key, tid integer null)'],
					logical: 'table t { id integer primary key, v integer, w integer null } '
						+ `table c { id integer primary key, tid integer null, constraint fk_t foreign key (tid) references t(id) on delete ${action} }`,
					post: [
						'insert into main.t values (1, 1, null), (2, 2, null)',
						'insert into main.c values (10, 1), (20, 2)',
					],
				});
				if (expectDelete) {
					await expectThrows(() => db.exec('delete from app.t where id = 1'), expectDelete);
				} else {
					await db.exec('delete from app.t where id = 1');
				}
				expect(await rows(db, 'select id, tid from main.c order by id')).to.deep.equal(child);
				expect(await rows(db, 'select id from main.t order by id')).to.deep.equal(parent.map(id => ({ id })));
			} finally {
				await db.close();
			}
		});
	}
});

describe('lens whole-row relation: a sparse override over the relation', () => {
	const WHOLE_LW = 'create table t (id integer primary key, v integer, w integer null)';
	const LOGICAL_LW = 'table t { id integer primary key, v integer, w integer null, constraint lw check (w < 1000) }';

	it('refuses a sparse override that joins the relation to a member', async () => {
		// The one branch of the new condition no other case reaches: the field is set, but
		// not every introspectable source is the relation. An implementation that asked
		// "is SOME source the relation" would accept this.
		const db = new Database();
		try {
			await expectThrows(
				() => deploy(db, new WholeRowMemberModule(), {
					whole: WHOLE_LW,
					logical: LOGICAL_LW,
					lens: 'view t as select r.id, r.v from main.t r join main.t__col_w m on m.id = r.id',
				}),
				/references basis relation 'main\.t', which is not part of the advertised decomposition/,
			);
		} finally {
			await db.close();
		}
	});

	it('deploys a sparse override over the relation, gap-fills from it, and enforces the logical rule', async () => {
		const db = new Database();
		try {
			await deploy(db, new WholeRowMemberModule(), {
				whole: WHOLE_LW,
				logical: LOGICAL_LW,
				lens: 'view t as select id, v from main.t',
				post: ['insert into main.t values (1, 10, 20)'],
			});

			expect(await rows(db, "select logical_column, source from quereus_effective_lens('app', 't') order by logical_column"))
				.to.deep.equal([
					{ logical_column: 'id', source: 'override' },
					{ logical_column: 'v', source: 'override' },
					{ logical_column: 'w', source: 'default' },
				]);
			expect(await tRows(db, 'app.t')).to.deep.equal([{ id: 1, v: 10, w: 20 }]);

			await expectThrows(
				() => db.exec('insert into app.t (id, v, w) values (2, 1, 5000)'),
				/CHECK constraint failed: lens:lw/,
			);
		} finally {
			await db.close();
		}
	});
});

describe('lens whole-row relation: deploy parity with a table stored whole', () => {
	it('refuses a logical NOT NULL column over a nullable column of the relation', async () => {
		// The member join only warned (an optional member's column is nullable by
		// construction); the relation is proved like any name-matched basis table, so the
		// mismatch is an error — the price of addressing the table whole.
		const strict: DeployOptions = { logical: 'table t { id integer primary key, v integer, w integer }' };
		const db = new Database();
		try {
			await expectThrows(() => deploy(db, new WholeRowMemberModule(), strict), /lens\.nullability-mismatch/);
		} finally {
			await db.close();
		}

		const fanout = new Database();
		const mod = new WholeRowMemberModule();
		mod.advertiseRowRelation = false;
		try {
			await deploy(fanout, mod, strict);
			expect(fanout.schemaManager.getSchema('app')?.getLensSlot('t')).to.not.be.undefined;
		} finally {
			await fanout.close();
		}
	});
});
