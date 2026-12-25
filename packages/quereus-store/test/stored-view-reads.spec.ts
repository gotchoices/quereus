/** Which names a materialized view reads, worked out from its catalog entry alone. */

import { describe, it } from 'mocha';
import { expect } from 'chai';
import {
	buildCatalogKey,
	buildMaterializedViewCatalogKey,
	buildViewCatalogKey,
} from '../src/common/key-builder.js';
import { StoredViewReads } from '../src/common/stored-view-reads.js';

const TABLE = { key: buildCatalogKey('main', 'src'), ddl: 'create table main.src (id integer primary key) using store' };

const maintained = (body: string): { key: Uint8Array; ddl: string } => ({
	key: buildMaterializedViewCatalogKey('main', 'mv'),
	ddl: `create table main.mv (id integer primary key) using store maintained as ${body}`,
});

const plainView = (name: string, body: string): { key: Uint8Array; ddl: string } => ({
	key: buildViewCatalogKey('main', name),
	ddl: `create view main.${name} as ${body}`,
});

describe('StoredViewReads', () => {
	const CASES = [
		{
			what: 'a body whose names are all in the catalog',
			entries: [maintained('select id from main.src')],
			readsAnything: false,
		},
		{
			what: 'plain views that read each other',
			entries: [
				maintained('select id from p1'),
				plainView('p1', 'select id from p2'),
				plainView('p2', 'select id from p1'),
			],
			readsAnything: false,
		},
		{
			what: 'a table qualified with a schema that does not hold it',
			entries: [maintained('select id from other.src')],
			readsAnything: true,
		},
		{
			what: 'a plain view that names something the catalog does not hold',
			entries: [maintained('select id from p1'), plainView('p1', 'select id from missing')],
			readsAnything: true,
		},
		{
			what: 'a plain view that does not parse',
			entries: [maintained('select id from p1'), plainView('p1', 'select from where')],
			readsAnything: true,
		},
	];

	for (const { what, entries, readsAnything } of CASES) {
		it(`${readsAnything ? 'counts any write' : 'does not count a write to another table'} given ${what}`, () => {
			const reads = new StoredViewReads([TABLE, ...entries]);
			expect(reads.mayRead('main.mv', new Set(['unrelated']))).to.equal(readsAnything);
		});
	}
});
