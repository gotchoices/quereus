import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IndexedDBStore } from '@quereus/plugin-indexeddb';
import { generateSiteId, type SyncManager } from '@quereus/sync';
import type { QuereusWorkerAPI } from '../worker/types.js';
import '../worker/quereus.worker.js';

// The worker module exposes its one instance on load and exports nothing.
const exposed: { worker?: QuereusWorkerAPI } = vi.hoisted(() => ({}));
vi.mock('comlink', () => ({ expose: (worker: QuereusWorkerAPI) => { exposed.worker = worker; } }));

describe('closing the worker', () => {
	const worker = exposed.worker!;

	async function start(): Promise<void> {
		await worker.initialize();
		await worker.setStorageModule('sync');
	}

	/** Unrecorded transactions the last run left. */
	async function notesLeft(): Promise<number> {
		const metadata = await IndexedDBStore.openForTable('quoomb', 'sync_meta');
		const encoder = new TextEncoder();
		let count = 0;
		for await (const _entry of metadata.iterate({ gte: encoder.encode('pc:'), lt: encoder.encode('pc;') })) count++;
		await metadata.close();
		return count;
	}

	it('records the write before it, and takes none after it', async () => {
		await start();
		await worker.executeStatement('create table tasks (id integer primary key, title text)');
		await worker.executeStatement(`insert into tasks values (1, 'old')`);
		await worker.executeStatement(`update tasks set title = 'new' where id = 1`);
		const closed = worker.close();
		await expect(worker.executeStatement('delete from tasks')).rejects.toThrow('not initialized');
		await closed;
		expect(await notesLeft()).toBe(0);

		await start();
		const { syncManager } = worker as unknown as { syncManager: SyncManager };
		const sets = await syncManager.getChangesToPush(generateSiteId());
		const titles = sets.flatMap(set => set.changes).flatMap(change => change.type === 'column' && change.column === 'title' ? [change.value] : []);
		expect(titles).toEqual(['new']);
		await worker.close();
	});
});
