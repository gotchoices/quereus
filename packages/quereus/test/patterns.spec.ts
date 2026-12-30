import { expect } from 'chai';
import {
	simpleLike,
	simpleGlob,
	compileLikeMatcher,
	compileGlobMatcher,
} from '../src/util/patterns.js';
import { Database } from '../src/index.js';

describe('pattern matching (util/patterns)', () => {
	// --- LIKE semantics ---
	describe('simpleLike semantics', () => {
		const cases: Array<[string, string, boolean]> = [
			['a%', 'apple', true],
			['A%', 'apple', false],       // case-sensitive by design
			['apple', 'APPLE', false],
			['_ra%', 'orange', true],
			['a_b', 'aäb', true],         // `_` matches one code point
			['_', '😀', true],            // non-BMP counts as one code point
			['%', '', true],
			['_', '', false],
			['', '', true],
			['', 'a', false],
			['12%', '1234', true],
			['%b%', 'a\nb', true],        // wildcards cross line breaks
			['a_b', 'a\nb', true],
			['a__b', 'a\r\nb', true],     // CRLF is two characters
			['a_b', 'a\u2028b', true],
			['a', 'a\n', false],          // anchored to the whole text, not a line
			['%?', 'plain', false],       // `?` is a literal
			['%?', 'what?', true],
			['what?', 'what?', true],
			['what?', 'wha', false],
			['?abc%', '?abc', true],
			['a%a', 'a', false],          // first and last part must not overlap
			['a%a', 'aa', true],
			['%ab%ab', 'ab', false],      // nor a middle and the last part
			['%a_', 'xa😀', true],        // the last part is counted back in code points
			['%_a', '😀a', true],
			['%__', '😀', false],
			['a%%b', 'ab', true],         // adjacent wildcards
			['a%_%b', 'ab', false],
			['%b_d%', 'abxbcd', true],    // a later place, after a partial match
			['%\ude00', '😀', false],     // half a surrogate pair is not half a character
			['\ud83d%', '😀', false],
			['%\ud83d%', '😀', false],
			['%\ude00', 'a\ude00', true],
		];
		for (const [pattern, text, expected] of cases) {
			it(`like(${JSON.stringify(pattern)}, ${JSON.stringify(text)}) === ${expected}`, () => {
				expect(simpleLike(pattern, text)).to.equal(expected);
			});
		}

		it('every ASCII punctuation character except % and _ matches only itself', () => {
			for (const c of '!"#$&\'()*+,-./:;<=>?@[\\]^`{|}~') {
				expect(simpleLike(`a${c}b`, `a${c}b`), `a${c}b matches itself`).to.equal(true);
				expect(simpleLike(`a${c}b`, 'ab'), `a${c}b against ab`).to.equal(false);
				expect(simpleLike(`a${c}b`, 'axb'), `a${c}b against axb`).to.equal(false);
				expect(simpleLike(c, c), `${c} matches itself`).to.equal(true);
				expect(simpleLike(c, 'x'), `${c} against x`).to.equal(false);
			}
		});
	});

	// --- GLOB semantics ---
	describe('simpleGlob semantics', () => {
		const cases: Array<[string, string, boolean]> = [
			['ABC*', 'abcdef', false],    // case-sensitive
			['abc*', 'abcdef', true],
			['a*c', 'abbbc', true],
			['[abc]', 'a', true],
			['[abc]', 'd', false],
			['[a-c]', 'b', true],
			['[a-c]', 'd', false],
			['[^abc]', 'd', true],
			['[^abc]', 'a', false],
			['*b*', 'a\nb', true],        // wildcards cross line breaks
			['a?b', 'a\nb', true],
			['a??b', 'a\r\nb', true],     // CRLF is two characters
			['a?b', 'a\u2028b', true],
			['a*a', 'a', false],          // first and last part must not overlap
			['*[a-c]?', 'xb😀', true],    // the last part is counted back in code points
			['*[😀-😎]*', 'a😃b', true],
			['*\ude00', '😀', false],     // half a surrogate pair is not half a character
			['[a', '[a', true],           // an unclosed `[` is a literal
			['[a', 'a', false],
			['[^?', '[^x', true],         // and what follows it is ordinary pattern text
			['[]', '[]', true],
			['[]a]', ']', true],          // `]` in the first place is a member
			['[]a]', 'a', true],
			['[^]a]', ']', false],
			['[^]a]', 'b', true],
			['[a-]', '-', true],          // `-` in the last place is a member
			['[a-]', 'b', false],
			['[a-c-e]', '-', true],       // and so is one directly after a range
			['[a-c-e]', 'd', false],
			['[--a]', 'A', true],         // a range from `-`
			['[\\a]', '\\', true],        // a backslash is an ordinary member
			['*[z-a]*', 'z', false],      // a reversed range: the pattern matches nothing
		];
		for (const [pattern, text, expected] of cases) {
			it(`glob(${JSON.stringify(pattern)}, ${JSON.stringify(text)}) === ${expected}`, () => {
				expect(simpleGlob(pattern, text)).to.equal(expected);
			});
		}

		it('invalid glob pattern (bad range) matches nothing, as before', () => {
			expect(simpleGlob('[z-a]', 'x')).to.equal(false);
		});
	});

	// --- Matching time does not explode with the number of wildcards ---
	describe('many wildcards on a text that does not match', () => {
		// A backtracking matcher does not finish these at all; four wildcards on 300 characters took it seconds.
		const text = 'a'.repeat(10_000);
		const cases: Array<[string, (pattern: string, text: string) => boolean, string]> = [
			['like', simpleLike, '%a'.repeat(11) + '%b'],
			['glob', simpleGlob, '*a'.repeat(11) + '*b'],
		];
		for (const [name, matches, pattern] of cases) {
			it(`${name} with twelve wildcards takes under 50 ms`, () => {
				const start = performance.now();
				expect(matches(pattern, text)).to.equal(false);
				expect(performance.now() - start).to.be.below(50);
			});
		}
	});

	// --- Memoization: compile happens once per pattern ---
	describe('compile memoization', () => {
		it('returns the same matcher instance for repeated identical LIKE patterns', () => {
			// Reference identity proves the pattern was compiled once and reused —
			// the per-row scan does not parse it again.
			const m1 = compileLikeMatcher('unique-like-%-pattern');
			const m2 = compileLikeMatcher('unique-like-%-pattern');
			expect(m1).to.equal(m2);
		});

		it('returns the same matcher instance for repeated identical GLOB patterns', () => {
			const g1 = compileGlobMatcher('unique-glob-*-pattern');
			const g2 = compileGlobMatcher('unique-glob-*-pattern');
			expect(g1).to.equal(g2);
		});

		it('returns distinct matchers for distinct patterns', () => {
			const a = compileLikeMatcher('distinct-a-%');
			const b = compileLikeMatcher('distinct-b-%');
			expect(a).to.not.equal(b);
		});

		it('LIKE and GLOB caches do not collide on identical strings', () => {
			// `[a-c]` is a character class in GLOB but three literal chars in LIKE.
			expect(simpleGlob('[a-c]', 'b')).to.equal(true);
			expect(simpleLike('[a-c]', 'b')).to.equal(false); // literal match only
			expect(simpleLike('[a-c]', '[a-c]')).to.equal(true);
		});

		it('cache is bounded — a flood of distinct patterns evicts the oldest', () => {
			// Cap is 256. Compile the probe, then flood with > cap distinct patterns
			// so the probe is evicted; recompiling it yields a fresh instance.
			const probe = 'evict-probe-%';
			const first = compileLikeMatcher(probe);
			for (let i = 0; i < 300; i++) {
				compileLikeMatcher(`flood-${i}-%`);
			}
			const afterFlood = compileLikeMatcher(probe);
			expect(afterFlood).to.not.equal(first);
		});
	});

	// --- Integration: emit-time literal fast path AND dynamic per-row path ---
	describe('LIKE operator end-to-end', () => {
		let db: Database;
		beforeEach(() => { db = new Database(); });
		afterEach(async () => { await db.close(); });

		async function collect(sql: string): Promise<unknown[]> {
			const rows: unknown[] = [];
			for await (const r of db.eval(sql)) rows.push(r);
			return rows;
		}

		it('literal-constant pattern (emit-time compiled) matches per row', async () => {
			await collect(`create table t (id integer primary key, name text)`);
			await collect(`insert into t values (1,'apple'),(2,'berry'),(3,'avocado')`);
			const rows = await collect(`select id from t where name like 'a%' order by id`);
			expect(rows).to.deep.equal([{ id: 1 }, { id: 3 }]);
		});

		it('non-literal (per-row varying) pattern still matches via memoized path', async () => {
			await collect(`create table t (id integer primary key, name text, pat text)`);
			await collect(`insert into t values (1,'apple','a%'),(2,'berry','z%'),(3,'avocado','av%')`);
			// pattern operand is a column → not a literal → dynamic memoized path
			const rows = await collect(`select id from t where name like pat order by id`);
			expect(rows).to.deep.equal([{ id: 1 }, { id: 3 }]);
		});

		it('NULL text and NULL pattern yield no match (NULL result)', async () => {
			await collect(`create table t (id integer primary key, name text)`);
			await collect(`insert into t values (1,'apple')`);
			expect(await collect(`select id from t where null like 'a%'`)).to.deep.equal([]);
			expect(await collect(`select id from t where 'apple' like null`)).to.deep.equal([]);
		});
	});
});
