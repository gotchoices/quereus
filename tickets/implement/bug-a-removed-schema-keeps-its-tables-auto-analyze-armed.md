description: Removing a schema leaves parts of the engine still tracking its tables by name. If a schema of the same name is added again, that leftover tracking is applied to the new schema's tables — a background statistics scan runs against the wrong table, and a change subscription on the old table fires for the new one. Announce the removal so every part that tracks tables by name forgets them.
architecture: docs/sql-txn.md#95-analyze
files:
  - packages/quereus/src/schema/change-events.ts   # SchemaChangeEvent union + SchemaChangeNotifier; add the new event here
  - packages/quereus/src/schema/manager.ts         # removeSchema (~l.787-818) — fires the event; its NOTE asked for exactly this
  - packages/quereus/src/util/qualified-name.ts    # splitBaseKey; add the shared "is this key under that schema" helper
  - packages/quereus/src/core/database-auto-analyze.ts          # subscribeToSchemaChanges ~l.241-277, dropEntry ~l.422
  - packages/quereus/src/core/database-watchers.ts              # subscribeToSchemaChanges ~l.104, subscriptionsForTable/invalidateForTable ~l.282-296
  - packages/quereus/src/core/database-assertions.ts            # subscribeToSchemaChanges ~l.194, invalidateAssertion ~l.205, releaseCached ~l.227
  - packages/quereus/src/core/database-cardinality-feedback.ts  # subscribeToSchemaChanges ~l.550
  - docs/schema.md                # § Schema Change Events — the event-type table and the "All events carry" contract line
  - docs/sql-txn.md               # § 9.5 ANALYZE → Automatic statistics refresh — the practice bullets
  - docs/change-scope.md          # § Schema-change invalidation (~l.462)
repro: verified — two failing tests written and run at HEAD (`abe766586`); both reproductions are in this ticket, ready to paste.
difficulty: medium
---

Carried over from `tickets/fix/`. The fix stage reproduced the reported auto-analyze bug, found a second verified bug of the same shape in the watcher, and checked the three other candidate listeners the `removeSchema` NOTE named. What follows is settled: build it.

# Root cause, one site

`SchemaManager.removeSchema` (`packages/quereus/src/schema/manager.ts:787`) empties and deletes a schema without announcing anything on the schema-change channel. Everything that keeps per-table state keyed by the lowercased `schema.table` string therefore keeps that state, and matches it by name against whatever takes the name next. There is no SQL `DETACH` verb in Quereus — `removeSchema` is a host API, so this path is reached only programmatically (SiteCAD opens every scenario under the schema name `scenario` on one `Database`, removing and re-adding that schema per open).

The site's own NOTE already proposed the fix: a `schema_removed` change event that `removeSchema` fires and every listener keeping per-table state handles. Do that.

# What each listener actually does — all four checked

**`AutoAnalyzeManager` — verified bug, the reported one.** Entries are dropped only on `table_removed`. After the removal the entry for `scenario.entityprop` is still present with an armed debounce timer; when it fires, `findTable` resolves the key to the *new* schema's table and `ANALYZE` scans it. The table that took the writes never gets its refresh, and the drift counter is reset against a table that never drifted. Measured in SiteCAD on 6.1.0: one run in ~40 of its open-cost guard read extra pages, worst case 618 of a 951-read span attributed to `AutoAnalyzeManager.refresh` → `Database.exec` → `collectTableStatistics`.

**`WatcherManager` — verified bug, not previously reported.** `invalidateForTable` runs on `table_removed`/`table_modified` only, and `ActiveSubscription.tables` holds plain `schema.table` strings with no identity guard. A `db.watch` subscription on `s.t` survives the removal and fires for writes to the *re-added* `s.t`. Confirmed: handler fired twice where once is correct. This contradicts `docs/change-scope.md` § Schema-change invalidation, which promises a subscription whose table is "dropped or altered" is disposed.

**`AssertionEvaluator` — a leak, no wrong result demonstrated.** Cached plans are keyed `schema.assertion` and released only when `getOrCompilePlan` re-consults them under a newer `schemaGeneration`. A removed schema's assertions leave the catalog, so they are never re-consulted and never released: their compiled plan, their `DeltaExecutor` subscription and their capture-spec demand all stay live, and `executor.runAll()` walks the dead subscription on every commit that has any surviving assertion. Checked whether it mis-enforces against a re-added table: it does **not** — the stale plan reads the old `VirtualTable`, so an insert that violates the removed assertion on the new table is accepted (test written and passing at HEAD). So this arm is cleanup, not a correctness fix. A removal also fails to bump `schemaGeneration`, so an assertion elsewhere that references the removed schema keeps a plan compiled against it until some other table event bumps the generation.

**`CardinalityFeedbackManager` — a bounded leak only, and its own NOTE is accurate.** Every read is guarded by object identity (`entry.schema === table`, `validEntry`), so a re-added schema's fresh `TableSchema` never matches a stale entry; the entry is replaced on the next record and ages out under the LRU cap. Handle the event anyway — it is two lines and it stops the leak — but do not describe it as a bug fix.

# Checked and needing no change

- **`MaterializedViewManager`** — already covered, directly: `removeSchema` calls `db.releaseSchemaMaintenance(lowerName)`. Leave that call where it is; do not move it onto the new event.
- **Prepared statements (`core/statement.ts`)** — verified fine. Its listener keys on `objectName`, and the `create table s.t` that repopulates the re-added schema fires `table_added` for the same name, which invalidates the cached plan. A prepared `select` across a remove/re-add reads the new table (test written and passing at HEAD). Make sure the new union member does not break its `event.objectName` read — see *Type-shape work* below.
- **`MemoryTableModule.onCatalogChange`** and **`SchemaManager`'s own self-listener** — neither needs the new event. The self-listener's reverse-FK and lens-gate resets are already called directly from `removeSchema`; leave them.
- **`quereus-store`'s `store-module-schema-sync`** — must keep ignoring schema removal. Removing a schema is a *detach*, not a drop: its persisted catalog entries and view DDL must survive. Do not add a persistence or forget path for the new event, and say so in a `NOTE:` at that listener's switch so a later reader does not add one.

# The event

```ts
/**
 * Emitted after `SchemaManager.removeSchema` has emptied a schema and deleted it from
 * the catalog — the host-side "detach". Carries no object payload: the schema's tables,
 * views, functions and assertions are already gone by the time listeners run.
 *
 * `objectName` is the removed schema's own name, because the object being removed IS
 * the schema. That keeps the union's "every event carries schemaName and objectName"
 * contract (docs/schema.md § Schema Change Events) true, which is what lets the
 * notifier's dispatch log and the registered-object check stay as they are.
 */
export interface SchemaRemovedEvent {
	type: 'schema_removed';
	schemaName: string;
	objectName: string;
}
```

Add it to the `SchemaChangeEvent` union. Fire it from `removeSchema` **after** `this.schemas.delete(lowerName)` and after `releaseSchemaMaintenance` — a listener must see the schema and its tables already absent (`_findTable` answering `undefined`) and maintenance already released, the same ordering reason the existing comment gives for `releaseSchemaMaintenance` sitting after the delete.

Carry no list of removed table names. Listeners match on the key's schema segment instead, which also sweeps keys whose table had already left the schema — auto-analyze's NOTE records one such family, the `<table>__rekey_<ms>` shadow-table entries a primary-key rebuild leaves behind.

## Type-shape work

Giving the event an `objectName` is what keeps this small; verify it rather than assume it. Two places read `event.objectName` off the bare union (`SchemaChangeNotifier.notifyChange`'s dispatch log and `assertAnnouncedTableIsRegistered`, both in `change-events.ts`), and `core/statement.ts`'s listener reads it after a `startsWith`-based type test that does not narrow the union. All three keep compiling with the shape above. `statement.ts` needs no behaviour change either: its `if`/`else` chain ends in a bare `return` and none of its `startsWith` tests match `schema_removed`.

`yarn workspace @quereus/quereus run lint` (eslint + the test-file `tsc` pass) is the check that nothing else destructures the union; run it, don't eyeball it.

## Shared helper

Three of the four listeners — and the fourth, assertions, whose cache key has the same `schema.name` shape — need the same predicate. Put it next to `splitBaseKey` in `packages/quereus/src/util/qualified-name.ts` rather than writing four prefix tests:

```ts
/**
 * Whether a flat lowercased `schema.object` key belongs to `schemaName`. Splits
 * rather than prefix-matching so it inherits {@link splitBaseKey}'s first-dot rule
 * (a quoted object name may legally contain a dot).
 */
export function baseKeyIsInSchema(base: string, schemaName: string): boolean {
	return splitBaseKey(base)[0] === schemaName.toLowerCase();
}
```

# Reproductions

Both of these were run at `abe766586` and fail. Put them in one new file, `packages/quereus/test/schema/remove-schema-listener-state.spec.ts`, beside the existing `remove-schema-maintenance.spec.ts`. Two tests, one per verified defect; no test for the assertion or cardinality-feedback arms, which are cleanup with no observable wrong result.

The re-added schema needs a second `MemoryTableModule` instance: the memory module keeps its own tables across a schema removal, so re-creating `s.t` on the original module collides with `Memory table 't' already exists in schema 's'`. `remove-schema-maintenance.spec.ts` already does this with a `store2` registration — follow it.

```ts
it('forgets a removed schema table entry and its armed refresh', async () => {
	db.setOption('auto_analyze_min_mutations', 3);
	db.schemaManager.addSchema('s');
	await db.exec('create table s.t (id integer primary key, v integer)');
	await db.exec('insert into s.t values (1, 10), (2, 20), (3, 30)');

	const before = db._autoAnalyze.getEntry('s.t');
	assert.ok(before, 'the commit must have armed a crossing for s.t');
	assert.ok(before.timer !== undefined, 'a refresh must be armed');

	db.schemaManager.removeSchema('s');

	assert.equal(db._autoAnalyze.getEntry('s.t'), undefined, 's.t must not outlive its schema');
	assert.deepEqual(db._autoAnalyze.trackedTables(), [], 'nothing tracked after the removal');
});
```

Fails at HEAD with the entry still present and its `timer` an armed `Timeout`. The end-to-end form of the same thing — re-add `s` on a second module, create `s.t`, change one row, `await db._whenAutoAnalyzeIdle()`, and assert `refreshCount()` did not move — also fails at HEAD (`1 !== 0`); it is the more faithful statement of the user-visible defect but needs the second module and is slower, so prefer the entry-level assertion above and skip the end-to-end variant.

```ts
it('disposes a change subscription whose table left with its schema', async () => {
	db.schemaManager.addSchema('s');
	await db.exec('create table s.t (id integer primary key, v text) using memory');
	let fired = 0;
	const sub = db.watch(fullWatch('s', 't'), async () => { fired++; });
	await db.exec(`insert into s.t values (1, 'a')`);
	await delay(20);
	expect(fired, 'baseline fire').to.equal(1);

	db.schemaManager.removeSchema('s');
	db.schemaManager.addSchema('s');
	db.registerModule('store2', new MemoryTableModule());
	await db.exec('create table s.t (id integer primary key, v text) using store2');
	await db.exec(`insert into s.t values (9, 'z')`);
	await delay(20);
	expect(fired, 'must not fire for the new schema table').to.equal(1);
	sub.unsubscribe();
});
```

Fails at HEAD with `fired === 2`. `fullWatch` is the three-line `ChangeScope` helper from `test/core/watch-handler-reentrant.spec.ts`, widened to take a schema name.

# Docs

- `docs/schema.md` § Schema Change Events: a `schema_removed` row in the event-type table (payload *(schema name only)*, "After `SchemaManager.removeSchema` — the host-side detach"), and a sentence under the naming contract saying this event's `objectName` is the schema's own name.
- `docs/sql-txn.md` § 9.5 → Automatic statistics refresh: one practice bullet beside "Staleness counting restarts when the process does" — removing a schema forgets its tables' drift and cancels any refresh armed for them, so a schema re-added under the same name starts clean.
- `docs/change-scope.md` § Schema-change invalidation: say that removing a table's schema disposes the subscription too, not only a drop or alter of the table.

Update the stale NOTEs rather than leaving them to contradict the code: the `removeSchema` NOTE listing the four listeners, and the `AutoAnalyzeManager.subscribeToSchemaChanges` NOTE that says detached entries are "harmless today". The rename half of that second NOTE (an `ALTER TABLE … RENAME` leaves the old name's entry behind, including one `__rekey_` entry per primary-key rebuild) is a **different** event path and stays out of scope — leave that paragraph standing.

Adding a matching `schema_added` event is out of scope: nothing needs it, because the `table_added` events that repopulate a re-added schema already reach every dependent.

# TODO

- Add `SchemaRemovedEvent` to `packages/quereus/src/schema/change-events.ts` and to the `SchemaChangeEvent` union, with the doc comment above.
- Add `baseKeyIsInSchema` to `packages/quereus/src/util/qualified-name.ts`.
- Fire `schema_removed` from `SchemaManager.removeSchema`, after the schema delete and after `releaseSchemaMaintenance`.
- `AutoAnalyzeManager`: handle the event by dropping every entry whose key is under the removed schema, via the existing `dropEntry` so armed timers are cleared.
- `WatcherManager`: handle the event by disposing every active subscription any of whose `tables` keys is under the removed schema; reuse the `invalidateForTable` logging shape so the disposal is traceable by `Subscription.id`.
- `AssertionEvaluator`: handle the event by releasing and deleting every cached plan whose key is under the removed schema (the `invalidateAssertion` body already does the release+delete — reuse it), then bump `schemaGeneration` so surviving assertions that referenced the schema recompile.
- `CardinalityFeedbackManager`: handle the event by deleting every entry under the removed schema. Keep its existing NOTE honest — the identity guard is why this was never a wrong result.
- Add the `NOTE:` at `quereus-store`'s `store-module-schema-sync` switch recording that a schema removal is a detach and must not forget persisted catalog entries or view DDL.
- Add `packages/quereus/test/schema/remove-schema-listener-state.spec.ts` with the two reproductions above.
- Update `docs/schema.md`, `docs/sql-txn.md` § 9.5 and `docs/change-scope.md` as listed, and the two stale NOTEs.
- `yarn build`, then `yarn workspace @quereus/quereus run lint`, then `yarn test`.
