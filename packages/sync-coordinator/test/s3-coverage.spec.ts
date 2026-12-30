/**
 * Tests for the record of what the bucket holds of each local copy.
 */

import { expect } from 'chai';
import { S3Coverage } from '../src/service/s3-coverage.js';

const DATABASE_ID = 'db1';

describe('S3Coverage', () => {
	it('does not count a batch as covered by a snapshot that was already reading', () => {
		const coverage = new S3Coverage();
		coverage.restored(DATABASE_ID);

		coverage.batchApplied(DATABASE_ID);
		const firstUploaded = coverage.snapshotStarted(DATABASE_ID);
		coverage.batchApplied(DATABASE_ID);
		firstUploaded();
		expect(coverage.isCovered(DATABASE_ID)).to.be.false;

		coverage.snapshotStarted(DATABASE_ID)();
		expect(coverage.isCovered(DATABASE_ID)).to.be.true;
	});
});
