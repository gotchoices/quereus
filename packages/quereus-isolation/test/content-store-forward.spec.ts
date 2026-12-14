/**
 * The memory module's content store behind `IsolationModule`.
 *
 * Two things must hold, and the second is the reason the first is not trivial. The wrapper
 * forwards `getContentStore` only when the wrapped module has one, so wrapping memory now
 * exposes memory's store. But the wrapper's OWN per-connection overlay is a private
 * `MemoryTableModule`, which also has a store now — a second, separate one. Nothing asks the
 * overlay for it, and the overlay's uncommitted rows belong to that other instance's tables, so
 * they cannot keep the wrapped module's content alive: content referenced only by a row staged
 * in an open transaction is reclaimed, and stays alive once the transaction commits
 * (docs/module-content-store.md [L3]).
 */

import { describe, it } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule } from '@quereus/quereus';
import { IsolationModule } from '../src/index.js';

const HOLDING_PERIOD_MS = 60_000;

describe('content store behind the isolation wrapper', () => {
	it('forwards the wrapped memory store, whose liveness the overlay does not feed', async () => {
		let clock = 1_000_000;
		const memory = new MemoryTableModule(undefined, {
			holdingPeriodMs: HOLDING_PERIOD_MS,
			now: () => clock,
		});
		const db = new Database();
		db.registerModule('isolated', new IsolationModule({ underlying: memory }));
		try {
			await db.exec('create table Held (Content contentref primary key) using isolated');

			const store = memory.getContentStore(db, 'main', 'Held');
			expect(store, 'the wrapped memory module has a store for the table').to.not.be.undefined;
			expect(db.getTable('main', 'Held')!.getContentStore(), 'the wrapper forwards that same store').to.equal(store);

			const content = new Uint8Array(1024).fill(0xA7);
			const staged = await store!.put((async function* () { yield content; })());

			// Staged in the wrapper's overlay, where the memory module cannot see it.
			await db.exec('begin');
			await db.exec('insert into Held (Content) values (?)', [staged.ref]);
			clock += HOLDING_PERIOD_MS + 1;
			await store!.reclaim();
			expect((await store!.stat(staged.ref)).locality, 'content only an uncommitted row references').to.equal('unknown');
			await db.exec('rollback');

			// Committed through the wrapper, so the memory module's committed rows hold it.
			const committed = await store!.put((async function* () { yield content; })());
			await db.exec('insert into Held (Content) values (?)', [committed.ref]);
			clock += HOLDING_PERIOD_MS + 1;
			await store!.reclaim();
			expect((await store!.stat(committed.ref)).locality, 'content a committed row references').to.equal('here');

			const read: number[] = [];
			for await (const chunk of store!.read(committed.ref)) read.push(...chunk);
			expect(read, 'the content read back through the wrapper\'s store').to.deep.equal(Array.from(content));
		} finally {
			await db.close();
		}
	});
});
