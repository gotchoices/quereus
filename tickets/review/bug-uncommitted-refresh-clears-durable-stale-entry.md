description: The store now keeps a materialized view on its list of out-of-date views until the refreshed rows are actually saved, so a crash or an early close no longer makes the next session serve wrong results.
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # staleMvRecord, staleMvsAwaitingCommit, updateStaleMvRecord, releaseCommittedStaleMvs, closeStaleMvRecord, createCoordinator override
  - packages/quereus-store/src/common/store-module-base.ts             # createCoordinator split out of getCoordinator
  - packages/quereus-store/src/common/store-module.ts                  # closeAll takes the names from closeStaleMvRecord
  - packages/quereus-store/src/common/key-builder.ts                   # comment only
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md                                            # new subsection "The record of stale views"
  - docs/view-persistence.md
difficulty: medium
----
# A view stays on the stale list until its rows are committed

`StoreModule` names the materialized views whose stored rows may lack source changes, in the durable list (`\x00meta\x00stale_mvs`, atomic providers) and in the clean-shutdown marker (all providers). A reopen adopts the stored rows of any view not named. The names used to be recomputed from the in-memory flags each time, so a view dropped off as soon as its flag cleared or it left the in-memory catalog.

## What changed

The names are now a record (`staleMvRecord`) that lasts across events, on every provider. The rules are in the doc comment on `updateStaleMvRecord` and in `docs/mv-backing-host.md`:

- A name enters when its view is stale or behind, or when `rehydrateCatalog` could not import it. This replaces `unimportedMvs`.
- It leaves when the flags are clear and the coordinator has nothing uncommitted, or on `materialized_view_removed`. If the coordinator is in a transaction, the name goes into `staleMvsAwaitingCommit` and leaves in the `onCommit` callback, after the batch is written.
- It stays when the database holds no maintained table of that name (closed database, detached schema, failed import).

Differences from the ticket's prototype:

- The callback is registered in a `createCoordinator()` factory that `getCoordinator()` calls, not by overriding `getCoordinator()`.
- On commit, the waiting set is cleared and the ordinary update runs with "nothing uncommitted", instead of deleting the waiting names directly. A name whose flag was set again, or whose table is no longer in the catalog, therefore stays.
- `closeAll` also clears the waiting set, so a commit in a later session on the same module instance cannot release a name whose rows were discarded.

`packages/quereus/src` is unchanged.

## Tests added, all in `mv-rehydrate-adopt.spec.ts`

- *stays on the durable list until its refresh commits* (stale, behind): crash inside `begin; refresh`, then the reopened view returns the body's rows.
- *leaves the durable list once its refresh commits* (stale, behind): the list is `[]` after an explicit commit.
- *autocommit refresh shortens the list only after its rows are written*: the list is read from the provider when the batch finishes writing.
- *rolling back the refreshes of two MVs*: no shorter list is written between the two undo events.
- *a close that discards an uncommitted refresh* and *closing the database before the module*: both on the non-atomic provider, through the marker.

The first, third, fourth and last groups failed before the change (6 tests). The two commit tests passed before it too; they guard against a name that is never released.

## Validation

`@quereus/store` tests (2,043), typecheck and build; every other workspace's tests, `@quereus/quereus` included (11,502); lint; `docs:check`; the `scripts` tests. All passed. Suites were run in parallel shards, not as one `yarn test`. `yarn test:store` was not run.

## Known gaps

- A detached schema (`SchemaManager.removeSchema`) keeping its stale view on the list follows from the "stays" rule but has no test of its own.
- Calling `closeAll` and then reusing the same module instance with a new `Database` is reasoned about, not tested.
- The record does not cover rows left uncommitted by *attaching* a derivation. Verified and filed as `bug-uncommitted-attach-is-adopted-with-old-rows`.
- `rehydrateCatalog` still writes a list that lacks the views it has not refilled yet. Added to `bug-store-session-before-rehydrate-erases-stale-list`, whose design covers it.
- Accepted: a crash after the rows commit but before the shorter list is written costs one extra recompute on reopen.
