import { expect } from 'chai';
import { parse, type SelectStmt, type Expression } from '../src/parser/index.js';
import { expressionToString } from '../src/emit/index.js';
import { assertAstEquivalent } from './emit-roundtrip-comparator.js';

/** Parse an expression from a SELECT wrapper */
function parseExpr(exprSql: string): Expression {
	const stmt = parse(`select ${exprSql}`) as SelectStmt;
	const col = stmt.columns[0];
	if (col.type !== 'column') throw new Error('Expected column result');
	return col.expr;
}

/**
 * Emit `sql` and assert the text parses back to the same tree. Trees rather than strings:
 * a regrouped expression can print the same text twice (`a = b is null`).
 */
function roundTrip(sql: string): string {
	const expr = parseExpr(sql);
	const emitted = expressionToString(expr);
	assertAstEquivalent(expr, parseExpr(emitted), `round-trip mismatch for: ${sql} → ${emitted}`);
	return emitted;
}

/** The same tree with `!=` spelled `<>`, which the planner builds and the parser never stores. */
function withOperatorSpelledAsPlanner(expr: Expression): Expression {
	if (expr.type !== 'binary') return expr;
	return {
		...expr,
		operator: expr.operator === '!=' ? '<>' : expr.operator,
		left: withOperatorSpelledAsPlanner(expr.left),
		right: withOperatorSpelledAsPlanner(expr.right),
	};
}

describe('Emit: operator precedence round-trip', () => {

	describe('equality vs comparison', () => {
		it('should preserve parens in (a = b) < c', () => {
			const result = roundTrip('(a = b) < c');
			expect(result).to.include('(');
		});

		it('should not add unnecessary parens in a = (b < c)', () => {
			// b < c is higher-precedence than =, so no parens needed on RHS
			const result = roundTrip('a = (b < c)');
			expect(result).to.equal('a = b < c');
		});

		it('should preserve (a != b) >= c', () => {
			const result = roundTrip('(a != b) >= c');
			expect(result).to.include('(');
		});

		it('should normalize `<>` to `!=` and keep a lower-prec RHS grouped', () => {
			// `<>` is a source alias the lexer maps to the `!=` token, so it is stored and
			// emitted as `!=`. `or` is lower precedence than the equality group, so the
			// right operand must stay parenthesized to survive the round-trip.
			const result = roundTrip('a <> (b or c)');
			expect(result).to.equal('a != (b or c)');
		});
	});

	describe('concatenation || operator', () => {
		it('should not add parens for (a + b) || c — + is lower prec than ||', () => {
			// In parser: + is lower than ||, so a + b || c parses as (a + (b || c)).
			// With explicit parens: (a + b) || c should keep them.
			const result = roundTrip('(a + b) || c');
			expect(result).to.include('(');
		});

		it('should round-trip a || b || c without extra parens', () => {
			const result = roundTrip('a || b || c');
			expect(result).not.to.include('(');
		});
	});

	describe('a sign on an operand of ||', () => {
		// The parser does not need these parentheses; versions up to 6.4.0 do.
		it('writes parentheses the source did not have', () => {
			expect(roundTrip('-a || b')).to.equal('(-a) || b');
			expect(roundTrip('a || -b || ~c')).to.equal('a || (-b) || (~c)');
		});
	});

	describe('XOR operator', () => {
		it('should preserve parens in (a xor b) and c', () => {
			const result = roundTrip('(a xor b) and c');
			expect(result).to.include('(');
		});

		it('should not add parens in a or b xor c — same precedence, left-assoc', () => {
			roundTrip('a or b xor c');
		});
	});

	describe('mixed precedence chains', () => {
		it('should round-trip a or b and c = d < e + f * g', () => {
			roundTrip('a or b and c = d < e + f * g');
		});

		it('should round-trip a * b + c < d = e and f or g', () => {
			roundTrip('a * b + c < d = e and f or g');
		});

		it('should preserve explicit override: a * (b + c)', () => {
			const result = roundTrip('a * (b + c)');
			expect(result).to.include('(');
		});

		it('should drop the unneeded parens in a + (b || c)', () => {
			expect(roundTrip('a + (b || c)')).to.equal('a + b || c');
		});
	});

	describe('right-associativity edge cases', () => {
		it('should preserve parens for right-child same-prec non-associative: a - (b - c)', () => {
			const result = roundTrip('a - (b - c)');
			expect(result).to.include('(');
		});

		it('should not add parens to a left-nested chain: a + b + c', () => {
			const result = roundTrip('a + b + c');
			expect(result).not.to.include('(');
		});

		it('should preserve a / (b / c)', () => {
			const result = roundTrip('a / (b / c)');
			expect(result).to.include('(');
		});
	});

	// Each source is written the way the emitter must write it, so the case fails both when
	// needed parentheses are dropped and when unneeded ones appear.
	describe('emits exactly the parentheses the grouping needs', () => {
		const cases: Record<string, string[]> = {
			'operands that are not binary operators': [
				'a = (b is null)',
				'(a is null) = (b is null)',
				'(not a) = b',
				'(not a) is null',
				'(a is null) is not null',
				'not a is null',
				'a and not b',
				'(a = b) in (1, 0)',
				'a < b in (1, 0)',
				'(a in (1, 0)) + b',
				'(a between b and c) + 1',
				'a in (1, 0) = b',
				'a between b and c and d',
				'(a or b) in (1, 0)',
				'(a or b) between c and d',
				'a between (b < c) and (d or a)',
				'a not between b + 1 and (c in (1, 0))',
				'(a || b) collate nocase',
				'(a collate nocase) collate rtrim',
				'a || b collate nocase',
			],
			'prefix signs': [
				'(-a) || b',
				'-(a || b)',
				'a || (-b)',
				'(-a) collate nocase',
				'-(a is null)',
				'a * -b',
				'- -a',
				'- +a',
				'a - -b',
				'~-a',
			],
			'right operand of the same level': [
				'a * (b % c)',
				'a * (b / c)',
				'a * (b * c)',
				'a + (b - c)',
				'a + (b + c)',
				'a = (b = c)',
				'a or (b xor c)',
				'a xor (b or c)',
			],
		};
		for (const [group, sources] of Object.entries(cases)) {
			for (const sql of sources) {
				it(`${group}: ${sql}`, () => {
					expect(roundTrip(sql)).to.equal(sql);
				});
			}
		}
	});

	describe('chains of one associative operator', () => {
		it('flattens a right-nested chain', () => {
			for (const op of ['and', 'or', 'xor', '||']) {
				expect(expressionToString(parseExpr(`a ${op} (b ${op} (c ${op} d))`))).to.equal(`a ${op} b ${op} c ${op} d`);
			}
		});

		it('keeps the outer pair when the other operator of the level leads the right operand', () => {
			expect(roundTrip('a or ((b xor c) or d)')).to.equal('a or (b xor c or d)');
		});
	});

	describe('nodes only code builds', () => {
		it('groups <> at the level of !=', () => {
			for (const sql of ['(a != b) < c', 'a = (b != c)', 'a != b and c']) {
				const expr = parseExpr(sql);
				const emitted = expressionToString(withOperatorSpelledAsPlanner(expr));
				expect(emitted).to.equal(sql.replace('!=', '<>'));
				assertAstEquivalent(expr, parseExpr(emitted), emitted);
			}
		});

		it('treats a negative number literal as a sign', () => {
			const minusFive: Expression = { type: 'literal', value: -5 };
			expect(expressionToString({ type: 'unary', operator: '-', expr: minusFive })).to.equal('- -5');
			expect(expressionToString({ type: 'binary', operator: '||', left: minusFive, right: minusFive })).to.equal('(-5) || (-5)');
			expect(expressionToString({ type: 'collate', expr: minusFive, collation: 'nocase' })).to.equal('(-5) collate nocase');
			const minusZero: Expression = { type: 'literal', value: -0, lexeme: '-0.0' };
			expect(expressionToString({ type: 'unary', operator: '-', expr: minusZero })).to.equal('- -0.0');
		});
	});
});
