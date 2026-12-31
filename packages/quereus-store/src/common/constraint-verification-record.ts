/**
 * The saved record of which declared constraints the stored rows are not known to satisfy.
 *
 * The engine keeps that state on the registered `TableSchema` (docs/module-capabilities.md
 * § Constraint verification state). A table is saved as `create table` text, which has no place for it,
 * so it has a catalog entry of its own, {@link CONSTRAINT_VERIFICATION_META_NAME}, one for the whole
 * store. See docs/store-catalog-persistence.md § Unverified constraints.
 *
 * This file knows the entry's format, the state it holds and when that state is stored. Which schema
 * change adds or removes what is decided in `StoreModuleSchemaSync`, and what has to be stored before a
 * change is made (`StoreModuleCatalog.saveDoubtAhead`) in the method that makes it.
 */

import type { TableSchema } from '@quereus/quereus';
import { QuereusError, StatusCode } from '@quereus/quereus';
import type { KVStore } from './kv-store.js';
import {
	CONSTRAINT_VERIFICATION_META_NAME,
	buildCatalogScanBounds,
	buildMetaCatalogKey,
	classifyCatalogKey,
	parseTableCatalogKey,
} from './key-builder.js';

/** The unverified constraints of one table, by stored name. A kind without any is left out. */
export interface UnverifiedNames {
	notNull?: string[];
	checks?: string[];
	foreignKeys?: string[];
}

/** `'all'` is every declared NOT NULL, CHECK and foreign key: written only after the entry was unreadable. */
export type TableDoubt = UnverifiedNames | 'all';

/** What is doubted of the table recorded as `table` ({@link verificationKey}). */
export type DoubtEntry = readonly [table: string, doubt: TableDoubt | undefined];

/** The JSON content of the catalog entry. */
interface VerificationEntry {
	/**
	 * Set when the store already held tables before it had this entry, so that an earlier version may
	 * have stored rows nobody checked. Nothing reads it yet: it is what lets a later release still
	 * recognise such a store ({@link doubtOfStoreWithoutEntry}) after this one has written an entry.
	 */
	startedLate?: true;
	/** By qualified lowercased `schema.table`. A table that is not named has every constraint verified. */
	tables: Record<string, TableDoubt>;
}

const ENTRY_KEY = buildMetaCatalogKey(CONSTRAINT_VERIFICATION_META_NAME);
const KINDS = ['notNull', 'checks', 'foreignKeys'] as const satisfies ReadonlyArray<keyof UnverifiedNames>;

/** The name under which the record and the catalog hold a table. */
export function verificationKey(schemaName: string, tableName: string): string {
	return `${schemaName}.${tableName}`.toLowerCase();
}

/**
 * The constraints `table` marks unverified, or `undefined` if there are none. Equal states give equal
 * text. The doubt a maintained table's body brings (`TableDerivation.unverifiedNotNull`) is not among
 * them: planning the body finds it again.
 *
 * NOTE: a CHECK or foreign key without a name cannot be recorded. Every stored one has a name, because
 * the engine makes one up; if that ever changes, record the table as `'all'` here.
 */
export function unverifiedNames(table: TableSchema): UnverifiedNames | undefined {
	return normalizedNames({
		notNull: table.columns.filter(column => column.notNull && column.notNullUnverified).map(column => column.name),
		checks: constraintNames(table.checkConstraints.filter(constraint => constraint.unverified)),
		foreignKeys: constraintNames(table.foreignKeys?.filter(constraint => constraint.unverified)),
	});
}

/** The names of `constraints`, which are CHECKs or foreign keys. */
export function constraintNames(constraints: ReadonlyArray<{ name?: string }> = []): string[] {
	return constraints.flatMap(({ name }) => name !== undefined ? [name] : []);
}

function normalized(doubt: TableDoubt | undefined): TableDoubt | undefined {
	return doubt === undefined || doubt === 'all' ? doubt : normalizedNames(doubt);
}

/** `names` sorted, without duplicates and empty kinds, or `undefined` if nothing is left. */
function normalizedNames(names: UnverifiedNames): UnverifiedNames | undefined {
	const kept: UnverifiedNames = {};
	for (const kind of KINDS) {
		if (names[kind]?.length) kept[kind] = [...new Set(names[kind])].sort();
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * `table` with the constraints in `doubt` marked unverified; `table` itself if that changes nothing.
 * A name the table does not have is ignored, which `SchemaManager.setConstraintVerification` would
 * refuse: the record can be behind a table that was altered, or be ahead of one that was not.
 */
export function withDoubt(table: TableSchema, doubt: TableDoubt | undefined): TableSchema {
	if (!doubt) return table;
	const [notNull, check, foreignKey] = KINDS.map(kind => doubtTest(doubt, kind));
	const columns = replaceWhere(table.columns,
		column => column.notNull && !column.notNullUnverified && notNull(column.name),
		column => ({ ...column, notNullUnverified: true }));
	const checkConstraints = replaceWhere(table.checkConstraints,
		constraint => !constraint.unverified && check(constraint.name),
		constraint => ({ ...constraint, unverified: true as const }));
	const foreignKeys = table.foreignKeys && replaceWhere(table.foreignKeys,
		constraint => !constraint.unverified && foreignKey(constraint.name),
		constraint => ({ ...constraint, unverified: true as const }));
	if (columns === table.columns && checkConstraints === table.checkConstraints && foreignKeys === table.foreignKeys) return table;
	return { ...table, columns, checkConstraints, ...(foreignKeys && { foreignKeys }) };
}

/** Tells of a name whether `doubt` has it among the constraints of `kind`. */
function doubtTest(doubt: TableDoubt, kind: keyof UnverifiedNames): (name: string | undefined) => boolean {
	if (doubt === 'all') return () => true;
	const names = new Set(doubt[kind]?.map(name => name.toLowerCase()));
	return name => name !== undefined && names.has(name.toLowerCase());
}

/** `items` with those that match replaced; `items` itself if none does. */
function replaceWhere<T>(items: ReadonlyArray<T>, matches: (item: T) => boolean, replace: (item: T) => T): ReadonlyArray<T> {
	return items.some(matches) ? Object.freeze(items.map(item => matches(item) ? replace(item) : item)) : items;
}

function union(a: TableDoubt | undefined, b: TableDoubt | undefined): TableDoubt | undefined {
	if (!a || !b) return a ?? b;
	if (a === 'all' || b === 'all') return 'all';
	return normalizedNames(Object.fromEntries(KINDS.map(kind => [kind, [...a[kind] ?? [], ...b[kind] ?? []]])));
}

function setOrDelete(tables: Map<string, TableDoubt>, table: string, doubt: TableDoubt | undefined): void {
	if (doubt) tables.set(table, doubt);
	else tables.delete(table);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTableDoubt(value: unknown): value is TableDoubt {
	return value === 'all' || isObject(value) && KINDS.every(kind => value[kind] === undefined || isStringArray(value[kind]));
}

function isVerificationEntry(value: unknown): value is VerificationEntry {
	return isObject(value)
		&& (value.startedLate === undefined || value.startedLate === true)
		&& isObject(value.tables) && Object.values(value.tables).every(isTableDoubt);
}

/** The entry in `stored`, or `undefined`, with a warning, if it cannot be read as one. */
function decodeEntry(stored: Uint8Array): VerificationEntry | undefined {
	let problem = 'it is not of the expected form';
	try {
		const entry: unknown = JSON.parse(new TextDecoder().decode(stored));
		if (isVerificationEntry(entry)) return entry;
	} catch (e) {
		problem = messageOf(e);
	}
	console.warn(`[StoreModule] catalog entry '${CONSTRAINT_VERIFICATION_META_NAME}' is unreadable, so no constraint of a stored table is taken to hold over its rows: ${problem}`);
	return undefined;
}

function messageOf(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * What a store that holds tables but no entry is taken to doubt: nothing, as every version before the
 * entry did. Whether such a store should instead be scanned or distrusted is an open question
 * (`tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`), and this
 * function is the one place its answer goes.
 */
function doubtOfStoreWithoutEntry(): Record<string, TableDoubt> {
	return {};
}

/** Nothing says which constraints hold, so none of a stored table's does. */
async function doubtOfEveryTable(catalog: KVStore): Promise<Record<string, TableDoubt>> {
	const tables: Record<string, TableDoubt> = {};
	for await (const { key } of catalog.iterate(buildCatalogScanBounds())) {
		if (classifyCatalogKey(key) === 'table') tables[parseTableCatalogKey(key)] = 'all';
	}
	return tables;
}

/** Whether the catalog defines a table or a view. Reads no further than the first one. */
async function holdsRelation(catalog: KVStore): Promise<boolean> {
	for await (const { key } of catalog.iterate(buildCatalogScanBounds())) {
		if (!['meta', 'assertion'].includes(classifyCatalogKey(key))) return true;
	}
	return false;
}

/** What {@link ConstraintVerificationRecord} needs of the module that owns it. */
export interface VerificationRecordHost {
	getCatalogStore(): Promise<KVStore>;
	/** Run `work` after every catalog write queued so far, and hand its outcome to the caller. */
	enqueue<T>(work: () => Promise<T>): Promise<T>;
	/** The tables registered now whose catalog entry the module writes. */
	registeredTables(): Iterable<TableSchema>;
}

/** One text of the entry on its way to the store. Two with the same text are still two. */
interface QueuedText {
	readonly text: string;
}

/**
 * The record of one session: what the entry said when the session began, and every change since. Each
 * change queues a write of the whole entry, unless the text is the one queued last. A write carries the
 * text as of when it was queued, so one that removes doubt cannot overtake the catalog writes queued
 * before it.
 *
 * The state in memory is never behind the engine's. The one in the store can be, until
 * {@link whenSaved}, which everything that stores rows awaits.
 *
 * The stored text can also doubt more than that state: what {@link addAhead} was given is part of it
 * until {@link dropAhead}, and counts for nothing in this session.
 */
export class ConstraintVerificationRecord {
	private readonly tables = new Map<string, TableDoubt>();
	/** Doubt that the schema changes now running may be about to create. */
	private readonly ahead = new Map<string, TableDoubt>();
	private startedLate = false;
	private loaded = false;
	/** The text the store will hold once the queue has drained, if no write fails. */
	private lastQueued: QueuedText | undefined;
	/** The text the store holds. */
	private lastStored: QueuedText | undefined;

	constructor(private readonly host: VerificationRecordHost) { }

	/** Resolves once the entry has been read; rejects if the catalog cannot be, and then a later call tries again. */
	async ensureLoaded(): Promise<void> {
		if (!this.loaded) await this.host.enqueue(() => this.load());
	}

	/** Body of a queue task. */
	private async load(): Promise<void> {
		if (this.loaded) return;
		const catalog = await this.host.getCatalogStore();
		const { entry, asStored } = await this.readEntry(catalog);
		this.startedLate = entry.startedLate === true;
		for (const [table, doubt] of Object.entries(entry.tables)) {
			setOrDelete(this.tables, table, normalized(doubt));
		}
		this.loaded = true;
		if (asStored) this.lastQueued = this.lastStored = { text: this.text() };
		// An event that came before this could not add its doubt. By now the engine has registered it.
		for (const table of this.host.registeredTables()) {
			const key = verificationKey(table.schemaName, table.name);
			setOrDelete(this.tables, key, union(this.tables.get(key), unverifiedNames(table)));
		}
		const changed = this.nextText();
		// Here and not in a task of its own, to precede the catalog writes that are already queued.
		if (changed) await this.writeOrWarn(changed);
	}

	/**
	 * What the session starts from. `asStored` means that no write is due until something changes: the
	 * store holds this, or it is an older store without an entry, which gets one when there is a name to
	 * write. A new store gets an empty entry at once, so that a missing one always means an older store.
	 */
	private async readEntry(catalog: KVStore): Promise<{ entry: VerificationEntry; asStored: boolean }> {
		const stored = await catalog.get(ENTRY_KEY);
		if (stored) {
			const entry = decodeEntry(stored);
			return entry ? { entry, asStored: true } : { entry: { tables: await doubtOfEveryTable(catalog) }, asStored: false };
		}
		if (!await holdsRelation(catalog)) return { entry: { tables: {} }, asStored: false };
		return { entry: { startedLate: true, tables: doubtOfStoreWithoutEntry() }, asStored: true };
	}

	/** What the record doubts of `table`. */
	doubtOf(table: string): TableDoubt | undefined {
		return this.tables.get(table);
	}

	/** Whether the record doubts the constraint `name` of `table`. */
	doubts(table: string, kind: keyof UnverifiedNames, name: string): boolean {
		const doubt = this.tables.get(table);
		return doubt !== undefined && doubtTest(doubt, kind)(name);
	}

	/** `table` with what the record says about it. */
	applyTo(table: TableSchema): TableSchema {
		return withDoubt(table, this.tables.get(verificationKey(table.schemaName, table.name)));
	}

	/** Add `names` to what is doubted. Call it before queueing the catalog writes of the same change. */
	add(table: string, names: UnverifiedNames | undefined): void {
		if (this.loaded) this.change(table, union(this.tables.get(table), names));
		// A module used again after `closeAll` can alter a table before anything has loaded the record.
		else void this.ensureLoaded().catch(e => console.warn(`[StoreModule] Failed to read the unverified constraints: ${messageOf(e)}`));
	}

	/** Make `names` all that is doubted. Call it after queueing the catalog writes of the same change. */
	set(table: string, names: UnverifiedNames | undefined): void {
		this.change(table, names);
	}

	/**
	 * Add what a schema change may be about to put in doubt, to the stored text only. Call it once the
	 * record is loaded, and await {@link whenSaved} before the change writes anything.
	 */
	addAhead(doubts: readonly DoubtEntry[]): void {
		for (const [table, doubt] of doubts) setOrDelete(this.ahead, table, union(this.ahead.get(table), normalized(doubt)));
		this.queueIfChanged();
	}

	/** Forget what {@link addAhead} was given. Call it once the engine has announced what the changes did. */
	dropAhead(): void {
		if (this.ahead.size === 0) return;
		this.ahead.clear();
		this.queueIfChanged();
	}

	/** Forget the tables that are not to be kept, whose catalog entries are gone. */
	retain(keep: (table: string) => boolean): void {
		for (const table of [...this.tables.keys()]) {
			if (!keep(table)) this.tables.delete(table);
		}
		this.queueIfChanged();
	}

	private change(table: string, doubt: TableDoubt | undefined): void {
		// Until it is loaded there is nothing to change: `load` takes in what is registered by then.
		if (!this.loaded || JSON.stringify(this.tables.get(table)) === JSON.stringify(doubt)) return;
		setOrDelete(this.tables, table, doubt);
		this.queueIfChanged();
	}

	/**
	 * Resolves once every change made before the call is stored. A write that failed is tried once more,
	 * and the call rejects if that fails too. Everything that stores a row awaits this first, because the
	 * engine marks a constraint before the first row that nobody checks reaches the module.
	 *
	 * It waits for the queue, so a task on the queue must never await it.
	 */
	async whenSaved(): Promise<void> {
		const needed = this.lastQueued;
		if (!needed || this.lastStored === needed) return;
		try {
			// When this has its turn, the write of `needed` has had its own. A later text is still behind.
			await this.host.enqueue(async () => { if (this.lastStored !== needed) await this.write(needed); });
		} catch (e) {
			throw new QuereusError(
				`Could not save which constraints the stored rows are not known to satisfy: ${messageOf(e)}`,
				StatusCode.IOERR,
				e instanceof Error ? e : undefined,
			);
		}
	}

	private queueIfChanged(): void {
		const changed = this.nextText();
		if (changed) void this.host.enqueue(() => this.writeOrWarn(changed));
	}

	/** The text now, as the last one queued, or `undefined` if that is the same. */
	private nextText(): QueuedText | undefined {
		const text = this.text();
		if (text === this.lastQueued?.text) return undefined;
		this.lastQueued = { text };
		return this.lastQueued;
	}

	private text(): string {
		const tables = new Map(this.tables);
		for (const [table, doubt] of this.ahead) setOrDelete(tables, table, union(tables.get(table), doubt));
		const entry: VerificationEntry = {
			...(this.startedLate ? { startedLate: true } : {}),
			tables: Object.fromEntries([...tables].sort(([a], [b]) => a < b ? -1 : 1)),
		};
		return JSON.stringify(entry);
	}

	/** A failure is only logged. {@link whenSaved} tries again for whoever depends on the write. */
	private async writeOrWarn(queued: QueuedText): Promise<void> {
		try {
			await this.write(queued);
		} catch (e) {
			console.warn(`[StoreModule] Failed to save the unverified constraints, to be tried again before the next row is stored: ${messageOf(e)}`);
		}
	}

	private async write(queued: QueuedText): Promise<void> {
		const catalog = await this.host.getCatalogStore();
		await catalog.put(ENTRY_KEY, new TextEncoder().encode(queued.text), { sync: true });
		this.lastStored = queued;
	}
}
