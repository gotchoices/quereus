/**
 * The two engine-side rules of the content-store contract that have branching logic behind
 * them (docs/module-content-store.md):
 *
 *   - the read-range helpers every store calls first, so two stores cannot differ on a bad
 *     argument or on how a range past the end is cut;
 *   - the registration check that a reference type is stored as TEXT, which is what makes
 *     "a row holds a reference, never content" true for every registered reference type.
 *
 * Everything else the ticket adds is declarations, one forward and one getter — covered by the
 * type checker and by `quereus-isolation`'s `WRAPPER_HOOK_POLICY` parity test.
 */

import { expect } from 'chai';
import { clipContentRange, resolveContentReadRange, type ContentReadOptions } from '../src/vtab/content-store.js';
import { MisuseError, QuereusError } from '../src/common/errors.js';
import { registerType, getType } from '../src/types/registry.js';
import { PhysicalType } from '../src/types/logical-type.js';
import type { LogicalType } from '../src/types/logical-type.js';

describe('content-store read range', () => {
	it('applies the defaults', () => {
		expect(resolveContentReadRange()).to.deep.equal({ offset: 0, length: undefined });
		expect(resolveContentReadRange({})).to.deep.equal({ offset: 0, length: undefined });
		expect(resolveContentReadRange({ offset: 5 })).to.deep.equal({ offset: 5, length: undefined });
		// A zero-length read is a legitimate request, not a missing one: it yields nothing.
		expect(resolveContentReadRange({ offset: 0, length: 0 })).to.deep.equal({ offset: 0, length: 0 });
		expect(resolveContentReadRange({ from: 'here', waitMs: 0 })).to.deep.equal({ offset: 0, length: undefined });
	});

	const rejected: ReadonlyArray<[label: string, options: ContentReadOptions]> = [
		['a negative offset', { offset: -1 }],
		['a fractional offset', { offset: 1.5 }],
		['a NaN offset', { offset: NaN }],
		['an infinite offset', { offset: Infinity }],
		['an offset past the safe-integer range', { offset: 2 ** 53 }],
		['a negative length', { length: -1 }],
		['a fractional length', { length: 2.5 }],
		['a negative waitMs', { waitMs: -1 }],
		['a NaN waitMs', { waitMs: NaN }],
		['an unknown `from`', { from: 'nowhere' as 'here' }],
	];

	for (const [label, options] of rejected) {
		it(`refuses ${label}`, () => {
			expect(() => resolveContentReadRange(options)).to.throw(MisuseError);
		});
	}
});

describe('content-store range clipping', () => {
	const cases: ReadonlyArray<[label: string, options: ContentReadOptions, size: number, start: number, end: number]> = [
		['a whole read', {}, 8, 0, 8],
		['a range running past the end', { offset: 4, length: 10 }, 8, 4, 8],
		['an offset exactly at the end', { offset: 8 }, 8, 8, 8],
		['an offset past the end', { offset: 12, length: 3 }, 8, 8, 8],
		['a zero length', { offset: 0, length: 0 }, 8, 0, 0],
		['empty content', { offset: 0 }, 0, 0, 0],
	];

	for (const [label, options, size, start, end] of cases) {
		it(`clips ${label}`, () => {
			expect(clipContentRange(resolveContentReadRange(options), size)).to.deep.equal({ start, end });
		});
	}
});

describe('content-reference type registration', () => {
	// The registry is process-wide, so these names must be unique to this file.
	const definition = (name: string, physicalType: PhysicalType): LogicalType => ({
		name,
		physicalType,
		contentReference: true,
		supportedCollations: [],
		version: '1',
	});

	it('refuses a reference type that is not stored as TEXT', () => {
		expect(() => registerType(definition('cs_bad_ref_type', PhysicalType.BLOB)))
			.to.throw(QuereusError, /cs_bad_ref_type.*contentReference.*TEXT/);
		expect(getType('cs_bad_ref_type')).to.be.undefined;
	});

	it('accepts a TEXT reference type', () => {
		const type = definition('cs_good_ref_type', PhysicalType.TEXT);
		registerType(type);
		expect(getType('cs_good_ref_type')).to.equal(type);
	});
});
