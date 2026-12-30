---
description: If the browser itself closes the app's stored database (a disk fault, or the user clearing site data), every later read and write fails until the page is reloaded, even if storage works again.
architecture: docs/store.md
files:
  - packages/quereus-plugin-indexeddb/src/manager.ts   # the four places that open a connection and set `db.onversionchange`
  - packages/quereus-plugin-indexeddb/src/store.ts
repro: static
severity: edge-case
likelihood: unusual
tradeoffs: Reloading the page already recovers, the event is rare, and reopening after cleared site data needs a decision about a database that is now empty.
---

# What is wrong

A browser can close an IndexedDB connection without being asked. It then aborts the open transactions and fires a `close` event on the `IDBDatabase`. `IndexedDBManager` handles `versionchange` (another tab wants to upgrade) by dropping its connection, but it does not listen for `close`. `this.db` keeps pointing at the closed connection, `ensureOpen()` returns it, and every `db.transaction(...)` throws `InvalidStateError`.

The write in progress at that moment does fail correctly, because writers settle on the transaction's `abort` event. The problem is every operation after it.

Found by reading the code. To confirm it, dispatch a `close` event on the connection after closing it in a test with `fake-indexeddb`, then read from the store.

# Expected

- After an unrequested close, the manager no longer hands out the dead connection. The next operation reopens the database, or fails with an error that says what happened.
- If the database was deleted (site data cleared), the session must not carry on as if its tables were still stored: the reopened database has only the system object stores, while the engine still has the tables in its schema.
- The connection event handlers are set in one place. The same `onversionchange` block is now written out four times.
