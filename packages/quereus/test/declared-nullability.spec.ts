/**
 * A column declared NOT NULL on a module whose stored rows may break that declaration
 * (`permitsGrandfatheredNotNullViolators`) reads nullable but keeps the declaration as
 * `ScalarType.declaredNotNull`. These assertions pin where that state survives (pass-through,
 * the preserved side of an outer join, merges whose every input declares NOT NULL, expressions
 * that can be NULL only through an unverified operand) and where it is dropped (null supply by
 * the query's structure, a nullable merge input, an expression that can be NULL regardless).
 * See docs/types-inference.md § Declared and verified nullability.
 */

import { expect } from 'chai';
import { Database } from '../src/index.js';
import { MemoryTableModule } from '../src/vtab/memory/module.js';
import type { ModuleCapabilities } from '../src/vtab/capabilities.js';
import { createScalarFunction } from '../src/func/registration.js';
import { TEXT_TYPE } from '../src/types/builtin-types.js';
import type { ScalarType } from '../src/common/datatype.js';

class GrandfatheringMemoryModule extends MemoryTableModule {
	override getCapabilities(): ModuleCapabilities {
		return { ...super.getCapabilities(), permitsGrandfatheredNotNullViolators: true };
	}
}

/** `[sql, column index, expected nullable, expected declaredNotNull]` */
type Row = readonly [string, number, boolean, boolean | undefined];

/** Pass-through shapes over table `${t}`, each reading its column `v` (declared NOT NULL). */
function passThrough(t: string): string[] {
	return [
		`select v from ${t}`,
		`select v from ${t}_view`,
		`with c as (select v from ${t}) select v from c`,
		`select s.v from (select v from ${t}) s`,
		`select v from ${t} where id > 0`,
		`select v from ${t} order by v`,
		`select v from ${t} limit 5`,
		`select distinct v from ${t}`,
		`select v collate nocase from ${t}`,
	];
}

/**
 * `[expression, its announced nullable and declaredNotNull over flagged, its nullable over plain]`.
 * `v`, `w` (text) and `i`, `j` (integer) are declared NOT NULL; `n` is declared nullable.
 */
const expressions: readonly (readonly [string, readonly [boolean, boolean | undefined], boolean])[] = [
	[`v || 'x'`, [true, true], false],
	['i + j', [true, true], false],
	['-i', [true, true], false],
	['i between 1 and j', [true, true], false],
	['coalesce(v, w)', [true, true], false],
	[`coalesce(v, 'x')`, [false, undefined], false],
	[`nullif(v, '')`, [true, undefined], true],
	['case when id > 0 then v end', [true, undefined], true],
	['case when id > 0 then v else w end', [true, true], false],
	['cast(i as text)', [true, true], false],
	['cast(v as integer)', [true, undefined], true],
	['i / j', [true, undefined], true],
	['v is null', [false, undefined], false],
	['v || n', [true, undefined], true],
	['upper(v || w)', [true, true], false],
	['min(v)', [true, undefined], true],
];

describe('Declared-but-unverified NOT NULL in announced column types', () => {
	let db: Database;

	before(async () => {
		db = new Database();
		db.registerModule('grandfathering', new GrandfatheringMemoryModule());
		const columns = 'id integer primary key, v text not null, n text null, w text not null, i integer not null, j integer not null';
		await db.exec(`create table flagged (${columns}) using grandfathering`);
		await db.exec(`create table plain (${columns}) using memory`);
		await db.exec(`create view flagged_view as select v from flagged`);
		await db.exec(`create view plain_view as select v from plain`);
		// A plugin type claiming the state, through the registered type and through inference.
		const claimed: ScalarType = { typeClass: 'scalar', logicalType: TEXT_TYPE, nullable: true, declaredNotNull: true };
		db.registerFunction(createScalarFunction({ name: 'claims_declared', numArgs: 0, returnType: claimed }, () => 'x'));
		db.registerFunction(createScalarFunction({ name: 'infers_declared', numArgs: 1, inferReturnType: () => claimed }, v => v));
	});

	after(async () => {
		await db.close();
	});

	async function announced([sql, column]: Row): Promise<[boolean, boolean | undefined]> {
		const stmt = db.prepare(sql);
		try {
			const type = stmt.getColumnDefs()[column].type;
			return [type.nullable, type.declaredNotNull];
		} finally {
			await stmt.finalize();
		}
	}

	async function expectAnnounced(rows: readonly Row[]): Promise<void> {
		const actual = await Promise.all(rows.map(async row => [row[0], ...await announced(row)]));
		expect(actual).to.deep.equal(rows.map(([sql, , nullable, declared]) => [sql, nullable, declared]));
	}

	it('pass-through keeps the declared state', async () => {
		await expectAnnounced(passThrough('flagged').map(sql => [sql, 0, true, true]));
	});

	it('a native module never produces the state', async () => {
		await expectAnnounced(passThrough('plain').map(sql => [sql, 0, false, undefined]));
	});

	it('the padded side of an outer join is plainly nullable; the preserved side keeps the state', async () => {
		await expectAnnounced([
			['select f.v from plain p left join flagged f on f.id = p.id', 0, true, undefined],
			['select * from plain p left join flagged f on f.id = p.id', 7, true, undefined],
			['select f.v from flagged f left join plain p on p.id = f.id', 0, true, true],
		]);
	});

	it('union all declares NOT NULL only when every input does', async () => {
		await expectAnnounced([
			['select v from flagged union all select v from flagged', 0, true, true],
			['select v from flagged union all select v from plain', 0, true, true],
			['select v from plain union all select v from flagged', 0, true, true],
			['select v from flagged union all select n from plain', 0, true, undefined],
			['select n from plain union all select v from flagged', 0, true, undefined],
		]);
	});

	it('a scalar subquery that may find no row drops the state', async () => {
		await expectAnnounced([
			['select (select v from flagged where id = 1)', 0, true, undefined],
		]);
	});

	it('an expression keeps the state when only an unverified operand can make it NULL', async () => {
		await expectAnnounced([
			...expressions.map(([expr, [nullable, declared]]): Row => [`select ${expr} from flagged`, 0, nullable, declared]),
			[`select f.v || 'x' from plain p left join flagged f on f.id = p.id`, 0, true, undefined],
		]);
	});

	it('the same expressions over a native module announce what they did before', async () => {
		await expectAnnounced(expressions.map(([expr, , nullable]): Row => [`select ${expr} from plain`, 0, nullable, undefined]));
	});

	it('a function type cannot create the state', async () => {
		await expectAnnounced([
			['select claims_declared()', 0, true, undefined],
			['select infers_declared(v) from flagged', 0, true, undefined],
		]);
	});
});
