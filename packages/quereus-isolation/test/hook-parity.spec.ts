/**
 * Hook-presence parity between a backend registered bare and the same backend behind
 * `IsolationModule`.
 *
 * **The invariant.** For every schema-change statement, a backend behind the wrapper gives the
 * same accept-or-refuse outcome, the same error code and text, and the same resulting catalog
 * as that backend registered bare. Stated for statements run with nothing staged in the
 * wrapper; with rows staged in an open transaction the wrapper may additionally refuse or
 * report extra row states, which is its own job and is covered by
 * `alter-table-conformance.spec.ts` and `isolation-layer.spec.ts`.
 *
 * The engine reads the PRESENCE of an optional module hook as "this module supports that
 * operation", so a wrapper that defines one unconditionally and forwards it only when the
 * wrapped module has one answers YES on the backend's behalf. The last block is the structural
 * guard: it walks `WRAPPER_HOOK_POLICY`, so an optional hook added to the engine interface, or a
 * `'mirrors'` entry that is not actually mirrored, fails here rather than at a user's
 * `create index`.
 */

import { describe, it } from 'mocha';
import { expect } from 'chai';
import { Database, MemoryTableModule, StatusCode } from '@quereus/quereus';
import type { SqlValue, TableSchema } from '@quereus/quereus';
import { IsolationModule, WRAPPER_HOOK_POLICY } from '../src/index.js';
import { makeNameIndependentModule, makePartialHookModule, type BackendModule, type OmittableHook } from './partial-hook-module.js';

// ── Harness ─────────────────────────────────────────────────────────────────

/** One statement's observable outcome: `ok` (with rows, for a select) or the raised error. */
type Outcome =
	| { statement: string; kind: 'ok'; rows?: SqlValue[][] }
	| { statement: string; kind: 'error'; code: number; message: string };

/**
 * The catalog facts a schema change can move, as plain comparable values. Compared whole, so a
 * phantom index or a silently-skipped column rename shows up even when every statement agreed.
 */
interface CatalogFingerprint {
	columns: string[];
	primaryKey: string[];
	indexes: { name: string; unique: boolean }[];
	uniqueConstraints: string[];
	checks: string[];
}

async function rowsOf(db: Database, sql: string): Promise<SqlValue[][]> {
	const out: SqlValue[][] = [];
	for await (const row of db.eval(sql)) out.push(Object.values(row));
	return out;
}

function fingerprint(db: Database, tableName: string): CatalogFingerprint {
	const schema: TableSchema | undefined = db.schemaManager.getTable('main', tableName);
	if (!schema) {
		return { columns: ['<no such table>'], primaryKey: [], indexes: [], uniqueConstraints: [], checks: [] };
	}
	return {
		columns: schema.columns.map(c => c.name),
		primaryKey: schema.primaryKeyDefinition.map(pk => schema.columns[pk.index]?.name ?? `<${pk.index}>`),
		indexes: (schema.indexes ?? [])
			.map(idx => ({ name: idx.name, unique: idx.unique === true }))
			.sort((a, b) => a.name.localeCompare(b.name)),
		uniqueConstraints: (schema.uniqueConstraints ?? []).map(uc => uc.name ?? '<unnamed>').sort(),
		checks: schema.checkConstraints.map(c => c.name ?? '<unnamed>').sort(),
	};
}

/** `true` for a statement whose rows are part of its outcome. */
function isSelect(statement: string): boolean {
	return /^\s*select\b/i.test(statement);
}

/**
 * Runs `statements` in order, continuing past a failure — the point is to compare the whole
 * sequence, not to stop at the first divergence — and reports each outcome.
 */
async function runStatements(db: Database, statements: readonly string[]): Promise<Outcome[]> {
	const outcomes: Outcome[] = [];
	for (const statement of statements) {
		try {
			if (isSelect(statement)) {
				outcomes.push({ statement, kind: 'ok', rows: await rowsOf(db, statement) });
			} else {
				await db.exec(statement);
				outcomes.push({ statement, kind: 'ok' });
			}
		} catch (e) {
			const err = e as { code?: number; message?: string };
			outcomes.push({ statement, kind: 'error', code: err.code ?? -1, message: err.message ?? String(e) });
		}
	}
	return outcomes;
}

/**
 * Runs `statements` twice — once against a fresh backend from `make`, once against another
 * behind `IsolationModule` — and asserts both legs agree statement by statement and in the
 * resulting catalog of `tableName`. Returns the wrapped leg so a test can additionally pin what
 * the shared outcome must BE: parity alone would also be satisfied by both legs being wrong.
 */
async function assertParityOf(
	make: () => BackendModule,
	statements: readonly string[],
	tableName = 't',
): Promise<{ outcomes: Outcome[]; catalog: CatalogFingerprint }> {
	const leg = async (module: BackendModule) => {
		const db = new Database();
		db.registerModule('m', module);
		try {
			return { outcomes: await runStatements(db, statements), catalog: fingerprint(db, tableName) };
		} finally {
			await db.close();
		}
	};
	const bare = await leg(make());
	const wrapped = await leg(new IsolationModule({ underlying: make() }));
	expect(wrapped.outcomes, 'statement outcomes must match the bare backend').to.deep.equal(bare.outcomes);
	expect(wrapped.catalog, 'resulting catalog must match the bare backend').to.deep.equal(bare.catalog);
	return wrapped;
}

/** {@link assertParityOf} against a {@link makePartialHookModule} backend missing `omit`. */
async function assertParity(
	omit: readonly OmittableHook[],
	statements: readonly string[],
	opts: { keepInstanceIndexHooks?: boolean } = {},
): Promise<{ outcomes: Outcome[]; catalog: CatalogFingerprint }> {
	return assertParityOf(() => makePartialHookModule({ omit, ...opts }), statements);
}

/** The outcome of the one statement in `outcomes` containing `fragment`. */
function outcomeOf(outcomes: readonly Outcome[], fragment: string): Outcome {
	const matches = outcomes.filter(o => o.statement.includes(fragment));
	expect(matches, `exactly one statement contains "${fragment}"`).to.have.lengthOf(1);
	return matches[0];
}

// ── Parity cases ────────────────────────────────────────────────────────────

describe('wrapper hook parity with a bare backend', () => {
	it('create unique index on a backend without index support is refused, wrapped as bare', async () => {
		// The reported bug: the wrapper defined `createIndex` unconditionally and returned
		// silently when the backend had none, so the engine took its presence as index support,
		// the catalog recorded a UNIQUE index, and nothing enforced it.
		const { outcomes, catalog } = await assertParity(['createIndex', 'dropIndex'], [
			'create table t (id integer primary key, c text) using m',
			'create unique index ix on t(c)',
			"insert into t values (1, 'a')",
			"insert into t values (2, 'a')",
			'select * from t order by id',
		]);

		const index = outcomeOf(outcomes, 'create unique index');
		expect(index.kind).to.equal('error');
		expect((index as { message: string }).message).to.match(/does not support CREATE INDEX/);
		expect(catalog.indexes, 'no phantom index in the catalog').to.deep.equal([]);
		expect(catalog.uniqueConstraints, 'and no constraint derived from one').to.deep.equal([]);
	});

	it('a backend with only an instance-level index hook is refused, wrapped as bare', async () => {
		// The engine only ever reads the MODULE-level hook, so a backend whose tables can build an
		// index but whose module cannot is refused bare. The wrapper prefers the instance hook when
		// it forwards, so before the fix it really built the index here — accepting a statement the
		// engine had already decided to refuse.
		const { outcomes, catalog } = await assertParity(['createIndex', 'dropIndex'], [
			'create table t (id integer primary key, c text) using m',
			'create unique index ix on t(c)',
			"insert into t values (1, 'a')",
			"insert into t values (2, 'a')",
		], { keepInstanceIndexHooks: true });

		expect(outcomeOf(outcomes, 'create unique index').kind).to.equal('error');
		expect(catalog.indexes).to.deep.equal([]);
	});

	it('alter table arms on a backend without alterTable, wrapped as bare', async () => {
		// Absence of `alterTable` is a rich engine-side contract, not one blanket refusal:
		// `rename column` degrades to a catalog-only rename and `add constraint … check` is
		// validated and enforced by the engine. The wrapper used to raise its own UNSUPPORTED for
		// every arm, refusing those two and rewording the rest.
		const { outcomes } = await assertParity(['alterTable'], [
			'create table t (id integer primary key, c text) using m',
			"insert into t values (1, 'a')",
			'alter table t rename column c to cc',
			'alter table t add constraint ck check (id > 0)',
			'alter table t add column d integer',
			'alter table t alter column cc set not null',
			'alter table t rename constraint ck to ck2',
			'alter table t drop constraint ck',
			'alter table t drop column cc',
		]);

		expect(outcomeOf(outcomes, 'rename column').kind, 'catalog-only rename, as bare').to.equal('ok');
		expect(outcomeOf(outcomes, 'add constraint ck check').kind, 'engine-side CHECK, as bare').to.equal('ok');
		for (const arm of ['add column d', 'alter column cc', 'rename constraint', 'drop constraint', 'drop column cc']) {
			expect(outcomeOf(outcomes, arm).kind, `"${arm}" is refused, as bare`).to.equal('error');
		}
	});

	it('drop index on a backend without dropIndex, wrapped as bare', async () => {
		// Already equal to bare before the fix — the engine drops the index from the catalog itself
		// and the wrapper's silent return matched. Guards the `dropIndex` conversion.
		await assertParity(['dropIndex'], [
			'create table t (id integer primary key, c text) using m',
			'create unique index ix on t(c)',
			"insert into t values (1, 'a')",
			'drop index ix',
			"insert into t values (2, 'a')",
			'select * from t order by id',
		]);
	});

	it('alter primary key on a backend with neither alterTable nor renameTable is refused, wrapped as bare', async () => {
		// `assertModuleCanRebuild` refuses the shadow-table rebuild when the registered module has
		// no `renameTable`: the rebuild finishes by renaming the shadow over the original, so
		// without the hook the rows stay under the shadow name and the rebuilt table cannot be
		// opened. The wrapper defined `renameTable` unconditionally, so the check always passed
		// for a wrapped backend — the alter reported success, the catalog recorded the new primary
		// key, and the very next read of the table failed to connect.
		const { outcomes, catalog } = await assertParity(['alterTable', 'renameTable'], [
			'create table t (id integer primary key, c text) using m',
			"insert into t values (1, 'a')",
			'alter table t alter primary key (c)',
			'select * from t order by id',
		]);

		const alter = outcomeOf(outcomes, 'alter primary key');
		expect(alter.kind).to.equal('error');
		expect((alter as { code: number }).code, 'UNSUPPORTED, as bare').to.equal(StatusCode.UNSUPPORTED);
		expect((alter as { message: string }).message).to.match(/without 'renameTable'/);
		expect(outcomeOf(outcomes, 'select * from t'), 'the table is still readable').to.deep.equal({
			statement: 'select * from t order by id', kind: 'ok', rows: [[1, 'a']],
		});
		expect(catalog.primaryKey, 'and still keyed by id').to.deep.equal(['id']);
	});

	it('a rename with rows staged keeps them visible on a backend without renameTable, wrapped as bare', async () => {
		// Hiding the wrapper's `renameTable` is not enough on its own. A backend that files its
		// storage by a module argument rather than the table name is entitled to omit the hook, and
		// for it the engine's catalog-only rename is a real, working rename — but the wrapper's own
		// overlay maps are keyed by table name, so unless something re-keys them the transaction
		// stops seeing its own staged rows until commit. `finalizeRename` is that something.
		// Each select projects a different column list so `outcomeOf` can address it; that the
		// projections resolve at all is the incidental extra.
		const statements = [
			"create table t (id integer primary key, c text) using m(store = 's1')",
			"insert into t values (1, 'committed')",
			'begin',
			"insert into t values (2, 'staged')",
			'alter table t rename to u',
			'select * from u order by id',
			"insert into u values (3, 'after-rename')",
			'select id, c from u order by id',
			'commit',
			'select c, id from u order by id',
		] as const;
		const { outcomes } = await assertParityOf(makeNameIndependentModule, statements, 'u');

		const rows = (statement: string) => (outcomeOf(outcomes, statement) as { rows: SqlValue[][] }).rows;
		expect(rows('select * from u'), 'read-your-own-writes survives the rename')
			.to.deep.equal([[1, 'committed'], [2, 'staged']]);
		expect(rows('select id, c from u'), 'and the next staged row joins them')
			.to.deep.equal([[1, 'committed'], [2, 'staged'], [3, 'after-rename']]);
		expect(rows('select c, id from u'), 'all three durable after commit')
			.to.deep.equal([['committed', 1], ['staged', 2], ['after-rename', 3]]);
	});

	it('alter primary key still succeeds natively on a backend without renameTable, wrapped as bare', async () => {
		// The other side of the refusal above: `renameTable` gates only the engine's FALLBACK
		// rebuild, which is reached solely when the module has no `alterTable` or its hook
		// declined. A backend that re-keys in place is entitled to the native path even though it
		// could never take the rebuild, so hiding the wrapper's `renameTable` must not refuse it.
		const { outcomes, catalog } = await assertParityOf(makeNameIndependentModule, [
			"create table t (id integer primary key, c text) using m(store = 's1')",
			"insert into t values (1, 'a')",
			'alter table t alter primary key (c)',
			'select * from t order by c',
		]);

		expect(outcomeOf(outcomes, 'alter primary key').kind, 're-keyed in place, as bare').to.equal('ok');
		expect(catalog.primaryKey, 'by the new key').to.deep.equal(['c']);
		expect(outcomeOf(outcomes, 'select * from t'), 'keeping the row, and still named t').to.deep.equal({
			statement: 'select * from t order by c', kind: 'ok', rows: [[1, 'a']],
		});
	});

	it('apply schema may rebuild a primary key while a wrapped module without batch hooks is registered', async () => {
		// `apply schema` refuses a one-step primary-key rebuild when ANY registered module defines
		// `endSchemaBatch` — read by presence, never called, because such a module could refuse the
		// commit after the rebuild has already committed its row copy. The wrapper defined both
		// batch hooks unconditionally, so merely registering it (under any name, over any backend,
		// owning no table in the plan) disabled that rebuild database-wide. Neither bundled backend
		// defines them, so the store-backed case is the same.
		const leg = async (bystander: BackendModule) => {
			const db = new Database();
			try {
				// The table's own module cannot re-key in place but can take the shadow-copy rebuild
				// (it has `renameTable` and `createIndex`), so the rebuild is the apply's only effect.
				db.registerModule('stub', makePartialHookModule({ omit: ['alterTable'] }));
				db.setDefaultVtabName('stub');
				db.registerModule('bystander', bystander);
				await db.exec('create table t (a integer, c integer, primary key (a))');
				await db.exec('insert into t values (1, 10), (2, 20)');
				await db.exec('declare schema main { table t { a INTEGER, c INTEGER, primary key (c) } }');
				const outcomes = await runStatements(db, ['apply schema main']);
				return { outcomes, catalog: fingerprint(db, 't'), rows: await rowsOf(db, 'select a, c from t order by a') };
			} finally {
				await db.close();
			}
		};

		const bare = await leg(new MemoryTableModule());
		const wrapped = await leg(new IsolationModule({ underlying: new MemoryTableModule() }));
		expect(wrapped, 'a registered wrapper must not change another module\'s apply schema').to.deep.equal(bare);
		expect(wrapped.outcomes[0].kind).to.equal('ok');
		expect(wrapped.catalog.primaryKey, 'the rebuild re-keyed the table').to.deep.equal(['c']);
		expect(wrapped.rows, 'and kept every row').to.deep.equal([[1, 10], [2, 20]]);
	});
});

// ── Structural coverage of the whole hook surface ───────────────────────────

describe('WRAPPER_HOOK_POLICY', () => {
	/**
	 * A backend with only the three required members — nothing the policy record classifies.
	 * Storage is irrelevant here: these wrappers are constructed, never run.
	 */
	const minimalBackend = (): BackendModule => {
		const inner = new MemoryTableModule();
		return {
			create: inner.create.bind(inner),
			connect: inner.connect.bind(inner),
			destroy: inner.destroy.bind(inner),
		};
	};

	/** The minimal backend plus a member under every `'mirrors'` and `'hidden'` key. */
	const fullBackend = (): BackendModule => {
		const backend = minimalBackend();
		const members = backend as unknown as Record<string, unknown>;
		for (const [hook, policy] of Object.entries(WRAPPER_HOOK_POLICY)) {
			if (policy !== 'mirrors' && policy !== 'hidden') continue;
			// `scanSnapshotIsolation` is the one mirrored-or-hidden member declared as a VALUE
			// rather than a hook; the rest get a no-op function of the right shape.
			members[hook] = hook === 'scanSnapshotIsolation' ? true : () => undefined;
		}
		return backend;
	};

	it('every mirrored hook is present exactly when the wrapped module has it', () => {
		const overMinimal = new IsolationModule({ underlying: minimalBackend() }) as unknown as Record<string, unknown>;
		const overFull = new IsolationModule({ underlying: fullBackend() }) as unknown as Record<string, unknown>;

		for (const [hook, policy] of Object.entries(WRAPPER_HOOK_POLICY)) {
			switch (policy) {
				case 'mirrors':
					expect(overMinimal[hook], `${hook} must be absent over a backend without it`).to.be.undefined;
					expect(overFull[hook], `${hook} must be present over a backend with it`).to.be.a('function');
					break;
				case 'hidden':
					expect(overMinimal[hook], `${hook} must never be present`).to.be.undefined;
					expect(overFull[hook], `${hook} must never be present, even over a backend with it`).to.be.undefined;
					break;
				case 'own':
					expect(overMinimal[hook], `${hook} is the wrapper's own and must always be present`).to.not.be.undefined;
					break;
			}
		}
	});

	it('an IsolatedTable mirrors the module\'s index-hook presence', async () => {
		// The engine never calls these instance hooks; an OUTER wrapper does, and it must see the
		// same presence the engine sees on the module.
		const db = new Database();
		try {
			const withIndexes = new IsolationModule({ underlying: makePartialHookModule() });
			const without = new IsolationModule({ underlying: makePartialHookModule({ omit: ['createIndex', 'dropIndex'] }) });
			db.registerModule('withidx', withIndexes);
			db.registerModule('noidx', without);
			await db.exec('create table ti (id integer primary key) using withidx');
			await db.exec('create table tn (id integer primary key) using noidx');

			const connect = (module: IsolationModule, tableName: string) =>
				module.connect(db, undefined, tableName === 'ti' ? 'withidx' : 'noidx', 'main', tableName,
					{} as never, db.schemaManager.getTable('main', tableName)!);
			const present = await connect(withIndexes, 'ti');
			const absent = await connect(without, 'tn');

			expect(present.createIndex, 'mirrored through from a backend that has it').to.be.a('function');
			expect(present.dropIndex).to.be.a('function');
			expect(absent.createIndex, 'and absent when the backend lacks it').to.be.undefined;
			expect(absent.dropIndex).to.be.undefined;
		} finally {
			await db.close();
		}
	});
});
