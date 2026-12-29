/**
 * Tests for the release guard's edition comparison (`scripts/semantics-edition.js`), run by node's
 * built-in test runner (`yarn test:scripts`, part of `yarn test`). The guard itself, which runs git
 * and asks the questions, is not imported here.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { compareEditions } from './semantics-edition.js';

/** @param {number} edition */
function source(edition) {
	const history = Array.from({ length: edition }, (_, i) => ` *   ${i + 1}: change-${i + 1}`);
	return ['/**', ' * History:', ...history, ' */', `export const BUILTIN_SEMANTICS_EDITION = ${edition};`, ''].join('\n');
}

describe('compareEditions', () => {
	it('reports a raise with only the history lines added since the release', () => {
		assert.deepEqual(compareEditions(source(2), source(3)),
			{ status: 'raised', previous: 2, current: 3, history: ['3: change-3'] });
	});

	it('reports an unchanged and a lowered edition', () => {
		assert.deepEqual(compareEditions(source(2), source(2)), { status: 'equal', previous: 2, current: 2 });
		assert.deepEqual(compareEditions(source(3), source(2)), { status: 'lowered', previous: 3, current: 2 });
	});

	it('has no baseline when the release lacks the file or the constant', () => {
		assert.deepEqual(compareEditions(null, source(2)), { status: 'no-baseline', current: 2 });
		assert.deepEqual(compareEditions('export {};\n', source(2)), { status: 'no-baseline', current: 2 });
	});

	it('is unreadable when the working tree lacks the constant, whatever the release had', () => {
		assert.deepEqual(compareEditions(source(2), 'export {};\n'), { status: 'unreadable', previous: 2 });
		assert.deepEqual(compareEditions(null, 'export {};\n'), { status: 'unreadable', previous: undefined });
	});

	it('reads the real file, history line included', () => {
		const real = readFileSync(new URL('../packages/quereus/src/schema/derivation-stamp.ts', import.meta.url), 'utf8');
		const result = compareEditions('export const BUILTIN_SEMANTICS_EDITION = 0;\n', real);
		assert.equal(result.status, 'raised');
		assert.equal(result.history.length, result.current, 'one history line for each edition');
	});
});
