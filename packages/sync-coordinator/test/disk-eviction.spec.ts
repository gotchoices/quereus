/**
 * Tests that a local copy is deleted only when the bucket can give everything in it back.
 */

import { expect } from 'chai';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { ChangeSet, SchemaMigration, SyncManager } from '@quereus/sync';
import { CoordinatorService } from '../src/service/coordinator-service.js';
import { StoreManager } from '../src/service/store-manager.js';
import { DEFAULT_CONFIG } from '../src/config/index.js';
import { waitFor } from './_e2e-harness.js';
import { FakeBucket } from './_fake-bucket.js';

const DATABASE_ID = 'db1';
const WRITER = { siteId: new Uint8Array(16).fill(7) };
const READER = { siteId: new Uint8Array(16).fill(9) };

describe('disk eviction with S3', () => {
	let bucket: FakeBucket;
	let rootDir: string;
	let folder: string;
	let services: CoordinatorService[];
	let counter: number;
	let idleMsBefore: string | undefined;

	beforeEach(() => {
		bucket = new FakeBucket();
		bucket.pageSize = 1;
		rootDir = join(tmpdir(), `sync-disk-eviction-${randomUUID()}`);
		folder = join(rootDir, 'main', DATABASE_ID);
		services = [];
		counter = 0;
		idleMsBefore = process.env.DISK_EVICTION_IDLE_MS;
		process.env.DISK_EVICTION_IDLE_MS = '1'; // read by the service's constructor
	});

	afterEach(async () => {
		if (idleMsBefore === undefined) delete process.env.DISK_EVICTION_IDLE_MS;
		else process.env.DISK_EVICTION_IDLE_MS = idleMsBefore;
		await Promise.all(services.map(service => service.shutdown()));
		await rm(rootDir, { recursive: true, force: true });
	});

	/** A server on the disk `disk`. Starting another one on the same disk stands for a restart. */
	async function startServer(disk = 'main'): Promise<CoordinatorService> {
		const service = new CoordinatorService({
			config: { ...DEFAULT_CONFIG, dataDir: join(rootDir, disk) },
			s3Config: { bucket: 'b', region: 'x', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } },
		});
		bucket.attach(service);
		await service.initialize();
		services.push(service);
		return service;
	}

	function changeSet(rows: number[], migrations: Array<Pick<SchemaMigration, 'type' | 'schemaVersion' | 'ddl'>> = []): ChangeSet {
		const hlc = { wallTime: BigInt(Date.now()), counter: ++counter, siteId: WRITER.siteId, opSeq: 0 };
		return {
			siteId: WRITER.siteId,
			transactionId: `t${counter}`,
			hlc: { ...hlc, opSeq: migrations.length + rows.length },
			schemaMigrations: migrations.map((migration, opSeq) => ({ ...migration, schema: 'main', table: 'item', hlc: { ...hlc, opSeq } })),
			changes: rows.map((row, i) => ({
				type: 'column', schema: 'main', table: 'item', pk: [row], column: 'v', value: row,
				hlc: { ...hlc, opSeq: migrations.length + i },
			})),
		};
	}

	/** Push one batch and wait until its uploads have ended, well or badly. */
	async function push(service: CoordinatorService, ...args: Parameters<typeof changeSet>): Promise<void> {
		const { applied } = await service.applyChanges(DATABASE_ID, WRITER, [changeSet(...args)]);
		expect(applied).to.be.greaterThan(0);
		// The fake bucket answers without I/O, so one turn ends the batch upload and starts a due snapshot.
		await new Promise(resolve => setTimeout(resolve, 0));
		await waitFor(
			async () => !service['s3SnapshotStore']!.getState(DATABASE_ID)!.snapshotInProgress,
			{ intervalMs: 5, label: 'the snapshot' },
		);
	}

	async function servedRows(service: CoordinatorService): Promise<unknown[]> {
		const outcome = await service.getChangesSince(DATABASE_ID, READER);
		if (outcome.kind !== 'changes') throw new Error('expected changes');
		return outcome.changeSets
			.flatMap(set => set.changes)
			.map(change => change.type === 'column' ? change.value : change.type)
			.sort();
	}

	/** The rows that the newest snapshot in the bucket holds by itself. */
	async function rowsOfNewestSnapshot(service: CoordinatorService): Promise<unknown[]> {
		const snapshot = await service['s3SnapshotStore']!.downloadLatestSnapshot(DATABASE_ID);
		return snapshot!.chunks
			.flatMap(chunk => chunk.type === 'column-versions' ? chunk.entries : [])
			.map(entry => entry.value)
			.sort();
	}

	/** Let the database idle until its store is closed, and then until it is asked for eviction once. */
	async function runEvictionPass(service: CoordinatorService): Promise<void> {
		const stores = service.storeManager;
		const entry = stores.get(DATABASE_ID);
		if (entry) entry.lastAccess = 0;
		await stores['cleanup']();
		await new Promise(resolve => setTimeout(resolve, 10));
		await stores['cleanup']();
	}

	/** Fail uploads of batches, or of everything. */
	function refuseUploads(part: '/batches/' | '/' = '/batches/'): void {
		bucket.refuses = command => command instanceof PutObjectCommand && command.input.Key!.includes(part);
	}

	/** Leave a folder behind that was written without S3, as another process would. */
	async function leaveFolder(fill: (copy: SyncManager) => Promise<void>): Promise<void> {
		const manager = new StoreManager({ dataDir: join(rootDir, 'main') });
		await fill((await manager.acquire(DATABASE_ID)).syncManager);
		await manager.shutdown();
	}

	it('deletes a copy without a new snapshot when all of its batches were uploaded', async () => {
		const server = await startServer();
		await push(server, [1]);
		await push(server, [2]);

		await runEvictionPass(server);
		expect(existsSync(folder)).to.be.false;
		expect(bucket.keys('/snapshots/')).to.have.length(1);
		expect(await servedRows(server)).to.deep.equal([1, 2]);
	});

	it('uploads a snapshot instead of deleting a copy whose batch upload failed', async () => {
		const server = await startServer();
		await push(server, [1]);
		refuseUploads();
		await push(server, [2]);

		await runEvictionPass(server);
		expect(existsSync(folder)).to.be.true;
		await runEvictionPass(server);
		expect(existsSync(folder)).to.be.false;
		expect(await servedRows(server)).to.deep.equal([1, 2]);
	});

	it('keeps the copy while the snapshot fails as well', async () => {
		const server = await startServer();
		await push(server, [1]);
		refuseUploads('/');
		await push(server, [2]);

		await runEvictionPass(server);
		await runEvictionPass(server);
		expect(existsSync(folder)).to.be.true;
		expect(await servedRows(server)).to.deep.equal([1, 2]);
	});

	it('restores from the newest of several snapshots', async () => {
		const server = await startServer();
		for (const row of [1, 2, 3]) {
			await push(server, [row]);
			await server.createSnapshot(DATABASE_ID);
		}
		for (const key of bucket.keys('/batches/')) bucket.objects.delete(key);

		expect(await servedRows(await startServer('other'))).to.deep.equal([1, 2, 3]);
	});

	describe('after a restart', () => {
		it('covers a batch whose upload failed before it', async () => {
			const first = await startServer();
			await push(first, [1]);
			refuseUploads();
			await push(first, [2]);
			await first.shutdown();

			const second = await startServer();
			expect(await servedRows(second)).to.deep.equal([1, 2]);
			await runEvictionPass(second);
			await runEvictionPass(second);
			expect(existsSync(folder)).to.be.false;
			expect(await servedRows(second)).to.deep.equal([1, 2]);
		});

		it('adds what the bucket holds to an older copy before a snapshot of it is uploaded', async () => {
			const first = await startServer();
			await push(first, [1]);
			await first.shutdown();
			const elsewhere = await startServer('other');
			refuseUploads(); // row 2 reaches the bucket in a snapshot only
			await push(elsewhere, [2]);
			bucket.refuses = () => false;
			await push(elsewhere, [3]); // and row 3 in a batch only
			await elsewhere.shutdown();

			const second = await startServer();
			await push(second, [4]);
			expect(bucket.keys('/snapshots/')).to.have.length(3);
			expect(await rowsOfNewestSnapshot(second)).to.deep.equal([1, 2, 3, 4]);
		});

		it('does not bring rows of a dropped table back from the bucket', async () => {
			const create = (schemaVersion: number) => ({ type: 'create_table' as const, schemaVersion, ddl: 'create table item (id integer primary key, v integer)' });
			const first = await startServer();
			await push(first, [1], [create(1)]);
			refuseUploads();
			await push(first, [], [{ type: 'drop_table', schemaVersion: 2, ddl: 'drop table item' }]);
			await push(first, [2], [create(3)]);
			await first.shutdown();

			const second = await startServer();
			expect(await servedRows(second)).to.deep.equal([2]);
			await runEvictionPass(second);
			expect(await rowsOfNewestSnapshot(second)).to.deep.equal([2]);
		});

		it('deletes an empty copy without a snapshot of it', async () => {
			await push(await startServer('other'), [1]);
			await leaveFolder(async () => {});

			const server = await startServer();
			expect(await servedRows(server)).to.deep.equal([]);
			await runEvictionPass(server);
			await runEvictionPass(server);
			expect(existsSync(folder)).to.be.false;
			expect(bucket.keys('/snapshots/')).to.have.length(1);
			expect(await servedRows(server)).to.deep.equal([1]);
		});

		it('neither uploads nor deletes a copy that holds an unfinished snapshot transfer', async () => {
			const elsewhere = await startServer('other');
			await push(elsewhere, [1]);
			const { chunks } = (await elsewhere['s3SnapshotStore']!.downloadLatestSnapshot(DATABASE_ID))!;
			await leaveFolder(async copy => {
				await copy.applySnapshotStream((async function* () { yield* chunks.slice(0, -1); })());
				expect(await copy.listSnapshotCheckpoints()).to.have.length(1);
			});

			const server = await startServer();
			refuseUploads();
			await push(server, [2]);
			await runEvictionPass(server);
			await runEvictionPass(server);
			expect(existsSync(folder)).to.be.true;
			expect(bucket.keys('/snapshots/')).to.have.length(1);
		});
	});
});
