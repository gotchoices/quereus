import type { SqlValue, VirtualTable } from '@quereus/quereus';
import type { ConnectionOverlayState } from './isolation-types.js';
import { makeFullScanFilterInfo } from './filter-info.js';

/** Encodes a primary key as the string that decides "same row?" — see `makePkKeySerializer`. */
export type PkKeyOf = (pk: readonly SqlValue[]) => string;

/**
 * The primary keys of the rows an overlay holds, live and tombstone, kept in step with the
 * overlay's writes so a merged read can ask "does the overlay stage this row?" with a set
 * lookup instead of scanning the overlay.
 *
 * Keys are only ever added. A write that takes a key out of the overlay discards the whole
 * index instead (see {@link invalidateOverlayKeyIndex}), and the next read rebuilds it with
 * one scan ({@link OverlayKeyIndex.build}). Discarding never mutates this object, so a read
 * holding a {@link snapshot} of it keeps a frozen, correct view.
 */
export class OverlayKeyIndex {
	/** Key → the value of {@link added} when that key was first added. */
	private readonly firstAdded = new Map<string, number>();
	private added = 0;

	/**
	 * @param keyOf The one encoding builds, adds and probes all use. Built from the table
	 *   schema at rebuild time and never re-derived, so the three cannot disagree.
	 */
	constructor(readonly keyOf: PkKeyOf) {}

	/** Records that the overlay now holds a row at `pk`. */
	add(pk: readonly SqlValue[]): void {
		const key = this.keyOf(pk);
		if (!this.firstAdded.has(key)) this.firstAdded.set(key, ++this.added);
	}

	/** How many rows, live and tombstone, the overlay held as of the last add. */
	get size(): number {
		return this.firstAdded.size;
	}

	/**
	 * A membership test frozen at the moment of the call: true iff `pk` was added at or before
	 * it. A merged read collects its staged rows once, before it pulls its first underlying
	 * row, and a statement may write the table it is reading between pulls (a cascade reaching
	 * rows the scan has not yet passed). A key added after the read began must not hide a
	 * committed row the read's staged-row list does not hold.
	 */
	snapshot(): (pk: readonly SqlValue[]) => boolean {
		const at = this.added;
		return pk => {
			const added = this.firstAdded.get(this.keyOf(pk));
			return added !== undefined && added <= at;
		};
	}

	/** One full overlay scan; every row, live or tombstone, adds its key. */
	static async build(overlay: VirtualTable, pkIndices: readonly number[], keyOf: PkKeyOf): Promise<OverlayKeyIndex> {
		const index = new OverlayKeyIndex(keyOf);
		if (!overlay.query) return index;
		for await (const row of overlay.query(makeFullScanFilterInfo())) {
			index.add(pkIndices.map(i => row[i]));
		}
		return index;
	}
}

/**
 * Discards `state`'s key index; the next merged read rebuilds it. Also advances the epoch a
 * rebuild in progress checks before storing its result (see {@link resolveOverlayKeyIndex}).
 */
export function invalidateOverlayKeyIndex(state: ConnectionOverlayState): void {
	state.keyIndex = undefined;
	state.keyIndexEpoch = (state.keyIndexEpoch ?? 0) + 1;
}

/**
 * Records that the overlay now holds a row at `pk`. While the index is stale there is nothing
 * to add to — the rebuild will see the row — but a rebuild whose scan is already under way may
 * have passed it, so the write advances the epoch like an invalidation does.
 */
export function recordOverlayKey(state: ConnectionOverlayState, pk: readonly SqlValue[]): void {
	if (state.keyIndex) {
		state.keyIndex.add(pk);
	} else {
		invalidateOverlayKeyIndex(state);
	}
}

/**
 * `state`'s key index, rebuilt by one overlay scan when stale. The rebuilt index is stored
 * only when no write or invalidation landed while its scan was suspended; otherwise it serves
 * this one read, which is exactly as current as the scan it came from, and the next read
 * rebuilds again.
 */
export async function resolveOverlayKeyIndex(
	state: ConnectionOverlayState,
	pkIndices: readonly number[],
	keyOf: () => PkKeyOf,
): Promise<OverlayKeyIndex> {
	if (state.keyIndex) return state.keyIndex;
	const epoch = state.keyIndexEpoch;
	const built = await OverlayKeyIndex.build(state.overlayTable, pkIndices, keyOf());
	if (state.keyIndexEpoch === epoch && !state.keyIndex) state.keyIndex = built;
	return built;
}
