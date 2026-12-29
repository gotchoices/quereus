import type { VirtualTableConnection } from '@quereus/quereus';

let connectionCounter = 0;

/**
 * Has every transaction start with empty read caches, for a provider whose storage something
 * else can write (`KVStoreProvider.invalidateAllCaches`).
 *
 * It carries no data. It is a connection because the engine begins every registered connection
 * before a writing statement reads its first row, in an explicit and an implicit transaction
 * alike, and exactly once per transaction. A table's own connection is no substitute: it is
 * registered with the table's first write, by which time an `update` has already read its row.
 *
 * A read outside a transaction begins nothing and is served from the caches.
 */
export class ReadCacheConnection implements VirtualTableConnection {
	readonly connectionId = `store-read-cache-${++connectionCounter}`;

	/**
	 * Not a table. The engine looks connections up by `schema.table` or bare table name; the
	 * empty table part after the dot keeps this one from matching either.
	 */
	readonly tableName = '(store read cache).';

	constructor(private readonly dropCaches: () => void) {}

	begin(): void {
		this.dropCaches();
	}

	commit(): void {}
	rollback(): void {}
	createSavepoint(_index: number): void {}
	releaseSavepoint(_index: number): void {}
	rollbackToSavepoint(_index: number): void {}
	disconnect(): void {}
}
