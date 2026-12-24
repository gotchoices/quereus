description: The store now keeps a materialized view on its list of out-of-date views until the refreshed rows are actually saved, so a crash or an early close no longer makes the next session serve wrong results.
architecture: docs/mv-backing-host.md#the-record-of-stale-views
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts      # staleMvRecord, staleMvsAwaitingCommit, updateStaleMvRecord, releaseCommittedStaleMvs, closeStaleMvRecord, createCoordinator override
  - packages/quereus-store/src/common/store-module-base.ts             # createCoordinator split out of getCoordinator
  - packages/quereus-store/src/common/store-module.ts                  # closeAll takes the names from closeStaleMvRecord
  - packages/quereus-store/src/common/key-builder.ts                   # comment only
  - packages/quereus-store/test/mv-rehydrate-adopt.spec.ts
  - docs/mv-backing-host.md
  - docs/view-persistence.md
----
# A view stays on the stale list until its rows are committed

`StoreModule` names the materialized views whose stored rows may lack source changes, in a durable list (atomic providers) and in the clean-shutdown marker (all providers). A reopen adopts the stored rows of any view not named. The names used to be recomputed from in-memory flags on each schema event, so a refresh inside an open transaction removed a view from the list before its rows were saved.

The names are now a record that lasts across events. A name enters when its view is stale, behind or could not be imported. It leaves when the flags are clear and the coordinator has committed, or when the view is dropped or detached. It stays while the database holds no maintained table of that name. The rules are in `docs/mv-backing-host.md` § The record of stale views and on `updateStaleMvRecord`.

## Review findings

**Read:** the implement diff before the handoff; `transaction.ts` (callback order, failed commit, early commit); the engine's refresh, attach, rename and behind-mark paths; the documents that mention the stale list (`mv-backing-host.md`, `view-persistence.md`, `store.md`, `todo.md`, the store README).

**Probed with a throwaway spec, since deleted.** All 16 cases passed, on an atomic in-memory provider; all but the last two ran for both a stale view and one marked behind:

- `rollback to savepoint` over a refresh, then commit: the name stays. Refreshing again before the commit releases it.
- Renaming the view after an uncommitted refresh: the rename commits the module's pending rows first, so the reopened view is correct. Renaming a view that is out of date moves the name on the list.
- Dropping an out-of-date view removes its name.
- `closeAll` during an uncommitted refresh, then the same module instance with a new `Database`. The handoff listed this as untested.
- A module wrapped in `IsolationModule`: the name waits for the commit, even when the source change is only in the wrapper's overlay and the refresh changes no rows.
- A detached schema keeps its view's name. The handoff listed this as untested.
- A refresh that changes the view's columns inside a transaction.

**Defects in the change:** none found.

**Fixed here (minor):**

- `updateStaleMvRecord` was `protected` with no caller outside its class; it is now `private`.
- The doc comment on `STALE_MVS_META_NAME` had an overlong line and an unclear clause about refreshed views; reworded.

**Tests:** none added or cut. The detached-schema and savepoint cases take the same branches as the existing closed-database and rollback tests.

**Tickets filed:** none. The two related gaps already have tickets: `bug-uncommitted-attach-is-adopted-with-old-rows` and `bug-store-session-before-rehydrate-erases-stale-list`.

**Tripwires:** none new. The existing `NOTE:` on `persistStaleMvSetIfChanged`, about one synced write per behind mark, still applies.

**Accepted cost:** a crash after the rows commit but before the shorter list is written causes one extra recompute on reopen. It is documented.

**Documentation:** matches the code; no edits needed beyond the implement stage's.

## Validation

After the review edits: `@quereus/store` build, typecheck and tests (2,043 passing); the LevelDB plugin (89), IndexedDB plugin (179), isolation (485) and sync (879) tests; `yarn lint`; `yarn docs:check`; and `yarn test:store` (11,495 passing, 30 pending), which the implement stage had not run. The remaining workspaces' tests were not repeated: the review changed only one access modifier and one comment, both in `@quereus/store`.
