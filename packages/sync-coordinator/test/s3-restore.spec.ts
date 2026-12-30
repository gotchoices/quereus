/**
 * Tests for restoring a database that this server has no local copy of.
 */

import { expect } from 'chai';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { ChangeSet } from '@quereus/sync';
import { CoordinatorService } from '../src/service/coordinator-service.js';
import { StoreUnavailableError } from '../src/service/store-manager.js';
import { DEFAULT_CONFIG } from '../src/config/index.js';
import { waitFor } from './_e2e-harness.js';
import { FakeBucket } from './_fake-bucket.js';

const DATABASE_ID = 'db1';
const WRITER = { siteId: new Uint8Array(16).fill(7) };
const READER = { siteId: new Uint8Array(16).fill(9) };

describe('S3 restore', () => {
  let bucket: FakeBucket;
  let rootDir: string;
  let services: CoordinatorService[];
  let counter: number;

  beforeEach(() => {
    bucket = new FakeBucket();
    rootDir = join(tmpdir(), `sync-s3-restore-${randomUUID()}`);
    services = [];
    counter = 0;
  });

  afterEach(async () => {
    await Promise.all(services.map(service => service.shutdown()));
    await rm(rootDir, { recursive: true, force: true });
  });

  /** A server on a machine of its own: no local copy, same bucket. */
  async function startServer(): Promise<CoordinatorService> {
    const service = new CoordinatorService({
      config: { ...DEFAULT_CONFIG, dataDir: join(rootDir, randomUUID()) },
      s3Config: { bucket: 'b', region: 'x', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } },
    });
    bucket.attach(service);
    await service.initialize();
    services.push(service);
    return service;
  }

  /** Push rows as one batch and wait until the bucket holds the expected objects. */
  async function push(service: CoordinatorService, rows: number[], uploaded: { batches: number; snapshots: number }): Promise<void> {
    const hlc = { wallTime: BigInt(Date.now()), counter: ++counter, siteId: WRITER.siteId, opSeq: 0 };
    const changeSet: ChangeSet = {
      siteId: WRITER.siteId,
      transactionId: `t${counter}`,
      hlc,
      schemaMigrations: [],
      changes: rows.map((row, opSeq) => ({
        type: 'column', schema: 'main', table: 'item', pk: [row], column: 'v', value: row, hlc: { ...hlc, opSeq },
      })),
    };
    await service.applyChanges(DATABASE_ID, WRITER, [changeSet]);
    // Uploads run in the background.
    await waitFor(
      async () => bucket.keys('/batches/').length >= uploaded.batches && bucket.keys('/snapshots/').length >= uploaded.snapshots,
      { intervalMs: 5, label: 'the uploads' },
    );
  }

  async function servedRows(service: CoordinatorService): Promise<unknown[]> {
    const outcome = await service.getChangesSince(DATABASE_ID, READER);
    if (outcome.kind !== 'changes') throw new Error('expected changes');
    return outcome.changeSets
      .flatMap(changeSet => changeSet.changes)
      .map(change => change.type === 'column' ? change.value : change.type)
      .sort();
  }

  async function serveError(service: CoordinatorService): Promise<unknown> {
    return servedRows(service).then(() => undefined, (err: unknown) => err);
  }

  it('serves nothing until snapshot and batches have both arrived, and then everything', async () => {
    const origin = await startServer();
    await push(origin, [1, 2, 3], { batches: 1, snapshots: 1 });
    await push(origin, [4], { batches: 2, snapshots: 1 });

    const restored = await startServer();
    bucket.refuses = () => true;
    expect(await serveError(restored)).to.be.instanceOf(StoreUnavailableError);
    bucket.refuses = command => command instanceof GetObjectCommand && command.input.Key!.includes('/batches/');
    expect(await serveError(restored)).to.be.instanceOf(StoreUnavailableError);
    bucket.refuses = () => false;
    expect(await servedRows(restored)).to.deep.equal([1, 2, 3, 4]);

    // The next snapshot is made from this copy, so it has to be complete as well.
    await push(restored, [5], { batches: 3, snapshots: 2 });
    expect(await servedRows(await startServer())).to.deep.equal([1, 2, 3, 4, 5]);
  });

  it('replays every batch of a database that has no snapshot yet', async () => {
    const origin = await startServer();
    await push(origin, [1], { batches: 1, snapshots: 1 });
    await push(origin, [2], { batches: 2, snapshots: 1 });
    for (const key of bucket.keys('/snapshots/')) bucket.objects.delete(key);

    expect(await servedRows(await startServer())).to.deep.equal([1, 2]);
  });
});
