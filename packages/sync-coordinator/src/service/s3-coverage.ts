/**
 * What this process knows about each local copy and the bucket: whether the copy
 * can be deleted, and whether its snapshot may become the newest one.
 *
 * Kept in memory only. After a restart every folder on disk is unknown, and the
 * coordinator has to find out (`CoordinatorService.completeFromBucket`).
 */

interface CopyState {
	/** The copy holds everything the bucket holds. A snapshot of a copy that does not would hide the rest. */
	complete: boolean;
	/** The bucket holds everything the copy held before this process applied its first batch. */
	earlierDataCovered: boolean;
	/** Batches this process applied that are not known to be in the bucket. */
	readonly unconfirmed: Set<symbol>;
}

export class S3Coverage {
	private readonly copies = new Map<string, CopyState>();

	/**
	 * Record an applied batch. Call this before its upload starts.
	 * @returns to be called once the bucket holds the batch
	 */
	batchApplied(databaseId: string): () => void {
		const { unconfirmed } = this.stateOf(databaseId);
		const batch = Symbol();
		unconfirmed.add(batch);
		return () => { unconfirmed.delete(batch); };
	}

	/**
	 * Call this right before a snapshot starts to read the copy: a batch applied later may be missing from it.
	 * @returns to be called once the bucket holds the snapshot
	 */
	snapshotStarted(databaseId: string): () => void {
		const state = this.stateOf(databaseId);
		const read = [...state.unconfirmed];
		return () => {
			state.earlierDataCovered = true;
			for (const batch of read) state.unconfirmed.delete(batch);
		};
	}

	/** The copy was emptied and filled from the bucket, so nothing recorded about it before applies. */
	restored(databaseId: string): void {
		this.copies.set(databaseId, { complete: true, earlierDataCovered: true, unconfirmed: new Set() });
	}

	/** Everything the bucket holds has been added to the copy. */
	completed(databaseId: string): void {
		this.stateOf(databaseId).complete = true;
	}

	/** The copy held no data when it was looked at. The bucket may hold some, so this does not make it complete. */
	foundEmpty(databaseId: string): void {
		this.stateOf(databaseId).earlierDataCovered = true;
	}

	/** Whether a snapshot of the copy may become the newest one in the bucket. */
	isComplete(databaseId: string): boolean {
		return this.copies.get(databaseId)?.complete ?? false;
	}

	/** Whether everything in the copy can be restored from the bucket, so that the copy can be deleted. */
	isCovered(databaseId: string): boolean {
		const state = this.copies.get(databaseId);
		return state !== undefined && state.earlierDataCovered && state.unconfirmed.size === 0;
	}

	/** How many databases hold batches that are not known to be in the bucket. */
	get unconfirmedCount(): number {
		return [...this.copies.values()].filter(({ unconfirmed }) => unconfirmed.size > 0).length;
	}

	private stateOf(databaseId: string): CopyState {
		let state = this.copies.get(databaseId);
		if (!state) {
			state = { complete: false, earlierDataCovered: false, unconfirmed: new Set() };
			this.copies.set(databaseId, state);
		}
		return state;
	}
}
