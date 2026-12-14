/**
 * The memory module's content store (`src/vtab/memory/content-store.ts`).
 *
 * The conformance suite IS the contract, so most of the checking here is one call. The tests
 * beside it cover what the suite cannot reach: that the module nobody configured has a store at
 * all, that only COMMITTED rows keep content alive ([L3], which the suite's `addReference` hook
 * is defined as a commit and so cannot test), that the live set is a union over every table of
 * the module instance, and the one option with state behind it — `maxTotalBytes`, whose budget
 * only comes back if a sweep returns it.
 */

import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { ContentUnavailableError, type QuereusError } from '../../src/common/errors.js';
import { StatusCode } from '../../src/common/types.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import { memoryContentReference, type MemoryContentStore } from '../../src/vtab/memory/content-store.js';
import { runContentStoreConformance, type ContentStoreUnderTest } from '../../src/vtab/test-support/content-store-conformance.js';

/** Short enough that nothing waits on it, and the clock below is advanced rather than awaited. */
const HOLDING_PERIOD_MS = 60_000;

/** Registered beside the `Database`'s own default memory module, so the two cannot interfere. */
const MODULE_NAME = 'memcontent';

/**
 * Content no conformance case stores. A case's bytes start with its seed as a little-endian
 * 32-bit stamp and the seeds are small multiples of 1000, so this text's first four bytes
 * ('unhe' ⇒ 1,701,277,813) can be no case's.
 */
const UNHELD_CONTENT = new TextEncoder().encode('unheld by the memory content store');

function bytesOfLength(length: number, from = 0): Uint8Array {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) bytes[i] = (from + i * 31 + (i >> 8)) & 0xFF;
	return bytes;
}

/** One chunk, which is all these tests need — the chunking rules are the suite's to check. */
async function* wholeContent(bytes: Uint8Array): AsyncIterable<Uint8Array> {
	yield bytes;
}

async function readWhole(store: MemoryContentStore, ref: string): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of store.read(ref)) {
		chunks.push(new Uint8Array(chunk));
		total += chunk.length;
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}

/** A database whose `MODULE_NAME` tables keep content in a store with an advanceable clock. */
interface Fixture {
	db: Database;
	module: MemoryTableModule;
	store: MemoryContentStore;
	/** Moves the clock past the holding period of everything stored so far. */
	expireHolding(): void;
}

async function createFixture(tables: readonly string[]): Promise<Fixture> {
	let clock = 1_000_000;
	const db = new Database();
	const module = new MemoryTableModule(undefined, {
		holdingPeriodMs: HOLDING_PERIOD_MS,
		now: () => clock,
	});
	db.registerModule(MODULE_NAME, module);
	for (const table of tables) {
		await db.exec(`create table ${table} using ${MODULE_NAME}`);
	}
	const first = tables[0].split(/[\s(]/)[0];
	return {
		db,
		module,
		store: module.getContentStore(db, 'main', first)!,
		expireHolding: () => { clock += HOLDING_PERIOD_MS + 1; },
	};
}

async function expectReclaimed(store: MemoryContentStore, ref: string, what: string): Promise<void> {
	expect((await store.stat(ref)).locality, `stat ${what}`).to.equal('unknown');
	try {
		await readWhole(store, ref);
		expect.fail(`a read ${what} completed; expected a ContentUnavailableError`);
	} catch (e) {
		expect(e, `a read ${what}`).to.be.instanceOf(ContentUnavailableError);
	}
}

async function expectStillHeld(store: MemoryContentStore, ref: string, content: Uint8Array, what: string): Promise<void> {
	expect((await store.stat(ref)).locality, `stat ${what}`).to.equal('here');
	expect(Array.from(await readWhole(store, ref)), `a read ${what}`).to.deep.equal(Array.from(content));
}

describe('the memory module\'s content store', () => {
	it('passes the content-store conformance suite', async () => {
		const databases: Database[] = [];
		try {
			const result = await runContentStoreConformance({
				// Above the store's 65,536-byte block size, so a range crosses a block boundary.
				largeContentBytes: 262144,
				createStore: async (): Promise<ContentStoreUnderTest> => {
					let clock = 1_000_000;
					const db = new Database();
					databases.push(db);
					const module = new MemoryTableModule(undefined, {
						holdingPeriodMs: HOLDING_PERIOD_MS,
						now: () => clock,
					});
					db.registerModule(MODULE_NAME, module);
					// A reference column as the PRIMARY KEY, which the contract permits and the
					// engine keys BINARY (see `types/content-reference-type.ts`).
					await db.exec(`create table Held (Content contentref primary key) using ${MODULE_NAME}`);
					const store = module.getContentStore(db, 'main', 'Held')!;
					return {
						store,
						unheldReference: memoryContentReference(UNHELD_CONTENT),
						malformedReference: 'definitely-not-a-content-reference',
						lifetime: {
							reclaim: () => store.reclaim(),
							expireHolding: async () => { clock += HOLDING_PERIOD_MS + 1; },
							addReference: ref => db.exec('insert into Held (Content) values (?)', [ref]),
							removeReference: ref => db.exec('delete from Held where Content = ?', [ref]),
						},
						transaction: {
							begin: () => db.exec('begin'),
							rollback: () => db.exec('rollback'),
						},
						dispose: () => db.close(),
					};
				},
			});

			// Named exactly, so a later change that quietly drops a hook — or quietly gains the
			// integrity check or the durability this store does not have — is caught here.
			expect(result.skipped.map(s => s.name)).to.deep.equal([
				'read: damaged content',
				'read: after a restart',
			]);
			expect(result.skipped[0].reason).to.contain('damage');
			expect(result.skipped[1].reason).to.contain('reopen');
			expect(result.passed).to.have.lengthOf(28);
		} finally {
			// `dispose` closes each case's database; this is the belt for a case that failed
			// before its subject was built.
			for (const db of databases) await db.close();
		}
	});

	it('is there on the memory module a plain Database constructs', async () => {
		const db = new Database();
		try {
			await db.exec('create table Attachment (Id integer primary key, Name text, Content contentref)');
			const store = db.getTable('main', 'Attachment')!.getContentStore()!;

			const content = bytesOfLength(5000);
			const { ref, size } = await store.put(wholeContent(content));
			expect(size).to.equal(content.length);
			// The exported helper is a host's way to name content before putting it, so it has to
			// derive what `put` derives; nothing else checks the two agree.
			expect(ref).to.equal(memoryContentReference(content));
			await db.exec('insert into Attachment (Id, Name, Content) values (?, ?, ?)', [1, 'photo.jpg', ref]);

			const row = await db.get('select Content from Attachment where Id = ?', [1]);
			expect(row?.Content).to.equal(ref);

			const chunks: number[] = [];
			for await (const chunk of store.read(String(row!.Content))) chunks.push(...chunk);
			expect(chunks).to.deep.equal(Array.from(content));
		} finally {
			await db.close();
		}
	});

	it('passes on a source failure even when releasing the source fails too', async () => {
		const db = new Database();
		const module = new MemoryTableModule(undefined, { holdingPeriodMs: HOLDING_PERIOD_MS, now: () => 1_000_000 });
		db.registerModule(MODULE_NAME, module);
		try {
			await db.exec(`create table Held (Content contentref primary key) using ${MODULE_NAME}`);
			const store = module.getContentStore(db, 'main', 'Held')!;
			// [P5] is about what the caller sees: the source's own failure, not the secondary one
			// from closing it. An async generator can reject from `return()` — a `finally` that
			// throws is enough — so the two really can arrive together.
			const source: AsyncIterable<Uint8Array> = {
				[Symbol.asyncIterator]: () => ({
					next: () => Promise.reject(new Error('the source failed')),
					return: () => Promise.reject(new Error('closing the source failed')),
				}),
			};
			const err = await store.put(source).then(() => undefined, (e: unknown) => e as Error);
			expect(err?.message).to.equal('the source failed');
		} finally {
			await db.close();
		}
	});

	it('keeps content a committed row references, and nothing for an uncommitted one', async () => {
		const { db, store, expireHolding } = await createFixture(['Held (Content contentref primary key)']);
		try {
			const content = bytesOfLength(2048, 7);

			const uncommitted = await store.put(wholeContent(content));
			await db.exec('begin');
			await db.exec('insert into Held (Content) values (?)', [uncommitted.ref]);
			expireHolding();
			await store.reclaim();
			await expectReclaimed(store, uncommitted.ref, 'of content only an uncommitted row references');
			await db.exec('rollback');

			const committed = await store.put(wholeContent(content));
			expect(committed.ref).to.equal(uncommitted.ref);
			await db.exec('insert into Held (Content) values (?)', [committed.ref]);
			expireHolding();
			await store.reclaim();
			await expectStillHeld(store, committed.ref, content, 'of content a committed row references');
		} finally {
			await db.close();
		}
	});

	it('refuses a put past maxTotalBytes, and accepts one once a sweep has made room', async () => {
		let clock = 1_000_000;
		const db = new Database();
		const module = new MemoryTableModule(undefined, {
			holdingPeriodMs: HOLDING_PERIOD_MS,
			now: () => clock,
			maxTotalBytes: 4000,
		});
		db.registerModule(MODULE_NAME, module);
		try {
			await db.exec(`create table Held (Content contentref primary key) using ${MODULE_NAME}`);
			const store = module.getContentStore(db, 'main', 'Held')!;

			const first = await store.put(wholeContent(bytesOfLength(3000)));
			const err = await store.put(wholeContent(bytesOfLength(3000, 1))).then(
				() => undefined,
				(e: unknown) => e as QuereusError,
			);
			expect(err?.code, 'a put past the limit').to.equal(StatusCode.FULL);

			// The limit is charged against what the store still HOLDS, so reclaiming the first
			// content has to give the budget back — the one thing `totalBytes` is for.
			clock += HOLDING_PERIOD_MS + 1;
			await store.reclaim();
			await expectReclaimed(store, first.ref, 'of the content that filled the store');
			const second = await store.put(wholeContent(bytesOfLength(3000, 1)));
			expect((await store.stat(second.ref)).locality).to.equal('here');
		} finally {
			await db.close();
		}
	});

	it('keeps content while any table of the module instance references it', async () => {
		const { db, store, expireHolding } = await createFixture([
			'A (Id integer primary key, Content contentref)',
			'B (Id integer primary key, Content contentref)',
		]);
		try {
			const content = bytesOfLength(3333, 19);
			const { ref } = await store.put(wholeContent(content));
			await db.exec('insert into A (Id, Content) values (1, ?)', [ref]);
			await db.exec('insert into B (Id, Content) values (1, ?)', [ref]);

			await db.exec('delete from A where Id = 1');
			expireHolding();
			await store.reclaim();
			await expectStillHeld(store, ref, content, 'of content the second table still references');

			await db.exec('delete from B where Id = 1');
			expireHolding();
			await store.reclaim();
			await expectReclaimed(store, ref, 'of content no table references any more');
		} finally {
			await db.close();
		}
	});
});
