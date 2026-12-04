----
description: When a transaction writes a table that feeds a materialized view, the engine can commit the view's stored rows before the table write they were computed from; a durable module that wants to save both in one commit cannot, and a crash in between leaves the view ahead of its source. The engine should commit a view's backing after everything else in the transaction.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database-transaction.ts (`openParticipants` ~318, `commitOpenConnections` ~328, the "committed in lockstep with the source write" comment ~426)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`getBackingConnection` ~303 — where a backing host's connection is created and registered)
  - packages/quereus/src/vtab/backing-host.ts (`BackingHost.connect` / `ownsConnection`)
  - packages/quereus/src/vtab/connection.ts (`VirtualTableConnection`, for the opt-in alternative)
  - packages/quereus-isolation/src/isolation-module.ts (`commitConnectionOverlays` ~588 — the commit-time copy of overlays into the underlying module)
  - docs/mv-backing-host.md (§ Cross-module atomicity; the store-host paragraph saying ordering between the two registered connections "is immaterial")
----

# Commit a materialized view's backing after the writes it derives from

Filed from SiteCAD, where lamina (a durable Quereus module) stores a maintained table's rows and relies on them being in the same commit as the source rows they were computed from. Measured against `@quereus/quereus` and `@quereus/isolation` 5.9.0.

## What happens today

`TransactionManager.commitOpenConnections` commits every open connection sequentially in registration order. A materialized view's (or maintained table's) backing connection is registered by `getBackingConnection` whenever the engine first needs it — including the create-time fill. Under `IsolationModule`, the wrapper's own connection for a source table is registered only at the first write to that table. So a schema that declares the maintained table before anything writes its source gets this order:

- the underlying module's connection to `src` — registered when the create-time fill read `src`;
- the backing host's connection to `mt` — registered by the create-time fill;
- the isolation wrapper's connection to `src` — registered at the first `insert into src`.

Repro shape: `create table src …`, then `create table mt … maintained as select id, v from src`, then `insert into src …` and commit, all over a durable module wrapped in `IsolationModule`.

On each commit after that: the underlying `src` connection commits with nothing to write (the rows are still in the wrapper's overlay); then the backing connection commits the maintained rows; then the wrapper's connection copies the overlay into the underlying module and commits the source rows. The backing reaches durable storage before its source, in a separate commit. A crash or commit fault between the last two leaves the maintained table ahead of its source on disk.

The engine's own comment in `commitTransaction` says the backing is "committed in lockstep with the source write"; the registration order does not deliver that under the isolation wrapper.

## Why order matters to a module

A module can close the crash window itself only if it sees the source write first. Lamina does this: the source table's commit picks up the backing's pending rows and writes both in one storage commit, and the backing connection's own `commit()` then only publishes. That works whenever the source's commit runs before the backing connection's. When the backing commits first, there is nothing to ride on, so it must write its rows in a commit of its own.

The same question may apply to the store host. `docs/mv-backing-host.md` says that with `beginAtomicBatch` a source write and its same-module backing write commit "in one all-or-nothing batch", and that under the isolation wrapper "ordering between the two registered connections is immaterial". If the store's coordinator commits when the backing's `StoreConnection` commits, and the wrapper's overlay copy for the source lands afterwards in a second coordinator transaction, the store has the same tear. Not verified — check it while planning.

## Expected behaviour

Every source write a backing derives from reaches its module's commit before the backing connection's `commit()` is called, whatever order the connections were registered in. Rollback is unchanged.

## Proposed change

In `commitOpenConnections`, commit connections created for a `BackingHost` after every other open participant — still sequentially, still in registration order among themselves. Quereus creates and registers these connections itself in `getBackingConnection`, so it can mark them there (or test `host.ownsConnection`). Every source write then reaches its module's commit first: either the module's own connection, or the isolation wrapper's, whose first commit copies every overlay of the database.

MV-over-MV: a backing that is itself a source of another backing. Ordering backings among themselves by registration order is probably enough, since an upstream backing is created (and its connection registered) before its dependent's fill reads it, but the plan should confirm that or order backings by dependency.

Alternative: an optional `VirtualTableConnection` property, set by the module on the connection its `BackingHost.connect()` returns, asking to be committed after the others. More general, but every backing module has to opt in, and the guarantee the docs already state would hold only for modules that do.

## Ruled out on the module side

Recorded so the plan does not revisit them:

- Unregistering and re-registering the backing connection each transaction to move it to the end — `unregisterConnection` is deferred inside an implicit transaction, so the connection never leaves.
- A second "tail" connection registered at the first maintenance — accumulates one per transaction for the same reason, or, kept as one, lands before connections registered later.
- Writing the rows from a post-commit watcher — watcher errors are swallowed, so a failed write would be silent.
- Deferring the backing's write to the module's next commit — when none follows, nothing writes the rows before the SQL commit returns.

## Acceptance

- A test under `IsolationModule` over a module whose connections record their commit order: declare `mt` before the first write to `src`, write `src`, commit; the backing connection commits last.
- `docs/mv-backing-host.md` states the commit-order guarantee backing hosts may rely on, and the store-host paragraph is corrected if the store question above turns out to be real.
- A published `@quereus/quereus` release carrying the change (SiteCAD/lamina bump to it and add their own acceptance case in `lamina-quereus-test/src/backing-commits-with-its-source.test.ts`).
