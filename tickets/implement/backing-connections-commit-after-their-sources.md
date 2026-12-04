description: When one transaction writes a table and a materialized view computed from it, the engine can save the view's rows in a separate, earlier commit than the table write, so a crash in between leaves the view ahead of its source on disk. Fix the order in which the engine commits a transaction's connections so the source write always reaches storage first, and in the same storage commit where the module allows it.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database-transaction.ts (`TransactionManagerContext` ~35, `openParticipants` ~318, `commitOpenConnections` ~328, the "committed in lockstep" comment in `commitTransaction` ~426)
  - packages/quereus/src/core/database.ts (`registerConnection` ~2827, `getAllConnections` ~2931; the `TransactionManagerContext` implementation)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`getBackingConnection` ~303)
  - packages/quereus/src/core/database-materialized-views-plans.ts (`MaterializedViewManagerContext` ~58)
  - packages/quereus/src/core/database-materialized-views.ts (`materializedViewRefreshOrder` ~542 — the existing source-dependency order)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`resolveAttachConnection` ~994 — a second copy of the backing-connection lookup)
  - packages/quereus/src/vtab/connection.ts (`isCovering` doc ~28)
  - packages/quereus/src/vtab/backing-host.ts (§ Transactionality in the header comment)
  - packages/quereus-isolation/src/isolated-connection.ts, packages/quereus-isolation/src/isolation-module.ts (`commitConnectionOverlays` ~588 — read only, for the reasoning)
  - packages/quereus-store/src/common/store-connection.ts, packages/quereus-store/src/common/backing-host.ts, packages/quereus-store/src/common/transaction.ts (read only — module-wide coordinator)
  - packages/quereus-store/src/testing/kv-counting-store.ts (`createCountingProvider`, for the store test)
  - docs/mv-backing-host.md, docs/design-isolation-layer.md (§ Commit), docs/module-authoring.md (`connect()` bullet ~667), docs/invariants.md (MV-002 ~678)
----

# Commit a materialized view's backing after the writes it derives from

Filed from SiteCAD, where lamina (a durable Quereus module) stores a maintained table's rows and relies on them being in the same storage commit as the source rows they were computed from. Measured against `@quereus/quereus` and `@quereus/isolation` 5.9.0.

## Terms

- **Backing connection** — the `VirtualTableConnection` the engine writes a maintained table's (materialized view's) derived rows through: obtained from `BackingHost.connect()`, or an already-registered connection the host's `ownsConnection` accepts.
- **Covering connection** — a connection with `isCovering === true`. Today only the isolation wrapper's `IsolatedConnection` sets it. Its `commit()` copies staged rows into *another* module's tables (the wrapped, "underlying" module) and commits them there.
- **Coordinated commit** — `TransactionManager.commitOpenConnections`: commits every connection open in the transaction, one at a time.

## What happens today

`commitOpenConnections` commits in registration order. All registered connections join every transaction, and a connection stays registered across transactions. Under `IsolationModule`, a read of a table with no staged writes goes straight to the underlying table (`IsolatedTable.query` fast path), which registers the *underlying* module's own connection; the wrapper's `IsolatedConnection` registers only at the first write (or first merged read). So declaring a maintained table `mt` over `src` before anything writes `src` gives this registration order:

1. the underlying module's connection to `src` — registered when the create-time fill read `src`;
2. the backing connection for `mt` — registered by the create-time fill;
3. the wrapper's `IsolatedConnection` for `src` — registered at the first `insert into src`.

Two different tears follow, depending on the module:

**Per-connection hosts (lamina).** (1) commits nothing (the rows are still in the wrapper's staging overlay); (2) commits the maintained rows; (3) copies the overlay into the underlying module and commits the source rows. Backing reaches storage first, in its own commit. Lamina can merge the backing's pending rows into the source's commit only when the source commit runs before the backing connection's commit.

**The store host (`@quereus/store`), verified by reading the code.** The ticket asked whether the store has the same tear; it does, and moving backings to the end alone would not fix it. The store's `TransactionCoordinator` is module-wide: every `StoreConnection` (`store-connection.ts`) commits the same coordinator, and the backing's maintenance ops (`StoreBackingHost.applyMaintenance`) queue into that coordinator. So the first store connection to commit — connection (1), an ordinary one — flushes the backing's ops in coordinator commit #1. Then the wrapper's flush (`commitConnectionOverlays`) begins the coordinator again, applies the overlay and commits the source rows in coordinator commit #2. With an atomic provider (`beginAtomicBatch`) that is two atomic batches, not one, so `docs/mv-backing-host.md`'s claim that source and same-module backing "commit in one all-or-nothing batch", and its statement that ordering between the two registered connections "is immaterial", are both wrong whenever an ordinary store connection was registered before the wrapper's covering connection. The fix for the store is that the covering connection commits before every ordinary connection: its flush then commits the coordinator once, carrying the overlay rows and the already-queued backing ops together, and the later store connections find no open coordinator transaction (`TransactionCoordinator.commit` returns early when not in a transaction).

The engine's comment in `commitTransaction` ("committed in lockstep with the source write") does not hold under the isolation wrapper today.

## Design

`commitOpenConnections` commits the open participants in three tiers, sequentially, keeping registration order within each tier unless stated:

1. **Covering connections** (`isCovering === true`) — their commit writes into other modules' tables, so those modules must still be open to receive it.
2. **Ordinary connections** — everything else that is not a backing connection.
3. **Backing connections** — ordered by source dependency: a maintained table that another maintained table reads (MV-over-MV) commits before the one reading it. Ties, and backings whose table can no longer be found (dropped inside the transaction), keep registration order, with unknown ones after known ones.

A connection that is both covering and a backing goes in tier 3 (no in-tree case; state the rule in a comment).

Rollback is unchanged: `rollbackOpenConnections` still reaches every connection still open, and a connection leaves the open set only when its own commit resolves, so a commit fault partway through still rolls back exactly the connections not yet committed. Savepoint broadcasts keep registration order (they do not touch storage durability).

### Why tier 1 is safe

Covering-first is already a common order today: any transaction whose first touch of a table is a write registers the `IsolatedConnection` before any underlying connection for that table. The first covering connection's commit runs `commitConnectionOverlays`, which flushes every overlay of the database and commits each underlying table; later covering connections find their overlays cleared and do nothing (documented in `design-isolation-layer.md` § Commit). Over the memory module, the underlying table's own registered connections then commit empty layers; `inCoordinatedCommit` already relaxes sibling-layer validation for exactly this loop.

### Marking backing connections

The transaction manager needs to know which connections are backings. Do not resolve `BackingHost`s at commit time. Instead the engine marks a connection when it resolves one for backing use:

- Add an `@internal` `Database` method (name suggestion `_markBackingConnection(conn)`), exposed on `MaterializedViewManagerContext`, that adds the connection to a `WeakSet<VirtualTableConnection>` owned by the `TransactionManager`. The set lives across transactions (connections persist across transactions); it is not cleared in `resetToAutocommit`. `WeakSet` drops entries with the connection.
- Mark in **both** paths of `getBackingConnection`: a freshly created `host.connect()` connection *and* an already-registered connection the host's `ownsConnection` accepts. The second matters for the memory host, whose backing connection can be the ordinary connection a `select` from the view registered first. Marking is idempotent; with the per-statement `BackingConnectionCache` it runs only on a cache miss.
- `resolveAttachConnection` in `materialized-view-helpers.ts` duplicates `getBackingConnection`'s lookup; replace its body with a call to `getBackingConnection(db, host, qualifiedName)` (the `Database` is the `MaterializedViewManagerContext`, as `backingHost` already assumes) so there is one marking site.

### Ordering backings by dependency

Add one method to `TransactionManagerContext` (implemented by `Database`, delegating to the materialized-view manager), e.g. `orderBackingConnectionsForCommit(conns: VirtualTableConnection[]): VirtualTableConnection[]`. It maps each connection's `tableName` (the qualified `schema.table` the connection was registered under — `getBackingConnection` matches on it via `getConnectionsForTable`) to its position in `materializedViewRefreshOrder()` (Kahn's algorithm over `sourceBasesFor`, already used by `refreshAllMaterializedViews`) and stable-sorts; names not found sort last in input order. Call it only when two or more backing connections are open — the common single-backing transaction pays nothing. Compute the full commit order **before** the first `commit()` call, so an error from the ordering (the `INTERNAL` cycle backstop in `materializedViewRefreshOrder`) propagates into `commitTransaction`'s catch and rolls back every connection with nothing committed.

Leave a tripwire at the call: `// NOTE: computes the catalog-wide MV dependency order on every commit with ≥2 open backings; if catalogs with many maintained tables show it in profiles, cache the order and invalidate on schema change.`

### Rejected alternatives

- **A module opt-in property on `VirtualTableConnection`** asking to commit last. Every backing module would have to opt in, the guarantee the docs state would hold only for modules that do, and it would not fix the store (whose tear comes from an ordinary connection committing first, not from the backing's position).
- **Backings last only, without tier 1.** Fixes lamina but leaves the store's two-batch tear, as shown above.
- **A new connection property for tier 1 instead of reusing `isCovering`.** `isCovering`'s existing meaning — "coordinates all transaction semantics, including over underlying sub-connections" — is the property tier 1 needs; a second flag would have to be set on exactly the same connections. Widen its doc comment instead.
- Module-side workarounds (re-registering the backing connection each transaction, a second "tail" connection, writing from a post-commit watcher, deferring to the module's next commit) were ruled out by the filer; see the original ticket text in git history (`tickets/plan/backing-connections-commit-after-their-sources.md`).

## Edge cases & interactions

- **Zero covering and zero or one backing connections** (the common case): commit order is exactly registration order. Verify by inspection; keep the partition a single pass with no sort.
- **Memory host reusing a `select`-registered connection as its backing connection**: marked on reuse. Covered by the isolation test below (memory is the default underlying module there) — confirm in that test that the backing connection it identifies via `ownsConnection` is the one that commits last.
- **Backing connection that is also covering**: tier 3. By inspection (comment at the partition).
- **MV dropped inside the transaction** while its backing connection is still open: name not found in the order → last among backings. By inspection.
- **Commit fault partway** (a connection's `commit()` rejects): open-set bookkeeping unchanged; the already-committed connections stay committed, the rest roll back. Existing tests cover the bookkeeping; no new test.
- **Ordering throws** before any commit: rolls back cleanly. By inspection (order computed before the loop).
- **`commitConnectionEarly`** (the reshape refresh's early commit of one connection): untouched; it re-begins the connection, which stays in its tier for the final commit. By inspection.
- **Isolation over memory, covering-first**: already exercised by write-before-read transactions; the full `yarn test` run (quereus-isolation suite) is the check.
- **Store data-change events**: buffered on the coordinator and fired at its commit in queue order; one coordinator commit now carries both tables' events. `yarn test:store` and the quereus-store suite are the check.
- **Two separate isolation-wrapped modules, or a backing in a different durable module from its source**: still two storage commits — coordinated commit is not two-phase commit, as `docs/mv-backing-host.md` § Cross-module atomicity already documents. The order still puts every source commit before the backing commit. No change.
- **A memory-hosted backing in a store database**: commits last; not durable, so no crash window. No change.

## Tests

Two tests, each pinning one arm. Run each against the unchanged code first and confirm it fails; that is the reproduction.

- **Store: source and backing land in one coordinator commit** (`packages/quereus-store/test/`, new spec, e.g. `backing-commits-with-its-source.spec.ts`). Module: `createIsolatedStoreModule` over a counting provider (`createCountingProvider`) or any provider whose per-store batch writes can be observed. Schema: `create table src (id integer primary key, v text) using store`, then `create table mt (id integer primary key, v text) using store maintained as select id, v from src` (match the exact maintained-table syntax used in `mv-store-backing.spec.ts`), then `insert into src values (1, 'a')` in its own statement/commit. Wrap the module coordinator's `commit` (`StoreModule.getCoordinator()`) to record, per call, which data stores received batch writes during that call. Expected: exactly one coordinator commit wrote anything, and it wrote both `src`'s and `mt`'s data stores. Today: two commits, `mt` first.
- **Engine: commit tiers and backing dependency order** (`packages/quereus-isolation/test/`, new spec, e.g. `backing-commit-order.spec.ts`). `IsolationModule` over the memory module. Schema: `src`; maintained table `u` over `src`; maintained table `d` over `u`, declared before any write to `src`. Then `begin; insert into src …`, wrap `commit` on every connection in `(db as DatabaseInternal).getAllConnections()` to record order, `commit`. Expected: the `src` `IsolatedConnection` commits before every non-covering connection; every backing connection (identified by the backing host's `ownsConnection`) commits after every non-backing connection; `u`'s backing commits before `d`'s. Try to arrange `d`'s backing connection to register before `u`'s (for example create `u` as `create materialized view` sugar, whose create fill uses `replaceContents` and may register no connection, and `d` as a maintained table whose fill registers one); if the scenario cannot produce that order, say so in the handoff and keep the dependency assertion anyway. Assert the precondition (registration order) in the test so it cannot pass vacuously.

No other new tests.

## Docs

- `docs/mv-backing-host.md`: the `connect()` table row and the Transactionality bullet state the guarantee backing hosts may rely on — *at commit, every covering connection and every ordinary connection commits before any backing connection, and backings commit in source-dependency order; so every source write a backing derives from has reached its module's `commit()` before the backing connection's `commit()` is called.* Correct the store paragraph: the coordinator is module-wide, so the backing's ops ride whichever store commit runs first; tier 1 makes that the wrapper's flush, which is what puts source and backing in one batch. Adjust § Cross-module atomicity's same-module sentence to rest on that ordering.
- `docs/design-isolation-layer.md` § Commit: the database commits covering connections first, so the first connection in the loop is the flush.
- `docs/module-authoring.md` `connect()` bullet: same guarantee in one sentence.
- `docs/invariants.md` MV-002: add the commit-order sentence and the two new tests as guards.
- Code comments: `isCovering` in `vtab/connection.ts` (tier 1 meaning), § Transactionality in `vtab/backing-host.ts`, and the "committed in lockstep" comment in `commitTransaction`.

## Release

The acceptance item "a published `@quereus/quereus` release carrying the change" is a human release step after this lands; note it in the review handoff, do not publish from this ticket. SiteCAD/lamina adds its own acceptance case (`lamina-quereus-test/src/backing-commits-with-its-source.test.ts`) after bumping.

## TODO

- Add the backing-connection `WeakSet` and mark method on `TransactionManager`; expose `_markBackingConnection` on `Database` and `MaterializedViewManagerContext`.
- Mark in both arms of `getBackingConnection`; route `resolveAttachConnection` through `getBackingConnection`.
- Add `orderBackingConnectionsForCommit` to `TransactionManagerContext`, implemented via `materializedViewRefreshOrder`.
- Rewrite `commitOpenConnections` to compute the three-tier order up front, then commit sequentially with unchanged open-set bookkeeping; tripwire `NOTE:` at the ordering call.
- Write the store test and the isolation test; confirm both fail before the change and pass after.
- Update the docs and code comments listed above.
- Run `yarn build`, `yarn test`, `yarn lint` (quereus), and `yarn test:store` (the change alters commit order on the store path).
