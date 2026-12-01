import { MemoryTableModule } from '@quereus/quereus';
import type { FilterInfo } from '@quereus/quereus';

type MemoryTable = Awaited<ReturnType<MemoryTableModule['create']>>;

/**
 * A `MemoryTableModule` whose tables count every row `query()` yields, for tests that pin
 * how many rows an isolation-layer lookup reads. Pass it as `IsolationConfig.underlying`
 * to count the committed side, or as `IsolationConfig.overlay` to count the staged side,
 * and reset `rowsYielded` just before the operation under test.
 *
 * `hideUniqueConstraintIndex` hides `getUniqueConstraintIndex`, standing in for a module
 * that does not offer it.
 */
export class CountingMemoryModule extends MemoryTableModule {
	rowsYielded = 0;

	constructor(private readonly hideUniqueConstraintIndex = false) {
		super();
	}

	private wrap(table: MemoryTable): MemoryTable {
		const self = this;
		return new Proxy(table, {
			get(target, prop) {
				if (prop === 'getUniqueConstraintIndex' && self.hideUniqueConstraintIndex) return undefined;
				if (prop === 'query') {
					return async function* (filterInfo: FilterInfo) {
						for await (const row of target.query!(filterInfo)) {
							self.rowsYielded++;
							yield row;
						}
					};
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	}

	override async create(...args: Parameters<MemoryTableModule['create']>): Promise<MemoryTable> {
		return this.wrap(await super.create(...args));
	}

	override async connect(...args: Parameters<MemoryTableModule['connect']>): Promise<MemoryTable> {
		return this.wrap(await super.connect(...args));
	}
}
