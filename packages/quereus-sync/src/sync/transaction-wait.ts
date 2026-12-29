/**
 * Says so when a sync batch is held up by an open local transaction.
 *
 * Every write of the store adapter waits for the open transaction to end
 * (docs/sync-transactions.md § A batch waits for an open transaction). A transaction left
 * open, or one whose owner awaits the sync call before ending it, therefore stops all
 * incoming changes with nothing else to show for it.
 */

import type { Database } from '@quereus/quereus';

/** How long a batch waits before the wait is reported. */
const REPORT_AFTER_MS = 10_000;

/**
 * Await `work`, a call that waits for the open transaction to end before it starts, and log
 * one warning if a transaction is still open after {@link REPORT_AFTER_MS}.
 *
 * A check that finds no such transaction says nothing and looks again after the same time:
 * `work` is then running, which can take long (a materialized view being rebuilt), or is
 * queued behind a long statement. While `work` runs it holds the execution mutex, so no
 * caller can have a transaction open.
 */
export async function reportingTransactionWait<T>(db: Database, work: Promise<T>): Promise<T> {
	const timer = setInterval(() => {
		if (!db._isExplicitTransaction()) return;
		clearInterval(timer);
		console.warn(
			`[Sync] A sync batch has waited ${REPORT_AFTER_MS / 1000} seconds and a transaction is open on this database. `
				+ 'No incoming change is applied until it commits or rolls back. '
				+ 'If the code that opened it is awaiting the sync call, neither can finish: end the transaction first.',
		);
	}, REPORT_AFTER_MS);
	try {
		return await work;
	} finally {
		clearInterval(timer);
	}
}
