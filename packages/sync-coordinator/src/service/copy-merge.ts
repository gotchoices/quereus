/**
 * Bringing a local copy of unknown origin up to what the bucket holds.
 */

import { compareHLC, type ChangeSet, type SchemaMigration, type SyncManager } from '@quereus/sync';

/** Changes added to a copy in one apply, so that applies of clients get their turn in between. */
const CHANGES_PER_APPLY = 1000;

/** Whether a copy holds neither rows, nor deletions, nor schema changes. */
export async function isEmptyCopy(copy: SyncManager): Promise<boolean> {
	for await (const chunk of copy.getSnapshotStream()) {
		if (chunk.type !== 'header' && chunk.type !== 'footer') return false;
	}
	return true;
}

/**
 * Add everything `bucketState` holds to `copy`; whatever only the copy holds stays.
 *
 * Both schemas are brought level first, which also changes `bucketState`. A row is filed under
 * the table that has its name at that moment, so rows of a table that the copy has dropped
 * since would otherwise come back, into its successor of the same name if there is one.
 * Simply replaying batches the copy already has does the same.
 *
 * No other schema change may reach `copy` from the call until this is done.
 */
export async function addMissingChanges(copy: SyncManager, bucketState: SyncManager): Promise<void> {
	// The copy goes first, even if there is nothing to add: this waits for applies already under way.
	await copy.applyChanges(asChangeSets(await migrationsOf(bucketState)));
	await bucketState.applyChanges(asChangeSets(await migrationsOf(copy)));

	const changeSets = await bucketState.getChangesSince(copy.getSiteId());
	for (const group of inGroups(changeSets)) {
		await copy.applyChanges(group);
	}
}

/** The schema migrations a replica has recorded, which its snapshot stream sends before any table. */
async function migrationsOf(replica: SyncManager): Promise<SchemaMigration[]> {
	const migrations: SchemaMigration[] = [];
	for await (const chunk of replica.getSnapshotStream()) {
		if (chunk.type === 'schema-migration') migrations.push(chunk.migration);
		else if (chunk.type !== 'header') break;
	}
	return migrations;
}

function asChangeSets(migrations: SchemaMigration[]): ChangeSet[] {
	if (migrations.length === 0) return [];
	const { hlc } = migrations.reduce((latest, next) => compareHLC(next.hlc, latest.hlc) > 0 ? next : latest);
	return [{ siteId: hlc.siteId, transactionId: 'schema', hlc, changes: [], schemaMigrations: migrations }];
}

function* inGroups(changeSets: ChangeSet[]): Generator<ChangeSet[]> {
	let group: ChangeSet[] = [];
	let size = 0;
	for (const changeSet of changeSets) {
		group.push(changeSet);
		size += changeSet.changes.length;
		if (size >= CHANGES_PER_APPLY) {
			yield group;
			group = [];
			size = 0;
		}
	}
	if (group.length > 0) yield group;
}
