description: When one transaction writes a table and a materialized view computed from it, the engine now commits the view's storage after the table's (and, for the isolated store, in the same storage commit), so a crash can no longer leave the view ahead of its source on disk.
architecture: docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database-transaction.ts (`backingConnections`, `markBackingConnection`, `commitOrder`, `commitOpenConnections`, `resetToAutocommit`)
  - packages/quereus/src/core/database.ts (`orderBackingConnectionsForCommit`, `_markBackingConnection`)
  - packages/quereus/src/core/database-materialized-views.ts (`orderBackingConnectionsForCommit`)
  - packages/quereus/src/core/database-materialized-views-apply.ts (`getBackingConnection`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (attach reconcile and `rebuildBacking` use `getBackingConnection`)
  - packages/quereus-isolation/test/backing-commit-order.spec.ts
  - packages/quereus-store/test/backing-commits-with-its-source.spec.ts
  - docs/mv-backing-host.md, docs/design-isolation-layer.md, docs/module-authoring.md, docs/invariants.md (MV-002), packages/quereus-store/README.md
----

# Backing connections commit after their sources

## What landed

`TransactionManager.commitOpenConnections` commits open connections in three tiers (`commitOrder`), registration order within each: covering connections (`isCovering`, the isolation wrapper's flush) first, then ordinary connections, then maintained-table backing connections sorted by `materializedViewRefreshOrder()` (source-dependency order). The order is computed before the first `commit()`, so an ordering error leaves everything open for rollback. Backing connections are identified by a mark `getBackingConnection` sets on both the fresh-connect and reuse arms; the attach reconcile and refresh rebuild now call `getBackingConnection` instead of a private copy of the lookup.

Effect: a per-connection host (lamina) sees every source `commit()` before its backing `commit()`; the isolated store commits source rows and backing ops in one coordinator commit (`[['main.mt', 'main.src']]` instead of two commits, backing first).

Implementation commit: `ticket(implement): backing-connections-commit-after-their-sources`. A published `@quereus/quereus` release carrying this, and lamina's own acceptance test after the bump, are human steps not done here.

## Review findings

**Correctness — one defect found and fixed.** The backing mark was a `WeakSet` kept across transactions. Connections outlive their table's derivation, so after `alter table mt drop maintained` the now-plain `mt`'s connection stayed marked and kept committing in the backing tier; when a new maintained table `x` read `mt`, `mt` had no rank in the dependency order (not maintained) and sorted last — so `x`'s backing committed *before* its source `mt`, the exact tear this ticket closes. Reproduced (commit order `src, x, mt`). Fix: the mark set is a `Set` emptied in `resetToAutocommit`, as `openConnections` is, so a mark means "resolved as a backing in this transaction"; every maintenance write re-resolves through `getBackingConnection` (per-statement cache only), and external-change application runs inside a transaction, so no write path misses its mark. Regression test added: `backing-commit-order.spec.ts` — `a table whose derivation was dropped commits before a maintained table reading it`; verified it fails with the clear line removed and passes with it. `docs/mv-backing-host.md` § Transactionality now says the mark is per-transaction and why.

Residual, not fixed (contrived): within ONE transaction — write src (marks mt's backing), `drop maintained` on mt, create `x` over mt, write mt — `mt` still sorts after `x`. Needs DDL detaching and re-deriving mid-transaction plus a write to the detached table; left as is, no ticket.

**Correctness — checked, no change.**
- Ordering error path: `commitOrder` runs before `inCoordinatedCommit` and the loop; a cycle throw reaches `commitTransaction`'s catch with every connection still open. OK.
- Single backing with no covering connections moves to the end (implementer's flagged gap): that is the guarantee the contract states (`backing-host.ts` § Transactionality); the no-MV transaction keeps exact registration order. Accepted as intended.
- Covering-first for read-before-write transactions over memory: the flush now writes into the underlying memory connection before that connection commits, rather than after. I did not trace what the old order did with the flushed rows in that case; both full suites pass under the new order. No change.
- Rename: an old-named backing connection is no longer found by `getBackingConnection` under the new name, which registers a fresh correctly named one, so the name-based rank lookup is not misled. Unqualified table names from a third-party module would sort last among backings (implementer's note) — still after every source tier; no in-tree module registers unqualified names. No change.
- Rollback, savepoint broadcast and `commitConnectionEarly` are untouched.

**Tests.** Store spec (`writes the source rows and the derived rows in the same coordinator commit`) pins the reported tear at the storage level — kept. Isolation spec first case uses the internal `removeConnection` to make the dependency arm non-vacuous; it asserts its own preconditions, so it cannot pass by registration order — kept, contrivance documented in its comment. One test added (above). None cut.

**Docs.** Read every doc the implement commit touched (`mv-backing-host.md`, `design-isolation-layer.md` § Commit, `module-authoring.md` `connect()` bullet, `invariants.md` MV-002, store README § Atomic multi-store commit) and `backing-host.ts` / `connection.ts` doc comments; they match the code. Updated `mv-backing-host.md` for the per-transaction mark. `invariants.md` is near its 12000-word cap, which is why MV-002 carries only a `code:` pointer — no split needed for this change.

**Tripwires.** Implementer's `NOTE:` at the `orderBackingConnectionsForCommit` call in `commitOrder` (catalog-wide MV order recomputed per commit with ≥2 open backings) — kept as is.

**Hygiene / types / performance / resource cleanup.** No `any`; the mark set is now bounded by one transaction's connections and cleared on every end path (`resetToAutocommit` runs in a `finally`). Ordering cost is zero for transactions with ≤1 backing. Nothing further.

**Validation.** `yarn build` clean; `yarn lint` clean; `@quereus/isolation` typecheck clean; `node scripts/check-docs.mjs` OK; `yarn test` all workspaces green (quereus 11258 passing / 23 pending). `yarn test:store` not re-run in review — the review change only clears a set at transaction end and the store package's own suite (in `yarn test`) passes; implement ran it green.
