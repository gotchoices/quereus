description: When one transaction writes a table and a materialized view computed from it, the engine now commits the view's storage after the table's (and, for the isolated store, in the same storage commit), so a crash can no longer leave the view ahead of its source on disk. Review the new commit order and its tests.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database-transaction.ts (`backingConnections` WeakSet, `markBackingConnection`, `commitOrder`, `commitOpenConnections`, `TransactionManagerContext.orderBackingConnectionsForCommit`)
  - packages/quereus/src/core/database.ts (`orderBackingConnectionsForCommit`, `_markBackingConnection`)
  - packages/quereus/src/core/database-materialized-views.ts (`orderBackingConnectionsForCommit`, next to `materializedViewRefreshOrder`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`getBackingConnection` — marks on both arms)
  - packages/quereus/src/core/database-materialized-views-plans.ts (`MaterializedViewManagerContext._markBackingConnection`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`resolveAttachConnection` removed; attach reconcile and `rebuildBacking` call `getBackingConnection`)
  - packages/quereus/src/vtab/connection.ts (`isCovering` doc), packages/quereus/src/vtab/backing-host.ts (§ Transactionality)
  - packages/quereus-isolation/test/backing-commit-order.spec.ts (new)
  - packages/quereus-store/test/backing-commits-with-its-source.spec.ts (new)
  - docs/mv-backing-host.md, docs/design-isolation-layer.md (§ Commit), docs/module-authoring.md (`connect()` bullet), docs/invariants.md (MV-002), packages/quereus-store/README.md (§ Atomic multi-store commit)
----

# Review: backing connections commit after their sources

## What changed

`TransactionManager.commitOpenConnections` used to commit the open connections in registration order. It now computes the order up front (`commitOrder`) in three tiers, registration order within each:

1. **Covering** connections (`isCovering === true`, today only the isolation wrapper's `IsolatedConnection`) — their commit flushes staged rows into another module's tables, which must still be open to take them into the same commit.
2. **Ordinary** connections.
3. **Backing** connections — those the engine resolved as a maintained table's backing connection. With two or more, they are sorted by `materializedViewRefreshOrder()` (the existing Kahn's-algorithm source-dependency order), matched on the connection's lowercased `tableName` against `schema.table`; names not found (dropped in the transaction) sort last, stable.

A connection that is both a backing and covering goes in tier 3 (comment at the partition). The order is computed before the first `commit()`, so an ordering error (the cycle backstop) leaves every connection open and `commitTransaction`'s catch rolls them all back. Open-set bookkeeping, rollback, savepoint broadcasts and `commitConnectionEarly` are unchanged.

Backing connections are identified by marking, not by resolving hosts at commit time: `getBackingConnection` calls `Database._markBackingConnection(conn)` on both arms (fresh `host.connect()` and a reused registered connection `ownsConnection` accepts — the memory host reuses the connection a `select` registered). The mark is a `WeakSet` on the `TransactionManager`, kept across transactions. The attach reconcile and refresh rebuild previously had their own copy of the lookup (`resolveAttachConnection`); it is deleted and both call `getBackingConnection` directly, so there is one marking site.

### Why this fixes both reported tears

- **Per-connection hosts (lamina):** the backing connection's `commit()` now always runs after the source's, so the host can fold its pending rows into the source's storage commit.
- **The store (`@quereus/store` under the isolation wrapper):** the coordinator is module-wide. Previously an ordinary store connection registered before the covering connection (in the test, the backing's own host connection) committed the coordinator first, carrying only the backing ops; the wrapper's flush then opened a second coordinator commit for the source rows. Now the covering connection commits first: the flush applies the overlay to the still-open coordinator and commits once, carrying both; the later store connections find no open coordinator transaction and return.

## Tests added

- `packages/quereus-store/test/backing-commits-with-its-source.spec.ts` — `writes the source rows and the derived rows in the same coordinator commit`. Isolated store over `createCountingProvider`; `create table src … using store`, `create table mt … using store maintained as select id, v from src`, then `insert into src`. Wraps the module coordinator's `commit` and records which data stores each call wrote. Before the change: `[['main.mt'], ['main.src']]` (two commits, backing first — reproduced). After: `[['main.mt', 'main.src']]`.
- `packages/quereus-isolation/test/backing-commit-order.spec.ts` — `commits the covering connection first and backings last, in source-dependency order`. `IsolationModule` over memory; `src`, `u` (`create materialized view` sugar over `src`), `d` (`create table … maintained as select … from u`). Asserts the covering connection commits first and the last two commits are `u`'s backing then `d`'s. Before the change it failed on "covering connection first" (`memory-main.src-0` came first).
  - **Contrived step, flag for review:** with the memory host, `d`'s create-fill read of `u` registers the memory connection that `u`'s host later reuses as its backing connection, so `u`'s backing always registers ahead of `d`'s and the dependency arm would pass vacuously on registration order. The test calls the internal `removeConnection` on `u`'s connection after setup ("as a module that registers a connection per transaction would"), so `u`'s backing re-registers after `d`'s at the insert. Preconditions (d registered before u, an ordinary connection present, d's backing registered before the covering connection) are asserted so the test cannot pass vacuously. A per-connection host (lamina, or the store, whose `ownsConnection` only accepts host-created connections) reaches this order naturally.

## Validation run

- `yarn build` — clean.
- `yarn test` — all suites pass (quereus 11258 passing / 23 pending; every other workspace green).
- `yarn test:store` — 11251 passing / 30 pending.
- `yarn lint` — clean; `yarn workspace @quereus/isolation run typecheck` and `@quereus/store` typecheck — clean.
- `node scripts/check-docs.mjs` — OK.

## Known gaps and judgment calls for the reviewer

- **"Zero covering, ≤1 backing = registration order" (ticket's edge-case list) is not exactly true.** With zero covering connections and one backing connection, the single backing still moves to the end of the order; only the sort is skipped. The common no-MV transaction is exact registration order. I believe moving it is the intended guarantee; confirm.
- **Unqualified connection names.** The dependency sort matches `connection.tableName` as qualified `schema.table` (the de facto contract — `removeConnectionsForTable` compares qualified names, and memory/store register qualified). A module registering a bare table name would have its backing sorted as "not found" (last, input order) — still after every source tier, only the MV-over-MV order among backings is lost.
- **Covering connections now commit before underlying ordinary connections even when the underlying one registered first** (read-before-write transactions). Write-first transactions already had this order, and both full suites pass, but this is the broadest behavioural change; worth a look at `commitConnectionOverlays` interactions over memory (the underlying memory connection then commits an empty layer).
- **docs/invariants.md is at 11983 of its 12000-word cap.** The ticket asked to add the two tests as MV-002 guards; the checker allows exactly one `guard:` per invariant, and a separate TXN-002 block would have exceeded the cap. MV-002 got a `code:` pointer to `commitOrder` and one sentence; the full rule lives in `docs/mv-backing-host.md` § Contract highlights (Transactionality) and the store paragraph. If the register should carry this as its own invariant, `invariants.md` needs splitting first.
- Tripwire `NOTE:` at the `orderBackingConnectionsForCommit` call in `commitOrder` (catalog-wide MV order recomputed per commit with ≥2 open backings).

## Release

A published `@quereus/quereus` release carrying this change is a human step after it lands (not done here). SiteCAD/lamina then adds its own acceptance case (`lamina-quereus-test/src/backing-commits-with-its-source.test.ts`) after bumping.
