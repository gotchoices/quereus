---
description: An open transaction changes one column of a row. Before it commits, another connection or a sync process changes a different column of that row. The commit puts the old value of the other column back, and a storage module that replicates changes then sends the old value to every peer as a new edit.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus/src/vtab/table.ts   # `UpdateArgs` (line 18)
  - packages/quereus/src/runtime/emit/dml-executor.ts   # the `update` arguments of UPDATE (1682) and of `on conflict … do update` (959); `emitAutoUpdateEvents` (1375-1390) already computes the list
  - packages/quereus-isolation/src/isolated-table.ts   # `update` (1366-1672), `writeUncheckedCommittedRow`, `writeRelocatedRow`, `insertTombstoneForPK`
  - packages/quereus-isolation/src/isolation-module.ts   # `createOverlaySchema` (2340)
  - packages/quereus-isolation/src/overlay-rows.ts   # `OverlayEntry`, `collectEntriesFromRows`
  - packages/quereus-isolation/src/flush.ts   # the existence probes (72-76) and the update at commit (91-98)
  - packages/quereus-isolation/src/alter-migration.ts   # `assertColumnNameNotTombstone` (195)
  - packages/quereus-sync/src/sync/local-write-tracker.ts   # the NOTE at 26-31 describes the overwrite
  - docs/module-authoring-mutations.md, docs/mv-ingestion.md
repro: verified by a run with a storage module that stores and replicates each column by itself (2026-12-25). For the in-memory module it follows from the source and needs the first test below.
severity: wrong-result
likelihood: normal-use
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
-- tasks (id integer primary key, title text, done boolean), behind the isolation layer; row (1, 'draft', false)
begin;
update tasks set done = true where id = 1;
-- now another connection commits: update tasks set title = 'final' where id = 1
commit;
-- the row is (1, 'draft', true): 'final' is gone
```

The engine hands a module the whole new row and the old key. The isolation layer keeps that row until commit and writes it back whole. Nothing on the way says that only `done` was set. A module that stores each column by itself has to compare rows to find out. It compares with the row as it is now, sees another `title`, and records `'draft'` as an edit made at commit time. That edit is the newest, so it wins on every peer.

`docs/design-isolation-layer.md` promises no snapshot and no conflict detection: the last commit wins for a value both sides wrote. Here only one side wrote the title.

# Expected

A commit writes the columns that its transaction changed. For a column both sides changed, the last commit still wins.

# Direction

**1. `UpdateArgs.changedColumns?: readonly string[]`**, set only for `update`. It holds the names of the columns whose value the statement changed, by the test the change events use (`sqlValueIdentical` of old and new row). The executor computes it once with a function shared with `emitAutoUpdateEvents`, at both of its update sites. A generated column whose value moved is in the list. `set x = x` gives an empty list. Absent means "unknown, take every column as changed", which is what a direct caller sends.

**2. The overlay remembers it for each row** in a second private column after the deletion marker, as a JSON list of names, or null for "every column".

- First update of a committed row: the list of the statement.
- A later update of the same staged row: the union of both lists. Null and anything is null.
- Null for: an inserted row, `insert or replace`, a row that moved to another key, a deleted row, a deleted row that is written again, and an update without a list.

A column and not a map beside the overlay, because a rollback to a savepoint then restores the list with the row, and an `alter table` in the transaction carries it along. Names and not positions, because dropping a column moves positions, also in rows that an earlier savepoint holds. The new private name is refused for a user's column where the marker's name is.

**3. At commit** the layer already looks up each staged row in the underlying table to choose between insert and update. It keeps the row it finds:

- Row with a list, found: the values written are the row found, with the listed columns taken from the staged row. It passes the list as `changedColumns`.
- Row with a list, not found: another writer deleted it. Nothing is written, just as an `update` that finds the row deleted changes nothing. Today the row is written again, with every column.
- A list that names a column the table no longer has: treat it as null.
- Row without a list: as today.

Build the merged row at the probe and drop the row found, so that a large commit does not hold both.

**4. Rules that span columns.** The checks ran against the staged row. A row that was merged with someone else's change may break a rule no one broke alone. For a unique key, such a row (merged values differ from the staged ones) is written without `trustedWrite` and with `onConflict` abort. The module checks it again, and a conflict fails the commit with a constraint error that says another writer changed the row meanwhile. A `check` over two columns and a stored generated column are not computed again. Peers that merge by column have the same limit. Document it.

# What a module sees

- **Ignores the list, and its reads show the latest committed rows** (the in-memory and the key-value module): correct through step 3.
- **Ignores the list, and its reads show the state when the transaction began:** step 3 finds the old row, so the overwrite stays as it is today. Such a module must write only the listed columns.
- **Stores columns one by one:** it should write only the listed columns in any case. Between the lookup and the write another change can arrive.
- **Used without the isolation layer:** it gets the list with each statement. The key-value module on its own still keeps whole rows until commit and overwrites. Correct the NOTE in `local-write-tracker.ts` so that it names only this case.

# What this does not fix

- `update t set n = n + 1` in two transactions: one step is lost, as before.
- **Materialized views over the table.** They were kept up to date from the row as the transaction saw it. The other writer's column reaches them when the host reports that change. If it was reported while the transaction was open, or read before the commit, a view can lack it. Before this ticket such a view matched the row, because both had lost the change. A host in this position refreshes the view. Say so in `mv-ingestion.md` § *Transaction & visibility contract*.

# Formats

No stored format changes. `changedColumns` is an optional addition. No query gives another result over the same rows, so `BUILTIN_SEMANTICS_EDITION` does not rise. An older module with a newer engine ignores the field. A newer module with an older engine never gets it. Values that were already overwritten do not come back.

# Tests

In `quereus-isolation/test`, with two databases over one shared in-memory module, as the block at `isolation-layer.spec.ts:7465` does it:

- the example above. It fails today;
- both set the same column: the last commit wins. The existing tests for this insert rows and stay as they are;
- two updates in one transaction, of `title` and then of `done`: both are written, and a third column changed elsewhere stays;
- `savepoint s; update … set title …; rollback to s; update … set done …; commit`: a title changed elsewhere stays;
- a value changed and changed back; `set title = title`; an upsert with `do update`;
- `insert or replace`, and delete followed by insert of the same key: the whole row is written;
- a change of the primary key; the row deleted elsewhere: it stays deleted;
- `alter table` with add, drop and rename of a column between the update and the commit;
- a unique key over two columns, one changed on each side, that hits a third row: the commit fails and nothing is stored;
- a table with a cascade from a parent whose key changes.

A module that records its arguments checks the list on both sides, with and without the isolation layer. Then `yarn test:store`.

# Rejected

Keep the committed row of each updated row in memory and compare at commit. It costs one row for each updated row, loses its knowledge at `alter table` and at some savepoint rollbacks, and tells a module nothing.

# Related

- `feat-isolation-forwards-write-scope-at-flush` (backlog) wants two more things kept with each staged row. It can use the same private column. Whichever lands second reuses the first one's way.
- `feat-isolation-overlay-fast-paths` (backlog), proposal 6, would drop the lookup before each write at commit. An update needs it for the merge.
- `bug-a-synced-edit-that-arrives-during-an-open-transaction-is-lost` is the same loss for the plain key-value store. Independent of this one.

# Not verified

- About 20 tests build overlay rows by hand with one private value at the end. Reading a missing second value as null should keep them valid. If the in-memory module refuses the short row, give them a helper.
- That comparing old and new row costs nothing noticeable in a bulk update. Measure 100,000 rows. If it shows, compute the list only for modules that ask for it.

# Reproduction

The second writer here is a sync process that writes to the store below the isolation layer. In `packages/quereus-sync/test/sync`, with two helpers of `_peer-harness.ts`.

```js
import { Database } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
import { InMemoryKVStore, StoreEventEmitter, StoreModule } from '@quereus/store';
import { createStoreAdapter, createSyncModule } from '../../src/index.js';
import { createInMemoryProvider, settle } from './_peer-harness.js';

async function peer() {
	const events = new StoreEventEmitter();
	const db = new Database();
	const storeModule = new StoreModule(createInMemoryProvider().provider, events);
	db.registerModule('store', new IsolationModule({ underlying: storeModule }));
	const { syncManager } = await createSyncModule(new InMemoryKVStore(), {
		transactionSource: db,
		applyToStore: createStoreAdapter({ db, storeModule, events }),
		getTableSchema: (s, t) => db.schemaManager.getTable(s, t),
		keyNormalizerResolver: db.getKeyNormalizerResolver(),
	});
	await db.exec('create table tasks (id integer primary key, a integer, b integer) using store');
	return { db, syncManager };
}
async function relay(from, to) {
	await settle();
	const sets = await from.syncManager.getChangesSince(to.syncManager.getSiteId());
	await to.syncManager.applyChanges(sets.map(cs => ({ ...cs, schemaMigrations: [] })));
	await settle();
}

const A = await peer(), B = await peer();
await A.db.exec('insert into tasks values (1, 0, 0)');
await relay(A, B);
await B.db.exec('update tasks set b = 9 where id = 1');

await A.db.exec('begin');
await A.db.exec('update tasks set a = 1 where id = 1');
await relay(B, A);  // writes b = 9 to the store
await A.db.exec('commit');
for await (const r of A.db.eval('select a, b from tasks')) console.log(r);
// today: a = 1, b = 0
// expected: a = 1, b = 9
```

Once `bug-a-synced-edit-that-arrives-during-an-open-transaction-is-lost` is fixed, the incoming edit waits for the commit, and this no longer shows the fault. Two databases over one shared module, as described under Tests, still do.
