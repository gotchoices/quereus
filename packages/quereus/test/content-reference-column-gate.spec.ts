/**
 * The rule that a column of a reference type — one whose values name content kept outside the
 * row — may be declared only on a table whose module has a content store
 * (docs/module-content-store.md § Where a reference column may be declared).
 *
 * Four statements are checked, and three things must NOT be: a table with a store treats the
 * column as ordinary text throughout, a reopened catalog still opens, and a derived table
 * (materialized view / maintained table) is not refused. Most tests here are one of those
 * branches, declaring the column with a module's own reference type; the two `contentref`
 * cases cover the engine's built-in one, which has its own declaration to pin as well as the
 * same gate to reach.
 */

import { expect } from 'chai';
import { Database } from '../src/core/database.js';
import { StatusCode } from '../src/common/types.js';
import { QuereusError } from '../src/common/errors.js';
import { registerType } from '../src/types/registry.js';
import { PhysicalType } from '../src/types/logical-type.js';
import { MemoryTableModule } from '../src/vtab/memory/module.js';
import type { AnyVirtualTableModule } from '../src/vtab/module.js';
import type { ContentStore } from '../src/vtab/content-store.js';

/**
 * The reference type these tests declare columns with. The type registry is process-wide, so
 * the name must be used by no other spec. `supportedCollations: []` keeps a case-insensitive
 * collation off a reference column, as the docs require.
 */
const REF_TYPE_NAME = 'gate_ref';
registerType({
	name: REF_TYPE_NAME,
	physicalType: PhysicalType.TEXT,
	contentReference: true,
	supportedCollations: [],
	version: '1',
});

/**
 * The members forwarded to an inner `MemoryTableModule`, named one by one rather than spread:
 * the memory module is expected to gain a content store of its own, and a fixed list stays
 * without one. Not a `MemoryTableModule` subclass either, so the engine's memory-specific
 * fast paths are not taken.
 */
function makeStorelessModule(): AnyVirtualTableModule {
	const inner = new MemoryTableModule();
	return {
		concurrencyMode: inner.concurrencyMode,
		create: inner.create.bind(inner),
		connect: inner.connect.bind(inner),
		destroy: inner.destroy.bind(inner),
		getCapabilities: inner.getCapabilities.bind(inner),
		getBestAccessPlan: inner.getBestAccessPlan.bind(inner),
		alterTable: inner.alterTable.bind(inner),
		renameTable: inner.renameTable.bind(inner),
		createIndex: inner.createIndex.bind(inner),
		dropIndex: inner.dropIndex.bind(inner),
		getBackingHost: inner.getBackingHost.bind(inner),
	};
}

/** The same module with a content store. Presence of the method is the whole capability. */
function makeStoreModule(store: ContentStore): AnyVirtualTableModule {
	return { ...makeStorelessModule(), getContentStore: () => store };
}

/** No test reaches the store's methods — the engine never calls them, and neither do these. */
const STUB_STORE: ContentStore = {
	put: () => { throw new Error('the gate must not store content'); },
	stat: () => { throw new Error('the gate must not stat content'); },
	read: () => { throw new Error('the gate must not read content'); },
};

describe('a reference column needs a content store', () => {
	let db: Database;

	beforeEach(() => {
		db = new Database();
		db.registerModule('storeless', makeStorelessModule());
		db.registerModule('withstore', makeStoreModule(STUB_STORE));
	});

	afterEach(async () => {
		await db.close();
	});

	/** Runs `sql`, asserts it was refused with `code`, and hands back the error to inspect. */
	const refusalWith = async (sql: string, code: StatusCode): Promise<QuereusError> => {
		try {
			await db.exec(sql);
		} catch (e) {
			expect(e, `expected a QuereusError from: ${sql}`).to.be.instanceOf(QuereusError);
			expect((e as QuereusError).code, `wrong status code from: ${sql}`).to.equal(code);
			return e as QuereusError;
		}
		expect.fail(`expected a refusal from: ${sql}`);
	};

	/** The gate's own refusal — every DDL site here raises UNSUPPORTED. */
	const refusal = (sql: string): Promise<QuereusError> => refusalWith(sql, StatusCode.UNSUPPORTED);

	it('refuses CREATE TABLE and leaves no table behind', async () => {
		const err = await refusal(
			`create table Attachment (Id integer primary key, Content ${REF_TYPE_NAME}) using storeless`,
		);
		expect(err.message).to.contain('Content');
		expect(err.message).to.contain('storeless');
		expect(db.schemaManager.getTable('main', 'Attachment')).to.be.undefined;
	});

	it('treats a reference column as ordinary text when the module has a store', async () => {
		await db.exec(
			`create table Doc (Content ${REF_TYPE_NAME} primary key, Name text, Alt ${REF_TYPE_NAME} null unique) using withstore`,
		);
		await db.exec('create index DocName on Doc (Name)');
		await db.exec(`insert into Doc values ('ref-a', 'first', 'alt-a'), ('ref-b', 'second', 'alt-b')`);

		expect(await db.prepare('select Name from Doc where Content = ?').get(['ref-b']))
			.to.deep.equal({ Name: 'second' });
		expect(await db.prepare('select Name from Doc where Alt = ?').get(['alt-a']))
			.to.deep.equal({ Name: 'first' });
		// The one end-to-end check that `Database.getTable` routes to the module's store.
		expect(db.getTable('main', 'Doc')!.getContentStore()).to.equal(STUB_STORE);
	});

	/**
	 * The engine's own reference type (docs/module-content-store.md § The standard type,
	 * `contentref`). This pair is the only end-to-end proof that it is registered, is TEXT,
	 * carries the flag, and reaches the same gate a module's own type does — one behaviour, two
	 * sides. Before it became a built-in the name resolved by affinity to BLOB, so the accept
	 * case asserts the column really got the reference type rather than passing as a blob one.
	 */
	it('refuses the built-in contentref type when the module has no store', async () => {
		const err = await refusal(
			'create table Attachment (Id integer primary key, Content contentref) using storeless',
		);
		expect(err.message).to.contain('Content');
		expect(err.message).to.contain(`'contentref'`);
		expect(err.message).to.contain('storeless');
		expect(db.schemaManager.getTable('main', 'Attachment')).to.be.undefined;
	});

	it('accepts the built-in contentref type where there is a store', async () => {
		await db.exec('create table Attachment (Id integer primary key, Content contentref null) using withstore');
		const content = db.schemaManager.getTable('main', 'Attachment')!.columns[1];
		expect(content.logicalType.contentReference).to.be.true;
		expect(content.logicalType.physicalType).to.equal(PhysicalType.TEXT);

		await db.exec(`insert into Attachment values (1, 'ref-a'), (2, null)`);
		expect(await db.prepare('select Content from Attachment where Id = 1').get())
			.to.deep.equal({ Content: 'ref-a' });
		expect(await db.prepare('select Id from Attachment where Content = ?').get(['ref-a']))
			.to.deep.equal({ Id: 1 });
		expect(await db.prepare('select Content from Attachment where Id = 2').get())
			.to.deep.equal({ Content: null });

		// The type declares no `parse`, so a non-text value is refused rather than stringified
		// into something reference-shaped — the one spec guarantee nothing else here pins.
		await refusalWith('insert into Attachment values (3, 42)', StatusCode.MISMATCH);
	});

	it('refuses ADD COLUMN without a store and changes nothing', async () => {
		await db.exec('create table T (Id integer primary key, Name text null) using storeless');
		const err = await refusal(`alter table T add column Content ${REF_TYPE_NAME} null`);
		expect(err.message).to.contain('Content');
		expect(err.message).to.contain('storeless');
		expect(db.schemaManager.getTable('main', 'T')!.columns.map(c => c.name)).to.deep.equal(['Id', 'Name']);

		await db.exec('create table S (Id integer primary key) using withstore');
		await db.exec(`alter table S add column Content ${REF_TYPE_NAME} null`);
		expect(db.schemaManager.getTable('main', 'S')!.columns.map(c => c.name)).to.deep.equal(['Id', 'Content']);
	});

	it('refuses SET DATA TYPE without a store and leaves the column typed as it was', async () => {
		await db.exec('create table T (Id integer primary key, Note text null) using storeless');
		await refusal(`alter table T alter column Note set data type ${REF_TYPE_NAME}`);
		const note = db.schemaManager.getTable('main', 'T')!.columns[1];
		expect(note.logicalType.contentReference).to.be.undefined;
		expect(note.logicalType.name.toLowerCase()).to.equal('text');
	});

	it('still opens a stored catalog whose column became a reference column', async () => {
		// Establish the table first so the inner memory module has a definition to connect to —
		// the reopen-in-memory pattern of `schema/declaration-determinism-import.spec.ts`.
		await db.exec('create table Old (Id integer primary key, Content text) using storeless');
		await db.schemaManager.importCatalog([
			`create table Old (Id integer primary key, Content ${REF_TYPE_NAME}) using storeless`,
		]);

		const reopened = db.schemaManager.getTable('main', 'Old')!;
		expect(reopened.columns[1].logicalType.contentReference).to.be.true;
		expect(db.getTable('main', 'Old')!.getContentStore()).to.be.undefined;

		await db.exec(`insert into Old values (1, 'ref-a')`);
		expect(await db.prepare('select Content from Old where Id = 1').get()).to.deep.equal({ Content: 'ref-a' });

		// A NEW declaration on that table is checked like any other.
		await refusal(`alter table Old add column More ${REF_TYPE_NAME} null`);
	});

	it('allows a derived table over a reference column but refuses DROP MAINTAINED', async () => {
		await db.exec(`create table Src (Id integer primary key, Content ${REF_TYPE_NAME}) using withstore`);

		await db.exec('create materialized view RefView using storeless as select Id, Content from Src');
		// Without this the test would pass on a derived table that never got the reference type.
		expect(db.schemaManager.getTable('main', 'RefView')!.columns[1].logicalType.contentReference).to.be.true;

		await db.exec(
			`create table RefCopy (Id integer primary key, Content ${REF_TYPE_NAME}) using storeless `
				+ 'maintained as select Id, Content from Src',
		);

		const err = await refusal('alter table RefCopy drop maintained');
		expect(err.message).to.contain('Content');
		expect(err.message).to.contain('storeless');
		expect(db.schemaManager.getTable('main', 'RefCopy')!.derivation).to.not.be.undefined;
	});
});
