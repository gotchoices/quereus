import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { runContentStoreConformance } from '../../src/vtab/test-support/content-store-conformance.js';
import { createReferenceContentStore, type ReferenceStoreFault } from '../vtab/_reference-content-store.js';

/**
 * `runContentStoreConformance` is the runnable form of the content-store contract — an
 * out-of-tree module author imports it from `@quereus/quereus` and points it at their own
 * store. These tests exercise the suite itself in both directions: it must PASS a store that
 * meets the contract and FAIL each deliberate violation. Without the failing cases a green run
 * proves nothing.
 *
 * Everything here runs in memory at 64 KiB to 256 KiB and waits on nothing, so no test measures
 * elapsed time or needs more than the repository's default Mocha timeout.
 */
describe('content-store conformance suite', () => {
	/** Cases that need a hook, and the hook whose absence skips each. */
	const HOOK_DEPENDENT_CASES: readonly { name: string; hook: string }[] = [
		{ name: 'stat: malformed reference', hook: 'malformedReference' },
		{ name: 'stat: reference not held', hook: 'unheldReference' },
		{ name: 'read: options are checked before the reference', hook: 'malformedReference' },
		{ name: 'read: reference not held', hook: 'unheldReference' },
		{ name: 'read: damaged content', hook: 'damage' },
		{ name: 'read: after a restart', hook: 'reopen' },
		{ name: 'lifetime: kept through reclamation inside the holding period', hook: 'lifetime' },
		{ name: 'lifetime: kept while a committed row references it', hook: 'lifetime' },
		{ name: 'lifetime: unreferenced content is reclaimed', hook: 'lifetime' },
		{ name: 'lifetime: reclaimed after the last reference is removed', hook: 'lifetime' },
		{ name: 'lifetime: a repeated put starts the holding period again', hook: 'lifetime' },
		{ name: 'lifetime: content can be stored again after it was reclaimed', hook: 'lifetime' },
		{ name: 'transaction: a rollback does not undo a put', hook: 'transaction' },
	];

	const TOTAL_CASES = 29;

	it('passes the reference store with every hook supplied', async () => {
		const db = new Database();
		try {
			const result = await runContentStoreConformance({
				largeContentBytes: 262144,
				createStore: () => ({
					...createReferenceContentStore(),
					// A real transaction on a real Database: the store is outside it either way
					// ([T1]), and that is exactly what the case checks.
					transaction: {
						begin: () => db.exec('begin'),
						rollback: () => db.exec('rollback'),
					},
				}),
			});

			expect(result.skipped, 'every hook was supplied, so nothing should be skipped').to.deep.equal([]);
			expect(result.passed).to.have.lengthOf(TOTAL_CASES);
		} finally {
			await db.close();
		}
	});

	it('skips the hook-dependent cases, naming the hook, when only the store is supplied', async () => {
		const result = await runContentStoreConformance({
			// One chunk for the whole content, so the suite's assertions must hold for a store
			// that never divides a read.
			largeContentBytes: 8192,
			createStore: () => ({ store: createReferenceContentStore({ readChunkBytes: 1 << 20 }).store }),
		});

		expect(result.passed).to.have.lengthOf(TOTAL_CASES - HOOK_DEPENDENT_CASES.length);
		expect(result.skipped.map(s => s.name)).to.deep.equal(HOOK_DEPENDENT_CASES.map(c => c.name));
		for (const expected of HOOK_DEPENDENT_CASES) {
			const skip = result.skipped.find(s => s.name === expected.name);
			expect(skip?.reason, `the skip reason for '${expected.name}'`).to.contain(`'${expected.hook}'`);
		}
	});

	/** Each deliberate violation, and the one case that must report it. */
	const FAULTS: readonly { fault: ReferenceStoreFault; caseName: string }[] = [
		{ fault: 'yields-past-range', caseName: 'read: ranges' },
		{ fault: 'reuses-read-buffer', caseName: 'read: yielded chunks are final' },
		{ fault: 'keeps-source-chunks', caseName: 'put: buffer-reusing source round-trips' },
		{ fault: 'ignores-references', caseName: 'lifetime: kept while a committed row references it' },
		{ fault: 'never-reclaims', caseName: 'lifetime: unreferenced content is reclaimed' },
		{ fault: 'throws-synchronously', caseName: 'read: bad options arrive through the iterator' },
		{ fault: 'leaks-source-on-abort', caseName: 'put: abort stops and releases the source' },
	];

	for (const { fault, caseName } of FAULTS) {
		it(`catches '${fault}' and reports it against '${caseName}'`, async () => {
			let message: string | undefined;
			try {
				await runContentStoreConformance({
					largeContentBytes: 65536,
					createStore: () => createReferenceContentStore({ fault }),
				});
			} catch (e) {
				message = e instanceof Error ? e.message : String(e);
			}

			expect(message, `the run must reject for fault '${fault}'`).to.be.a('string');
			const lines = (message ?? '').split('\n');
			const reported = lines.find(line => line.includes(`] ${caseName}:`));
			expect(reported, `a failure line for '${caseName}', among:\n${lines.join('\n')}`).to.be.a('string');
		});
	}

	it('refuses a largeContentBytes that is not an integer of at least 4096', async () => {
		for (const bad of [4095, 0, -1, 8192.5]) {
			let message: string | undefined;
			try {
				await runContentStoreConformance({
					largeContentBytes: bad,
					createStore: () => { throw new Error('no case should have run'); },
				});
			} catch (e) {
				message = e instanceof Error ? e.message : String(e);
			}
			expect(message, `largeContentBytes ${bad}`).to.contain('largeContentBytes must be an integer >= 4096');
		}
	});
});
