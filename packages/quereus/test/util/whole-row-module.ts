/**
 * A virtual-table module whose tables are the per-column **members** of a
 * decomposition whose rows also live, whole, in one ordinary memory table.
 *
 * There is exactly ONE row store: the whole table, created with the default
 * (memory) module. This module owns no storage of its own — each of its tables is
 * a per-column view onto the whole table's rows, read and written through the
 * memory module's privileged backing host. That is what makes the double faithful
 * to a columnar store that keeps `store.t` beside `t__col_id`, `t__col_v`, ...:
 * the whole table is a real memory table with the engine's own CHECK / NOT NULL
 * rules, defaults, transactions, materialized views and foreign keys, so with
 * {@link WholeRowMemberModule.advertiseRowRelation} off the double reproduces the
 * defect being fixed (a member write lands in the whole table without any of them
 * firing) and with it on the default lens addresses the whole table directly.
 *
 * Naming is the whole contract: a member table is `<whole>__col_<column>`, split
 * on the LAST `__col_`, created `using <this module's registered name>` in the same
 * schema as the whole table (which must exist first). Nothing is cached — every
 * call re-resolves the binding from the live catalog.
 *
 * Member table shapes, derived from the whole table's primary key:
 * - keyed whole table — the **anchor** is the member of the first primary-key
 *   column and is **key-only**: its columns are exactly the whole table's key
 *   columns in key order. (A logical-tuple shared key threads the supplied key, so
 *   the anchor's key column must be the column the logical key maps to.) Every
 *   other member is `(key..., value)`.
 * - `primary key ()` whole table — every member is `(value)` declared
 *   `primary key ()`; the anchor is the member of the column named in
 *   {@link WholeRowMemberModule.anchorColumns}, else of the first column.
 */

import type { Database } from '../../src/core/database.js';
import type { Schema } from '../../src/schema/schema.js';
import type { TableSchema } from '../../src/schema/table.js';
import type { Row, SqlValue, UpdateResult } from '../../src/common/types.js';
import { QuereusError } from '../../src/common/errors.js';
import { StatusCode } from '../../src/common/types.js';
import type { BackingHost } from '../../src/vtab/backing-host.js';
import type { BestAccessPlanRequest, BestAccessPlanResult } from '../../src/vtab/best-access-plan.js';
import type { VirtualTableConnection } from '../../src/vtab/connection.js';
import type { FilterInfo } from '../../src/vtab/filter-info.js';
import type {
	DecompositionMember,
	LogicalColumnMapping,
	MappingAdvertisement,
} from '../../src/vtab/mapping-advertisement.js';
import type { BaseModuleConfig, VirtualTableModule } from '../../src/vtab/module.js';
import { VirtualTable, type UpdateArgs } from '../../src/vtab/table.js';

const INFIX = '__col_';

/** What a member table's name resolves to against the live catalog. */
export interface MemberBinding {
	/** The whole table this member is a column of. */
	readonly whole: TableSchema;
	/** Index into `whole.columns` of the column this member carries. */
	readonly columnIndex: number;
	/** Indices into `whole.columns` of the key columns, in key order. */
	readonly keyIndices: readonly number[];
	/** True for the decomposition's existence anchor. */
	readonly isAnchor: boolean;
	/** True when this member's columns are exactly the key columns (the anchor of a keyed table). */
	readonly keyOnly: boolean;
}

export class WholeRowMemberModule implements VirtualTableModule<ColumnMemberTable, BaseModuleConfig> {
	/**
	 * When true (the default) each advertisement names the whole table as its
	 * `storage.rowRelation`, so a default lens over it addresses that table. Turn it
	 * off to get the member fan-out over the same storage.
	 */
	advertiseRowRelation = true;
	/**
	 * For a `primary key ()` whole table only: which column's member is the anchor,
	 * keyed by the lowercased whole-table name. Defaults to the first column.
	 */
	readonly anchorColumns = new Map<string, string>();
	/** Member tables `query()` was called on, in call order. */
	readonly memberScans: string[] = [];
	/** `<member table>:<operation>` per `update()` call, in call order. */
	readonly memberWrites: string[] = [];

	/** Resolves a member table's name against the live catalog. Throws on a name this module cannot own. */
	bind(db: Database, schemaName: string, memberName: string): MemberBinding {
		const at = memberName.toLowerCase().lastIndexOf(INFIX);
		if (at < 0) {
			throw new QuereusError(`'${memberName}' is not a '<whole>${INFIX}<column>' member table name`, StatusCode.ERROR);
		}
		const wholeName = memberName.slice(0, at);
		const columnName = memberName.slice(at + INFIX.length);
		const whole = db.schemaManager.getTable(schemaName, wholeName);
		if (!whole) {
			throw new QuereusError(`member table '${memberName}' has no whole table '${schemaName}.${wholeName}'`, StatusCode.ERROR);
		}
		const columnIndex = whole.columnIndexMap.get(columnName.toLowerCase());
		if (columnIndex === undefined) {
			throw new QuereusError(`member table '${memberName}' names column '${columnName}', which '${schemaName}.${wholeName}' does not have`, StatusCode.ERROR);
		}
		const keyIndices = whole.primaryKeyDefinition.map(d => d.index);
		const anchorIndex = this.anchorColumnIndex(whole, keyIndices);
		return {
			whole,
			columnIndex,
			keyIndices,
			isAnchor: columnIndex === anchorIndex,
			keyOnly: columnIndex === anchorIndex && keyIndices.length > 0,
		};
	}

	private anchorColumnIndex(whole: TableSchema, keyIndices: readonly number[]): number {
		if (keyIndices.length > 0) return keyIndices[0];
		const named = this.anchorColumns.get(whole.name.toLowerCase());
		return named === undefined ? 0 : (whole.columnIndexMap.get(named.toLowerCase()) ?? 0);
	}

	async create(db: Database, tableSchema: TableSchema): Promise<ColumnMemberTable> {
		// Bind eagerly so a misnamed member table fails at DDL, not at first read.
		this.bind(db, tableSchema.schemaName, tableSchema.name);
		return new ColumnMemberTable(db, this, tableSchema);
	}

	async connect(
		db: Database,
		_pAux: unknown,
		_moduleName: string,
		schemaName: string,
		tableName: string,
		_options: BaseModuleConfig,
		importedTableSchema?: TableSchema,
	): Promise<ColumnMemberTable> {
		const tableSchema = importedTableSchema ?? db.schemaManager.getTable(schemaName, tableName);
		if (!tableSchema) {
			throw new QuereusError(`member table '${schemaName}.${tableName}' not found`, StatusCode.ERROR);
		}
		return new ColumnMemberTable(db, this, tableSchema);
	}

	/** Nothing to destroy: the rows live in the whole table, which this module does not own. */
	async destroy(): Promise<void> { /* no-op */ }

	getBestAccessPlan(_db: Database, _table: TableSchema, request: BestAccessPlanRequest): BestAccessPlanResult {
		return { cost: 1000, rows: 100, handledFilters: request.filters.map(() => false) };
	}

	/**
	 * One `primary-storage` advertisement per whole table this module has members
	 * for: the anchor is mandatory, every other member optional, the shared key is
	 * the logical tuple, and the whole table is named as the whole-row relation
	 * unless {@link advertiseRowRelation} is off.
	 */
	getMappingAdvertisements(db: Database, basis: Schema): readonly MappingAdvertisement[] {
		const groups = new Map<string, Array<{ name: string; binding: MemberBinding }>>();
		for (const table of basis.getAllTables()) {
			if (table.vtabModule !== this) continue;
			const binding = this.bind(db, table.schemaName, table.name);
			const key = binding.whole.name.toLowerCase();
			const group = groups.get(key) ?? [];
			group.push({ name: table.name, binding });
			groups.set(key, group);
		}

		const ads: MappingAdvertisement[] = [];
		for (const group of groups.values()) {
			const anchor = group.find(m => m.binding.isAnchor);
			if (!anchor) continue; // no anchor among the members ⇒ no decomposition to describe
			const whole = anchor.binding.whole;
			const keyColumnsByRelation = new Map<string, readonly string[]>();
			const members: DecompositionMember[] = [];
			for (const { name, binding } of group) {
				keyColumnsByRelation.set(name, binding.keyIndices.map(i => whole.columns[i].name));
				members.push({
					relationId: name,
					relation: { schema: whole.schemaName, table: name },
					presence: binding.isAnchor ? 'mandatory' : 'optional',
					columns: memberColumnMappings(whole, binding),
				});
			}
			ads.push({
				id: anchor.name,
				logicalTable: whole.name,
				role: 'primary-storage',
				storage: {
					anchorRelationId: anchor.name,
					members,
					sharedKey: { kind: 'logical-tuple', keyColumnsByRelation },
					...(this.advertiseRowRelation ? { rowRelation: { schema: whole.schemaName, table: whole.name } } : {}),
				},
			});
		}
		return ads;
	}
}

/**
 * The logical columns a member backs: the key-only anchor carries each key column
 * under its own name, every other member its one column under `value`.
 */
function memberColumnMappings(whole: TableSchema, binding: MemberBinding): LogicalColumnMapping[] {
	if (binding.keyOnly) {
		return binding.keyIndices.map(i => ({
			logicalColumn: whole.columns[i].name,
			basisExpr: { type: 'column', name: whole.columns[i].name },
		}));
	}
	return [{
		logicalColumn: whole.columns[binding.columnIndex].name,
		basisExpr: { type: 'column', name: 'value' },
	}];
}

export class ColumnMemberTable extends VirtualTable {
	constructor(db: Database, private readonly owner: WholeRowMemberModule, tableSchema: TableSchema) {
		super(db, owner, tableSchema.schemaName, tableSchema.name);
		this.tableSchema = tableSchema;
	}

	async disconnect(): Promise<void> { /* no state of its own */ }

	async *query(_filterInfo: FilterInfo): AsyncIterable<Row> {
		this.owner.memberScans.push(this.tableName);
		const binding = this.owner.bind(this.db, this.schemaName, this.tableName);
		const { host, conn } = await this.open(binding);
		// Drained before yielding: the caller may write the whole table while
		// iterating, and the memory host's cursor is not snapshot-isolated.
		const whole: Row[] = [];
		for await (const row of host.scanEffective(conn, {})) whole.push(row);
		for (const row of whole) {
			if (binding.keyOnly) {
				yield binding.keyIndices.map(i => row[i]);
				continue;
			}
			const cell = row[binding.columnIndex];
			// An absent optional member is a null cell in the whole row: there is no
			// member row for it, which is what the outer join then reconstructs.
			if (!binding.isAnchor && cell === null) continue;
			yield [...binding.keyIndices.map(i => row[i]), cell];
		}
	}

	async update(args: UpdateArgs): Promise<UpdateResult> {
		this.owner.memberWrites.push(`${this.tableName}:${args.operation}`);
		const binding = this.owner.bind(this.db, this.schemaName, this.tableName);
		const { host, conn } = await this.open(binding);
		switch (args.operation) {
			case 'insert': return this.insertCell(args, binding, host, conn);
			case 'update': return this.updateCell(args, binding, host, conn);
			case 'delete': return this.deleteCell(args, binding, host, conn);
		}
	}

	private async insertCell(
		args: UpdateArgs, binding: MemberBinding, host: BackingHost, conn: VirtualTableConnection,
	): Promise<UpdateResult> {
		const values = this.requireValues(args);
		const key = values.slice(0, binding.keyIndices.length);
		const existing = await readWhole(host, conn, key);
		if (binding.isAnchor) {
			if (existing) return { status: 'constraint', constraint: 'unique', existingRow: memberImage(binding, existing) };
			// Every column but the key (and the anchor's own, for a singleton) starts
			// null: a member write is not a whole-row write, so the whole table's
			// declared defaults are deliberately NOT evaluated here.
			const row: SqlValue[] = binding.whole.columns.map(() => null);
			binding.keyIndices.forEach((ci, i) => { row[ci] = key[i]; });
			if (!binding.keyOnly) row[binding.columnIndex] = values[binding.keyIndices.length];
			await host.applyMaintenance(conn, [{ kind: 'upsert', row }]);
			return { status: 'ok', row: values };
		}
		if (!existing) {
			throw new QuereusError(
				`member '${this.tableName}' insert for key (${key.join(', ')}) has no whole row in '${binding.whole.schemaName}.${binding.whole.name}'`,
				StatusCode.ERROR,
			);
		}
		if (existing[binding.columnIndex] !== null) {
			return { status: 'constraint', constraint: 'unique', existingRow: memberImage(binding, existing) };
		}
		await this.writeCell(host, conn, binding, existing, values[binding.keyIndices.length]);
		return { status: 'ok', row: values };
	}

	private async updateCell(
		args: UpdateArgs, binding: MemberBinding, host: BackingHost, conn: VirtualTableConnection,
	): Promise<UpdateResult> {
		if (binding.keyOnly) {
			throw new QuereusError(`member '${this.tableName}' is key-only; there is no cell to update`, StatusCode.ERROR);
		}
		const values = this.requireValues(args);
		const oldKey = [...(args.oldKeyValues ?? [])];
		const newKey = values.slice(0, binding.keyIndices.length);
		if (!keysEqual(oldKey, newKey)) {
			throw new QuereusError(`member '${this.tableName}' does not support moving a row's key`, StatusCode.ERROR);
		}
		const existing = await readWhole(host, conn, oldKey);
		if (!existing) return { status: 'ok' };
		await this.writeCell(host, conn, binding, existing, values[binding.keyIndices.length]);
		return { status: 'ok', row: values };
	}

	private async deleteCell(
		args: UpdateArgs, binding: MemberBinding, host: BackingHost, conn: VirtualTableConnection,
	): Promise<UpdateResult> {
		const key = [...(args.oldKeyValues ?? [])];
		const existing = await readWhole(host, conn, key);
		if (!existing) return { status: 'ok' };
		const image = memberImage(binding, existing);
		if (binding.isAnchor) {
			// The anchor's delete is "the logical row ceases to exist".
			await host.applyMaintenance(conn, [{ kind: 'delete-key', key: key.length === 1 ? key[0] : key }]);
		} else {
			await this.writeCell(host, conn, binding, existing, null);
		}
		return { status: 'ok', row: image };
	}

	/** Upserts `whole` with this member's column replaced by `cell`. */
	private async writeCell(
		host: BackingHost, conn: VirtualTableConnection, binding: MemberBinding, whole: Row, cell: SqlValue,
	): Promise<void> {
		const row = [...whole];
		row[binding.columnIndex] = cell;
		await host.applyMaintenance(conn, [{ kind: 'upsert', row }]);
	}

	private requireValues(args: UpdateArgs): SqlValue[] {
		if (!args.values) {
			throw new QuereusError(`member '${this.tableName}' ${args.operation} carries no values`, StatusCode.INTERNAL);
		}
		return [...args.values];
	}

	/**
	 * The whole table's backing host plus the connection a direct statement on that
	 * table uses, so a member write and a direct write share one transaction and read
	 * each other back.
	 */
	private async open(binding: MemberBinding): Promise<{ host: BackingHost; conn: VirtualTableConnection }> {
		const { schemaName, name } = binding.whole;
		const host = binding.whole.vtabModule?.getBackingHost?.(this.db, schemaName, name);
		if (!host) {
			throw new QuereusError(`whole table '${schemaName}.${name}' exposes no backing host`, StatusCode.ERROR);
		}
		const existing = this.db.getConnectionsForTable(`${schemaName}.${name}`).find(c => host.ownsConnection(c));
		if (existing) return { host, conn: existing };
		const conn = host.connect();
		await this.db.registerConnection(conn);
		return { host, conn };
	}
}

/** The whole row at `key`, or undefined. An empty key is the singleton's 0-or-1-row scan. */
async function readWhole(host: BackingHost, conn: VirtualTableConnection, key: readonly SqlValue[]): Promise<Row | undefined> {
	const req = key.length > 0 ? { equalityPrefix: [...key] } : {};
	for await (const row of host.scanEffective(conn, req)) return row;
	return undefined;
}

/** The member-table image of a whole row. */
function memberImage(binding: MemberBinding, whole: Row): Row {
	const key = binding.keyIndices.map(i => whole[i]);
	return binding.keyOnly ? key : [...key, whole[binding.columnIndex]];
}

function keysEqual(a: readonly SqlValue[], b: readonly SqlValue[]): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}
