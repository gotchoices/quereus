import { expect } from 'chai';
import { Database } from '../../src/index.js';
import { DeferredConstraintQueue } from '../../src/runtime/deferred-constraint-queue.js';

/**
 * Every path that moves a whole list of queued checks at once, with a list too long to be
 * spread into a call. Counting the evaluations catches a lost check as well as an overflow.
 */
describe('DeferredConstraintQueue: a list of 150K checks', () => {
	const CHECKS = 150_000;
	let db: Database;
	let queue: DeferredConstraintQueue;
	let evaluated: number;

	beforeEach(() => {
		db = new Database();
		queue = new DeferredConstraintQueue(db);
		evaluated = 0;
	});
	afterEach(async () => { await db.close(); });

	const enqueue = (table: string, count: number): void => {
		for (let i = 0; i < count; i++) {
			queue.enqueue(table, 'c', [i], [], () => { evaluated++; return true; });
		}
	};

	it('releases a layer into one that already holds checks', async () => {
		enqueue('main.t', 1);
		queue.beginLayer();
		enqueue('main.t', CHECKS);
		queue.releaseLayer();
		await queue.runDeferredRows(() => true);
		expect(evaluated).to.equal(CHECKS + 1);
	});

	it('evaluates the checks of a layer that is still open', async () => {
		queue.beginLayer();
		enqueue('main.t', CHECKS);
		await queue.runDeferredRows(() => true);
		expect(evaluated).to.equal(CHECKS);
	});

	it('renames a table onto a name that already has checks', async () => {
		enqueue('main.renamed', 1);
		enqueue('main.t', CHECKS);
		queue.notifyTableRename('main', 't', 'renamed');
		await queue.runDeferredRows(() => true);
		expect(evaluated).to.equal(CHECKS + 1);
	});
});
