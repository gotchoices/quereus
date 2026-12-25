---
description: When the browser has no storage space left, or stops a write for another reason, saving neither succeeds nor fails. The commit waits for ever, and every later statement on that database waits behind it until the page is reloaded. The person sees a frozen app and no error.
architecture: docs/store.md
files:
  - packages/quereus-plugin-indexeddb/src/store.ts   # `put` (310-320), `delete` (322-332), `IndexedDBWriteBatch.write` (513-534), `MultiStoreWriteBatch.write` (582-610)
  - packages/quereus-plugin-indexeddb/src/manager.ts   # the rename (417) listens for `abort` already
  - packages/quereus-store/src/common/store-table-base.ts   # `flushStats` (833), started at 821-824 and 1387-1390, awaited in `disconnect` (1236) and `dispose` (1265)
  - packages/quereus-store/src/common/store-module.ts   # `closeAll` (746-811)
  - packages/quereus-plugin-indexeddb/test/write-abort.spec.ts   # new
  - packages/quereus-store/test/stats-persistence.spec.ts
  - docs/store.md   # § IndexedDB Backend (614)
repro: shown by a run on the v6.4.0 source; the cause was read there.
severity: crash
likelihood: edge-case
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

`insert into orders …` on a table in IndexedDB, with the storage quota used up:

1. All requests of the transaction succeed.
2. The browser checks the quota when it commits. It fails and fires `abort` on the transaction, with `QuotaExceededError` in `tx.error`. No request fails, so `error` is not fired.
3. The code listens for `complete` and `error` only. Its promise never settles.
4. The commit holds the execution mutex. Every later statement waits, reads included.

A disk error, storage cleared by the browser, and `tx.abort()` end the same way.

There is a second fault in the same lines. In the `error` handler `tx.error` is still null, because it is set when the transaction aborts. A commit that does fail therefore rejects with `null`.

# Expected

The statement fails with the browser's error, the transaction is rolled back, and the database can be used further. Deleting data, for instance, has to work, because that is how a person gets space back.

# Direction

**One helper**, `transactionDone(tx): Promise<void>`: it resolves on `complete` and rejects on `abort` with `tx.error`, or with `new Error('IndexedDB transaction aborted')` when that is null. It does not listen for `error`: a failed request aborts its transaction, so `abort` always follows. The four writers use it.

**A batch that throws while it is filled.** `write()` of both batches queues its operations in a loop. When one of them throws at once (a key or value the browser refuses), the promise rejects, but the operations before it are already queued, and the browser commits them. The batch is meant to be all or nothing. Catch the exception, call `tx.abort()`, and throw it again.

**Saving the row count must not fail other work.** These writes hang today and will reject from now on:

- The two background saves (`queueMicrotask(() => this.flushStats())`) have nobody who catches. Both are the same six lines. Make them one method, `scheduleStatsFlush()`, which logs a failure.
- `disconnect` runs after a scan. A `select` must not fail because a row count could not be saved. Log it.
- `dispose` runs when a table is dropped. `drop table` must work on a full disk. Log it.
- `analyze` and the other callers that await `flushStats` keep the error.

The count is only an estimate. The next hundred changes or the next `analyze` write it again.

# Edge cases

- The batch keeps its operations after a failure, as today, so a caller can write it again.
- `abort` after `complete` cannot happen. The browser fires exactly one of them.
- `StoreModule.closeAll()` writes the list of stale views before it closes the provider. On a full disk that write rejects from now on, and the provider would stay open. Close it in a `finally`, and let the error reach the caller.

# Related

- `bug-a-second-browser-tab-overwrites-saved-changes-with-its-old-copy` changes the same four writers: each of them has to report its write to the other tabs. Either order works. This one is small and should go first; the report then belongs after `await transactionDone(tx)`.
- `bug-an-edit-saved-just-before-the-app-closes-is-never-sent-to-other-devices` writes a note before every commit and needs this one: on a full disk that note would hang.
- `debt-store-table-dispose-awaits-inflight-stats-flush` (backlog) wants `dispose` to wait for a save that is already running. `scheduleStatsFlush()` is the one place where that promise can be kept.

# Formats

Nothing stored changes, and no query gives another result. `BUILTIN_SEMANTICS_EDITION` does not rise.

# Tests

The Node stand-in for IndexedDB has no quota, so the tests inject the abort: a wrapper around `db.transaction` calls `tx.abort()` after the requests have succeeded. Give every test a short time limit, since the fault is a promise that never settles.

`write-abort.spec.ts`:

- `put`, `delete`, the single batch and the batch over several stores each reject with an `Error`, not with null, and leave the stored data as it was. All four time out today.
- With a database on top: an insert whose commit aborts is reported as failed, the row is not there, and the next `select` and `insert` work.
- A batch whose second operation throws leaves the first one unwritten. It fails today.

`stats-persistence.spec.ts`, with a provider whose statistics store rejects every write: 200 inserts succeed and each failed save is logged; `select` succeeds; `drop table` succeeds.

The browser's own quota error is not covered by this. `feat-indexeddb-real-browser-smoke` (blocked) is the place for it.

# Reproduction

`fake-indexeddb` has no quota, so the abort is injected through its private `_start` and `_abort`: all requests have succeeded, then the transaction aborts at commit and fires only `abort`, as Chromium does when the quota is used up.

```js
import 'fake-indexeddb/auto';
import { Database } from '@quereus/quereus';
import { StoreModule } from '@quereus/store';
import { createIndexedDBProvider } from '@quereus/plugin-indexeddb';

let failCommit = false;
const start = IDBTransaction.prototype._start;
IDBTransaction.prototype._start = function () {
	if (failCommit && this.mode === 'readwrite' && this._started && this._requests.length === 0 && this._state !== 'finished') {
		return this._abort('QuotaExceededError');
	}
	return start.call(this);
};
const settles = p => Promise.race([
	p.then(() => 'resolved', e => `rejected: ${e?.name}`),
	new Promise(r => setTimeout(r, 2000, 'never settled')),
]);

const db = new Database();
db.registerModule('store', new StoreModule(createIndexedDBProvider({ databaseName: 'quota' })));
await db.exec('create table t (id integer primary key, b text) using store');
await db.exec("insert into t values (1, 'ok')");
await db.exec("begin; insert into t values (2, 'x')");
failCommit = true;
console.log(await settles(db.exec('commit')));
failCommit = false;
console.log(await settles(db.exec('select 1')));
console.log(await settles(db.close()));
// today: never settled, three times
// expected: rejected: QuotaExceededError; resolved; resolved; and before the close, t holds only row 1
```
