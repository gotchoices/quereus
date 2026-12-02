/**
 * A prepared statement announces a type for every result column
 * (`Statement.getColumnDefs()` / `getColumnType()`), and an embedder switching
 * on that announcement must land in the branch the column's VALUES inhabit.
 * These assertions pin the announcement for every computed-column shape the
 * ticket `4-remaining-scalar-result-types-and-repr-net` reconciled, so a
 * regression fails here as a plain type assertion — not only as a
 * representation violation under `QUEREUS_REPR_STRICT=1` (see the seam comment in
 * `Statement._iterateWithSignal`).
 */

import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import { INTEGER_TYPE, REAL_TYPE } from '../src/types/builtin-types.js';
import { BUILTIN_FUNCTIONS } from '../src/func/builtins/index.js';
import { isScalarFunctionSchema } from '../src/schema/function.js';

describe('Announced result-column types match produced values', () => {
	let db: Database;

	beforeEach(async () => {
		db = new Database();
		await db.exec('PRAGMA default_vtab_module=memory');
		await db.exec('create table t (id integer primary key, i integer null, r real null, s text null)');
	});

	afterEach(async () => {
		await db.close();
	});

	async function announcedType(sql: string): Promise<string> {
		const stmt = db.prepare(sql);
		try {
			return stmt.getColumnDefs()[0].type.logicalType.name;
		} finally {
			await stmt.finalize();
		}
	}

	async function announcedNullable(sql: string): Promise<boolean> {
		const stmt = db.prepare(sql);
		try {
			return stmt.getColumnDefs()[0].type.nullable;
		} finally {
			await stmt.finalize();
		}
	}

	describe('literals (one value⇒type mapping)', () => {
		it('announces INTEGER for an integral number literal', async () => {
			expect(await announcedType('select 1 as v')).to.equal('INTEGER');
		});

		it('announces REAL for a fractional literal', async () => {
			expect(await announcedType('select 1.5 as v')).to.equal('REAL');
		});

		it('announces INTEGER for bigint-literal arithmetic (bigint + integral number)', async () => {
			expect(await announcedType('select 9007199254740993 + 1 as v')).to.equal('INTEGER');
		});

		// The split is `Number.isSafeInteger`, not `Number.isInteger`: a whole double
		// past 2^53 inhabits REAL's value space, not INTEGER's.
		it('announces REAL for a whole literal past the safe-integer range', async () => {
			expect(await announcedType('select 1e308 as v')).to.equal('REAL');
		});
	});

	describe('arithmetic promotion', () => {
		it('announces NUMERIC for INTEGER / INTEGER (real division on the number path)', async () => {
			expect(await announcedType('select 1/2 as v')).to.equal('NUMERIC');
		});

		it('announces INTEGER for INTEGER + INTEGER', async () => {
			expect(await announcedType('select 1 + 2 as v')).to.equal('INTEGER');
		});

		it('announces NUMERIC when either operand is NUMERIC', async () => {
			expect(await announcedType('select (1/2) + 1 as v')).to.equal('NUMERIC');
		});
	});

	describe('unary minus/plus', () => {
		it('announces ANY over a non-numeric operand (value-sniffed per row)', async () => {
			expect(await announcedType(`select -'42' as v`)).to.equal('ANY');
			expect(await announcedType(`select +'42' as v`)).to.equal('ANY');
		});

		it('preserves a numeric operand type', async () => {
			expect(await announcedType('select -i as v from t')).to.equal('INTEGER');
		});

		// TIMESPAN is the one non-numeric operand `-` stays closed over — the planner
		// and `runtime/emit/unary.ts` select that arm off the same type check.
		it('preserves a TIMESPAN operand type', async () => {
			expect(await announcedType(`select -cast('P1D' as timespan) as v`)).to.equal('TIMESPAN');
		});
	});

	describe('aggregates', () => {
		it('announces NUMERIC for sum() — its result inhabits number | bigint', async () => {
			expect(await announcedType('select sum(i) as v from t')).to.equal('NUMERIC');
			// Not narrowed by a REAL argument either: the exact/approx split routes
			// per VALUE, so a REAL column of safe integers can still finalize a bigint.
			expect(await announcedType('select sum(r) as v from t')).to.equal('NUMERIC');
		});

		it('announces REAL for avg() and total(), which always return a number', async () => {
			expect(await announcedType('select avg(i) as v from t')).to.equal('REAL');
			expect(await announcedType('select total(i) as v from t')).to.equal('REAL');
		});

		describe('over a quantity type', () => {
			// ARTLEN is a REAL-stored quantity, ARTCENTS an INTEGER-stored one.
			beforeEach(async () => {
				db.registerType('ARTLEN', { ...REAL_TYPE, name: 'ARTLEN', isQuantity: true });
				db.registerType('ARTCENTS', { ...INTEGER_TYPE, name: 'ARTCENTS', isQuantity: true });
				await db.exec('create table q (id integer primary key, len artlen null, c artcents null)');
			});

			const cases: ReadonlyArray<readonly [call: string, typeName: string, nullable: boolean]> = [
				['sum(len)', 'ARTLEN', true],
				['sum(c)', 'ARTCENTS', true],
				['avg(len)', 'ARTLEN', true],
				// An average of whole cents is not whole.
				['avg(c)', 'REAL', true],
				['total(len)', 'ARTLEN', false],
				// total always adds in floating point.
				['total(c)', 'REAL', false],
			];

			it('keeps the quantity where its stored form admits the result', async () => {
				for (const [call, typeName, nullable] of cases) {
					const sql = `select ${call} as v from q`;
					expect(await announcedType(sql), call).to.equal(typeName);
					expect(await announcedNullable(sql), call).to.equal(nullable);
				}
			});

			it('finalizes a REAL-stored quantity sum past 2^53 as a number', async () => {
				// Both rows are whole, so sum accumulates exactly and would finalize a bigint.
				await db.exec('insert into q (id, len) values (1, 9007199254740991), (2, 2)');
				for (const sql of ['select sum(len) as v from q', 'select sum(len) over () as v from q']) {
					expect(await announcedType(sql), sql).to.equal('ARTLEN');
					for await (const row of db.eval(sql)) {
						expect(typeof row.v, sql).to.equal('number');
						expect(row.v, sql).to.equal(9007199254740992);
					}
				}
			});
		});
	});

	describe('CASE (set-op merge across arms)', () => {
		it('announces the arm type when all arms share it', async () => {
			expect(await announcedType(`select case when i > 0 then 'a' else 'b' end as v from t`)).to.equal('TEXT');
		});

		it('announces NUMERIC for differing builtin-numeric arms', async () => {
			expect(await announcedType('select case when i > 0 then 1 else 2.5 end as v from t')).to.equal('NUMERIC');
		});

		it('announces ANY for irreconcilable arms (the old rule said TEXT and produced a number)', async () => {
			expect(await announcedType(`select case when 0 then 'x' else 300 end as v`)).to.equal('ANY');
		});
	});

	describe('polymorphic builtins (same merge)', () => {
		it('announces ANY for coalesce over mixed categories', async () => {
			expect(await announcedType('select coalesce(i, s) as v from t')).to.equal('ANY');
		});

		it('announces NUMERIC for coalesce over mixed numerics', async () => {
			expect(await announcedType('select coalesce(i, r) as v from t')).to.equal('NUMERIC');
		});

		// greatest/least return an argument verbatim, so the same merge covers them.
		it('announces ANY for greatest over mixed categories', async () => {
			expect(await announcedType('select greatest(i, s) as v from t')).to.equal('ANY');
		});

		// The merge's NULL rule is what keeps a NULL argument from widening the group:
		// the only value it can win with is NULL, which `nullable` already admits.
		it('keeps the valued argument type when another argument is NULL-typed', async () => {
			expect(await announcedType('select least(i, null) as v from t')).to.equal('INTEGER');
		});
	});

	describe('window navigation defaults', () => {
		it('folds a differing LAG default into the announced type', async () => {
			expect(await announcedType('select lag(s, 1, 5) over (order by id) as v from t')).to.equal('ANY');
		});

		it('keeps the value type when the default agrees with it', async () => {
			expect(await announcedType(`select lag(s, 1, 'x') over (order by id) as v from t`)).to.equal('TEXT');
		});

		it('ignores the offset argument, which never surfaces in the result', async () => {
			expect(await announcedType('select lag(s, 1) over (order by id) as v from t')).to.equal('TEXT');
		});
	});

	describe('VALUES (merge across rows, not first-row typing)', () => {
		it('announces NUMERIC for a column mixing integral and fractional rows', async () => {
			expect(await announcedType('select v from (values (1), (1.5)) as x(v)')).to.equal('NUMERIC');
		});

		it('announces ANY for a column mixing categories', async () => {
			expect(await announcedType(`select v from (values (1), ('a')) as x(v)`)).to.equal('ANY');
		});
	});

	describe('parameters', () => {
		it('announces ANY for a ? with no binding at plan time (TEXT was an arbitrary guess)', async () => {
			expect(await announcedType('select ? as v')).to.equal('ANY');
		});
	});

	describe('pragma', () => {
		// A pragma value surfaces in its natural form — a boolean for an on/off
		// option, text for a name-valued one — and is not converted on the way out.
		it('announces ANY for the pragma value column', async () => {
			const stmt = db.prepare('pragma default_vtab_module');
			try {
				const defs = stmt.getColumnDefs();
				expect(defs.map(d => d.type.logicalType.name)).to.deep.equal(['TEXT', 'ANY']);
			} finally {
				await stmt.finalize();
			}
		});
	});

	describe('table-valued functions', () => {
		it('announces ANY for json_each key/value/atom, which carry raw JSON scalars', async () => {
			const stmt = db.prepare(`select key, value, atom from json_each('[1, true, "x"]')`);
			try {
				const defs = stmt.getColumnDefs();
				expect(defs[0].type.logicalType.name).to.equal('ANY');
				expect(defs[1].type.logicalType.name).to.equal('ANY');
				expect(defs[2].type.logicalType.name).to.equal('ANY');
			} finally {
				await stmt.finalize();
			}
		});
	});

	describe('announced nullability (arithmetic can null on non-null operands)', () => {
		it('announces nullable for division — 1/0 produces null', async () => {
			expect(await announcedNullable('select 1/0 as v')).to.equal(true);
		});

		it('announces nullable for REAL addition — overflow to Infinity produces null', async () => {
			expect(await announcedNullable('select 1e308 + 1e308 as v')).to.equal(true);
		});

		it('keeps INTEGER + INTEGER non-nullable over non-null operands (no non-finite path)', async () => {
			expect(await announcedNullable('select 1 + 2 as v')).to.equal(false);
		});
	});

	describe('announced nullability of a string builtin over a non-text argument', () => {
		// The planner casts a declared text argument BEFORE inferring the return type, so
		// inference sees a non-null TEXT argument rather than one it would refuse.
		it('announces non-null for upper() over a non-null integer column', async () => {
			expect(await announcedNullable('select upper(id) as v from t')).to.equal(false);
		});
	});

	describe('announced nullability of a scalar subquery (NULL when it finds no row)', () => {
		it('announces non-null only when the subquery always yields a row', async () => {
			// An ungrouped aggregate yields exactly one row, even over an empty input.
			expect(await announcedNullable('select (select count(*) from t) as v')).to.equal(false);
			// A grouped aggregate yields no row over an empty input.
			expect(await announcedNullable('select (select count(*) from t group by i) as v')).to.equal(true);
			// HAVING filters the one ungrouped row away.
			expect(await announcedNullable('select (select count(*) from t having count(*) > 5) as v')).to.equal(true);
			// `id` is NOT NULL, but the filter may leave no row.
			expect(await announcedNullable('select (select id from t where i = 1) as v')).to.equal(true);
		});
	});

	// A column reference takes its type from the FROM source it names, where the column can
	// be NOT NULL; above an outer join it is NULL on every unmatched row. A bare `select b.x`
	// was already right (the projection re-reads the join's attributes); every expression,
	// GROUP BY key and derived-table column over it announced NOT NULL.
	describe('announced nullability above an outer join (the padded side is NULL on unmatched rows)', () => {
		beforeEach(async () => {
			await db.exec('create table a (id integer primary key)');
			await db.exec('create table b (id integer primary key, x integer)');
			await db.exec('create table c (id integer primary key, z integer)');
			await db.exec('insert into a values (1), (2)');
			await db.exec('insert into b values (1, 10)');
			await db.exec('insert into c values (1, 100)');
		});

		function overColumn(col: string, from: string): string[] {
			return [
				`select ${col} + 1 as v from ${from}`,
				`select case when ${col} > 0 then ${col} else ${col} end as v from ${from}`,
				`select ${col} collate nocase as v from ${from}`,
				`select ${col} as v from ${from} group by ${col}`,
			];
		}

		it('announces nullable for every expression over a padded column, and only those', async () => {
			const padded = [
				...overColumn('b.x', 'a left join b on b.id = a.id'),
				...overColumn('x', 'a left join b on b.id = a.id'),
				...overColumn('b.x', 'a left join b using (id)'),
				...overColumn('a.id', 'a right join b on b.id = a.id'),
				...overColumn('a.id', 'a full join b on b.id = a.id'),
				...overColumn('b.x', 'a full join b on b.id = a.id'),
				// Nested: a padded join as input to another join (padded again, for the last), and
				// a padded side that is a derived table over a join.
				...overColumn('b.x', 'a left join b on b.id = a.id join c on c.id = a.id'),
				...overColumn('b.x', 'a left join b on b.id = a.id right join c on c.id = a.id'),
				...overColumn('s.z', 'a left join (select b.id, c.z from b join c on c.id = b.id) s on s.id = a.id'),
				`select (select b.x + 1) as v from a left join b on b.id = a.id`,
			];
			for (const sql of padded) expect(await announcedNullable(sql), sql).to.equal(true);

			const preserved = [
				...overColumn('a.id', 'a left join b on b.id = a.id'),
				...overColumn('b.x', 'a right join b on b.id = a.id'),
				...overColumn('b.x', 'a join b on b.id = a.id'),
			];
			for (const sql of preserved) expect(await announcedNullable(sql), sql).to.equal(false);
		});

		it('lets a derived table keep and find the NULLs of a padded column', async () => {
			await db.exec('create materialized view mv as select a.id, b.x + 1 as y from a left join b on b.id = a.id');
			const nullIds: unknown[] = [];
			for await (const row of db.eval('select id from mv where y is null')) nullIds.push(row.id);
			expect(nullIds).to.deep.equal([2]);

			await db.exec('create table m_ok (id integer primary key, y integer null) maintained as select a.id, b.x + 1 as y from a left join b on b.id = a.id');
			let refused: unknown;
			try {
				await db.exec('create table m_bad (id integer primary key, y integer) maintained as select a.id, b.x + 1 as y from a left join b on b.id = a.id');
			} catch (e) {
				refused = e;
			}
			expect(String(refused)).to.match(/body derives nullable/);
		});
	});

	describe('numeric builtins over a stored ±Infinity', () => {
		// A REAL value can be ±Infinity (`1e999` is a REAL literal), so a function that
		// preserves its argument's type must pass it through, not null it under a
		// non-null announcement.
		it('announce non-null and yield a value', async () => {
			await db.exec('create table inf (id integer primary key, x real not null)');
			await db.exec('insert into inf values (1, 1e999), (2, -1e999)');
			for (const fn of ['abs(x)', 'floor(x)', 'ceil(x)', 'round(x)']) {
				const sql = `select ${fn} as v from inf`;
				expect(await announcedNullable(sql), sql).to.equal(false);
				for await (const row of db.eval(sql)) expect(row.v, sql).to.not.equal(null);
			}
		});
	});

	// Generated from the registry so a builtin added later is covered without editing
	// this test. Covers the NULL-argument half of "announced non-null ⇒ never NULL"; a
	// non-null argument the implementation refuses is left to the statement-egress check.
	describe('scalar builtins over NULL arguments', () => {
		async function yieldsNull(sql: string): Promise<boolean> {
			try {
				for await (const row of db.eval(sql)) {
					if (row.v === null) return true;
				}
			} catch {
				// An error is not a NULL result (mutation_ordinal() outside a mutation).
				return false;
			}
			return false;
		}

		/** Whether `sql` prepares, and if so whether it announces its column nullable. */
		function prepareNullable(sql: string): boolean | 'rejected' {
			let stmt;
			try {
				stmt = db.prepare(sql);
				return stmt.getColumnDefs()[0].type.nullable;
			} catch {
				return 'rejected';
			} finally {
				void stmt?.finalize();
			}
		}

		it('never yield NULL where they announce non-null', async () => {
			const violations: string[] = [];
			for (const schema of BUILTIN_FUNCTIONS.filter(isScalarFunctionSchema)) {
				// Variadic: try a few arities, skipping those the function rejects at prepare.
				const variadic = schema.numArgs < 0;
				const arities = variadic ? [1, 2, 3] : [schema.numArgs];
				for (const arity of arities) {
					const sql = `select ${schema.name}(${Array(arity).fill('null').join(', ')}) as v`;
					const nullable = prepareNullable(sql);
					if (nullable === 'rejected') {
						if (!variadic) violations.push(`${sql}: does not prepare`);
						continue;
					}
					if (!nullable && await yieldsNull(sql)) violations.push(`${sql}: announced non-null, yielded NULL`);
				}
			}
			expect(violations).to.deep.equal([]);
		});
	});
});
