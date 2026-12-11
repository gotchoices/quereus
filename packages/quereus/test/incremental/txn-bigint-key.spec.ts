import { expect } from 'chai';
import { Database } from '../../src/index.js';
import type { SqlValue } from '../../src/common/types.js';
import type { JSONValue } from '../../src/common/json-types.js';
import { encodeKeyTuple, decodeKeyTuple } from '../../src/util/key-tuple-codec.js';

/** Drain `Statement.all()` (an async iterable) into an array of row objects. */
async function allRows(db: Database, sql: string): Promise<Array<Record<string, SqlValue>>> {
	const rows: Array<Record<string, SqlValue>> = [];
	for await (const row of db.prepare(sql).all()) rows.push(row);
	return rows;
}

/**
 * Regression test for the change-log key serializer crashing on a bigint PK.
 *
 * `TransactionManager.serializeKeyTuple` derived the change-log Map key via
 * canonical JSON (`JSON.stringify`), which throws "Do not know how to serialize
 * a BigInt" the moment any DML op inside a transaction touches a row whose PK
 * (or a captured column) is a JS bigint. A PK value beyond
 * `Number.MAX_SAFE_INTEGER` surfaces as a bigint, so a plain INSERT crashed.
 */
describe('TransactionManager: bigint PK does not crash the change log', () => {
	let db: Database;
	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	// 2^53 + 1 — the smallest positive integer that cannot be represented
	// exactly as a JS number, so it must survive as a bigint end-to-end.
	const BIG = 9007199254740993n;

	it('inserts a bigint PK inside an explicit transaction without throwing', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) USING memory');
		await db.exec('BEGIN');
		await db.exec(`INSERT INTO t VALUES (${BIG.toString()}, 'x')`);
		await db.exec('COMMIT');

		const rows = await allRows(db, 'SELECT id, v FROM t');
		expect(rows).to.have.length(1);
		// Value must round-trip exactly — a number cast would lose the low bit.
		expect(rows[0].id).to.equal(BIG);
		expect(rows[0].v).to.equal('x');
	});

	it('updates and deletes a bigint PK row without throwing', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) USING memory');
		await db.exec(`INSERT INTO t VALUES (${BIG.toString()}, 'a')`);

		await db.exec('BEGIN');
		await db.exec(`UPDATE t SET v = 'b' WHERE id = ${BIG.toString()}`);
		await db.exec('COMMIT');
		expect((await allRows(db, 'SELECT v FROM t'))[0].v).to.equal('b');

		await db.exec('BEGIN');
		await db.exec(`DELETE FROM t WHERE id = ${BIG.toString()}`);
		await db.exec('COMMIT');
		expect(await allRows(db, 'SELECT id FROM t')).to.deep.equal([]);
	});

	it('getChangedTuples/getChangedKeyTuples round-trip a bigint PK as a bigint', async () => {
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) USING memory');
		await db.exec('BEGIN');
		await db.exec(`INSERT INTO t VALUES (${BIG.toString()}, 'x')`);

		const keyTuples = db.getChangedKeyTuples('main.t');
		expect(keyTuples).to.have.length(1);
		expect(keyTuples[0][0]).to.equal(BIG); // still a bigint, exact value

		const tuples = db.getChangedTuples('main.t', [0], [0]);
		expect(tuples).to.deep.equal([[BIG]]);

		await db.exec('ROLLBACK');
	});

	it('round-trips a small number PK as a number, not a bigint', async () => {
		// Regression guard: the codec is type-faithful, so a small integer PK
		// (which flows as a JS number) must decode back as a number — otherwise
		// `delta-executor` watch matching (bigint `b:` vs number `n:` keys) breaks.
		await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) USING memory');
		await db.exec('BEGIN');
		await db.exec(`INSERT INTO t VALUES (5, 'x')`);

		const keyTuples = db.getChangedKeyTuples('main.t');
		expect(keyTuples).to.have.length(1);
		expect(keyTuples[0][0]).to.equal(5);
		expect(typeof keyTuples[0][0]).to.equal('number');

		await db.exec('ROLLBACK');
	});
});

/**
 * Kinds of `SqlValue` the codec must keep apart. Values of different kinds are
 * never the same value, however alike they print (`5` / `5n` / `'5'`).
 */
type ValueKind = 'null' | 'string' | 'number' | 'bigint' | 'boolean' | 'blob' | 'json';

function kindOf(v: SqlValue): ValueKind {
	if (v === null) return 'null';
	if (v instanceof Uint8Array) return 'blob';
	switch (typeof v) {
		case 'string': return 'string';
		case 'number': return 'number';
		case 'bigint': return 'bigint';
		case 'boolean': return 'boolean';
		default: return 'json';
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * JSON equality as `deepCompareJson` (`src/types/json-type.ts`) defines it: object
 * key order is insignificant, array element order is significant. Spelled out rather
 * than borrowed from chai's `deep.equal`, so the oracle below states the rule it is
 * holding the codec to instead of inheriting an assertion library's notion of it.
 */
function sameJson(a: JSONValue, b: JSONValue): boolean {
	if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((el, i) => sameJson(el, b[i]));
	}
	const objA = a as Record<string, JSONValue>, objB = b as Record<string, JSONValue>;
	const keysA = Object.keys(objA).sort(), keysB = Object.keys(objB).sort();
	return keysA.length === keysB.length
		&& keysA.every((k, i) => k === keysB[i])
		&& keysA.every(k => sameJson(objA[k], objB[k]));
}

/**
 * Oracle for "the engine treats these two values as one", written independently
 * of the codec: `-0` and `0` are one value (every identity layer folds them),
 * `NaN` is the same only as itself, and two JSON values are one when they are
 * deep-equal — so reordered object keys match but reordered array elements do not.
 */
function sameValue(a: SqlValue, b: SqlValue): boolean {
	const ka = kindOf(a);
	if (ka !== kindOf(b)) return false;
	switch (ka) {
		case 'null': return true;
		case 'number': {
			const na = a as number, nb = b as number;
			return Object.is(na, nb) || (na === 0 && nb === 0);
		}
		case 'blob': return sameBytes(a as Uint8Array, b as Uint8Array);
		case 'json': return sameJson(a as JSONValue, b as JSONValue);
		default: return a === b;
	}
}

/** A readable label for a value, for assertion messages. */
function label(v: SqlValue): string {
	if (v instanceof Uint8Array) return `blob[${Array.from(v).join(',')}]`;
	if (typeof v === 'bigint') return `${v.toString()}n`;
	if (Object.is(v, -0)) return '-0';
	if (typeof v === 'object' && v !== null) return JSON.stringify(v);
	return String(v);
}

/** Assert a decoded element is the value that was encoded. */
function expectSameDecoded(decoded: SqlValue, original: SqlValue): void {
	switch (kindOf(original)) {
		case 'number':
			// `-0` folds onto `0` on purpose, so that is what comes back.
			expect(Object.is(decoded as number, Object.is(original, -0) ? 0 : original as number),
				`number ${label(original)} decoded as ${label(decoded)}`).to.equal(true);
			break;
		case 'blob':
			expect(decoded).to.be.instanceOf(Uint8Array);
			expect(Array.from(decoded as Uint8Array)).to.deep.equal(Array.from(original as Uint8Array));
			break;
		case 'json':
			expect(decoded).to.deep.equal(original);
			break;
		default:
			expect(decoded).to.equal(original);
	}
}

describe('key-tuple-codec: type-faithful reversible round-trip', () => {
	// Boundary values, one per behaviour the codec has to get right: every tag,
	// strings that mimic another tag's spelling, both zeros, all three
	// non-finites, bigints outside the safe-integer range, and JSON values that
	// differ only by key order (same value) or element order (different values).
	// Non-finite numbers deliberately do NOT appear inside the JSON values:
	// `canonicalJsonString` folds those onto null and that is out of scope.
	const VALUES: SqlValue[] = [
		null,
		'', 'a', '0', 'nNaN', 'nnull', 'i5', 'b1', 'x00', 'j{}',
		0, -0, 1, -3.5, 1e21, 5e-324, Number.MAX_SAFE_INTEGER, NaN, Infinity, -Infinity,
		0n, 5n, -5n, 9007199254740993n, -9007199254740993n,
		true, false,
		new Uint8Array([]), new Uint8Array([0]), new Uint8Array([0, 1, 254, 255]),
		{}, { a: 1, b: 2 }, { b: 2, a: 1 },
		{ a: { c: 1, d: 2 }, b: [1, 'x', null] }, { b: [1, 'x', null], a: { d: 2, c: 1 } },
		[], [1, 2], [2, 1], [1, 'x', null],
	];

	it('decodes every value back to the value that was encoded', () => {
		for (const v of VALUES) {
			const decoded = decodeKeyTuple(encodeKeyTuple([v]));
			expect(decoded, `tuple length for ${label(v)}`).to.have.length(1);
			expectSameDecoded(decoded[0], v);
		}
	});

	it('shares a key between two values exactly when the engine calls them equal', () => {
		for (const a of VALUES) {
			for (const b of VALUES) {
				const shared = encodeKeyTuple([a]) === encodeKeyTuple([b]);
				expect(shared, `encoding of ${label(a)} vs ${label(b)}`).to.equal(sameValue(a, b));
			}
		}
	});
});
