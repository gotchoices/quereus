/**
 * Pins that a module marking every CHECK of its tables unverified gets what the retired
 * module-wide CHECK flag gave it: the planner lifts nothing from those CHECKs into
 * `TableReferenceNode`'s physical properties (see `planner/nodes/reference.ts`), and the lens
 * prover does not trust their domains. Per-CHECK suppression of the filter fold is pinned by
 * `constraint-verification.spec.ts`.
 */

import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import { MemoryTableModule } from '../../src/vtab/memory/module.js';
import { TableReferenceNode } from '../../src/planner/nodes/reference.js';
import { GlobalScope } from '../../src/planner/scopes/global.js';
import type { LensDeployReport } from '../../src/schema/lens-prover.js';
import { UnverifiedMemoryModule } from '../util/unverified-module.js';

/** Every CHECK unverified; NOT NULL and foreign keys left as declared. */
function uncheckedModule(): UnverifiedMemoryModule {
	return new UnverifiedMemoryModule({ notNull: false, foreignKeys: false });
}

describe('CHECK lift from a module that marks every CHECK unverified', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	function buildReference(vtabModule: MemoryTableModule, tableName = 't'): TableReferenceNode {
		const table = db.schemaManager.findTable(tableName, 'main');
		if (!table) throw new Error(`table main.${tableName} not found`);
		return new TableReferenceNode(new GlobalScope(db.schemaManager), table, vtabModule);
	}

	it('control (memory): equality CHECK (a = b) lifts the EC and the bi-FD as determinations', async () => {
		await db.exec('create table t (id integer primary key, a integer not null, b integer not null, check (a = b)) using memory');
		const phys = buildReference(new MemoryTableModule()).computePhysical([]);
		// Columns: id(0), a(1), b(2). The paired case below asserts none of this lifts.
		expect(phys.equivClasses, 'a≡b EC lifts').to.deep.equal([[1, 2]]);
		// The bi-directional FD {a}↔{b} folds as `kind: 'determination'` — the kind-aware
		// readers (`isUniqueDeterminant`) never read a determination as a uniqueness claim,
		// so `select a, b` cannot read {a} as a key over the duplicate (a=b) rows.
		const fds = phys.fds ?? [];
		const aToB = fds.find(fd => fd.determinants.length === 1 && fd.determinants[0] === 1 && fd.dependents.includes(2));
		const bToA = fds.find(fd => fd.determinants.length === 1 && fd.determinants[0] === 2 && fd.dependents.includes(1));
		expect(aToB?.kind, 'a→b folds as a determination').to.equal('determination');
		expect(bToA?.kind, 'b→a folds as a determination').to.equal('determination');
	});

	it('every CHECK unverified: equality CHECK (a = b) lifts no EC, FD, binding or domain', async () => {
		const module = uncheckedModule();
		db.registerModule('unchecked', module);
		await db.exec('create table t (id integer primary key, a integer not null, b integer not null, check (a = b)) using unchecked');
		const phys = buildReference(module).computePhysical([]);
		expect(phys.equivClasses, 'no EC lift').to.be.undefined;
		expect(phys.constantBindings, 'no binding lift').to.be.undefined;
		expect(phys.domainConstraints, 'no domain lift').to.be.undefined;
		// `fds` is still seeded from the PK; no a↔b FD may come from the CHECK.
		const fds = phys.fds ?? [];
		const hasAtoB = fds.some(fd => fd.determinants.length === 1 && fd.determinants[0] === 1 && fd.dependents.length === 1 && fd.dependents[0] === 2);
		const hasBtoA = fds.some(fd => fd.determinants.length === 1 && fd.determinants[0] === 2 && fd.dependents.length === 1 && fd.dependents[0] === 1);
		expect(hasAtoB, 'no a→b FD').to.be.false;
		expect(hasBtoA, 'no b→a FD').to.be.false;
	});
});

describe('lens prover: basis CHECK domain from a module that marks every CHECK unverified', () => {
	let db: Database;

	beforeEach(() => { db = new Database(); });
	afterEach(async () => { await db.close(); });

	/**
	 * Deploys the bijective-enumeration shape from
	 * test/logic/55.5-lens-authored-inverse.sqllogic § 6 over a basis table on
	 * the given module: `upper(code)` forward, `lower(new.grp)` inverse —
	 * bijective between the basis CHECK domain ('a','b','c') and the logical
	 * CHECK domain ('A','B','C') whenever both domains are trusted.
	 */
	async function deployBijectiveLens(moduleName: string): Promise<LensDeployReport> {
		await db.exec(`create table Item (id integer primary key, code text not null check (code in ('a', 'b', 'c'))) using ${moduleName}`);
		await db.exec("declare logical schema x { table Item (id integer primary key, grp text null check (grp in ('A', 'B', 'C'))) }");
		await db.exec('declare lens for x over main { view Item as select id, upper(code) as grp with inverse (code = lower(new.grp)) from main.Item }');
		await db.exec('apply schema x');
		const report = db.declaredSchemaManager.getDeployedLensReport('x');
		expect(report, 'deploy report for x').to.not.be.undefined;
		return report!;
	}

	it('control (memory): the bijective enumeration suppresses lens.getput-lossy', async () => {
		const report = await deployBijectiveLens('memory');
		expect(report.warnings.map(w => w.code), 'forward proved injective over the trusted basis domain').to.not.include('lens.getput-lossy');
	});

	it('every basis CHECK unverified: the injectivity proof must not certify, the advisory stands', async () => {
		db.registerModule('unchecked', uncheckedModule());
		const report = await deployBijectiveLens('unchecked');
		// Basis rows may sit outside the unverified CHECK's domain, so the enumeration
		// cannot witness the bijection: GetPut stays surrendered.
		const lossy = report.warnings.filter(w => w.code === 'lens.getput-lossy');
		expect(lossy.length, 'advisory stands').to.equal(1);
		expect(lossy[0].site.column, 'sited at the authored column').to.equal('grp');
	});
});
