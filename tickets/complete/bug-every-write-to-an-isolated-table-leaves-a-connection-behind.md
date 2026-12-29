---
description: Writing to a table behind the isolation module no longer leaves an unused connection in the open database, and the engine no longer calls a connection that was removed while it was working through the list of connections.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus/src/core/database.ts                # `broadcastToConnections`, `isConnectionRegistered`
  - packages/quereus/src/core/database-transaction.ts    # `joinConnection`, `commitOpenConnections`, `rollbackOpenConnections`
  - packages/quereus/src/core/database-internal.ts       # comment on `removeConnectionsForTable`
  - packages/quereus-isolation/src/isolation-module.ts   # `releaseOverlayTable`
  - packages/quereus-isolation/test/isolation-layer.spec.ts
  - packages/quereus/test/core/connection-lifecycle-check.spec.ts
  - packages/quereus/test/core/savepoint-broadcast.spec.ts
  - docs/module-authoring-transactions.md
repro: verified
---

# Outcome

The isolation layer keeps a transaction's uncommitted rows in an internal staging table, called an overlay. Each overlay registered a connection with the open `Database`, and that connection stayed registered after the overlay was discarded.

- **The growing list of connections** was fixed by commit `4670917ce`, before this ticket ran: `IsolationModule.releaseOverlayTable` removes the connection when it destroys the overlay. This ticket widened the tests for it.
- **Calls to a removed connection** are fixed here. The engine calls its connections one after another from a list taken at the start, so a connection removed part way through was still called. That broke TXN-001 in `docs/invariants.md`. `Database.isConnectionRegistered(connection)` is now asked before every `begin`, `commit`, `rollback` and savepoint call the engine makes from such a list.

# Review findings

**Checked:** the implement diff read before the handoff text; every loop in the engine that calls registered connections; every caller of the functions that remove a connection; all five callers of `releaseOverlayTable`, including the three the handoff said had no test (a commit that fails while applying rows, `alter primary key` over an empty overlay, an overlay of another open `Database`); the changed tests; `docs/invariants.md` TXN-001, `docs/module-authoring-transactions.md`, `docs/design-isolation-layer.md` and the interface listing in `docs/plugins.md`.

**Found and fixed in this pass (minor):**

- The loop that begins a transaction still called `begin` on a connection that another connection's `begin` had just removed. With the commit loop now skipping it, nothing would have ended what that `begin` started. The handoff listed this as a known gap. The check is in `joinConnection`, so it also covers the second `begin` after an early commit.
- The rollback loop still called a connection that another connection's `rollback` removed synchronously. Its new comment said this could not happen. The check was added and the comment corrected.
- Both were reproduced first, by two new cases in `connection-lifecycle-check.spec.ts` that failed before the fix. The comments and the module-authoring document now state the rule for all of these calls.

**Major findings:** none. Both defects were one-line checks at sites this ticket already owned, and no module in the tree triggers either one. No new ticket was filed.

**Tests:** none removed. The engine tests each cover a different loop, and the extended isolation tests compare the whole list of registered connections. The three untested overlay cases stay untested: by reading, each reaches the same `releaseOverlayTable`, which has no branch that tells them apart.

**Tripwires:** none added. The one conditional concern nearby, that `alter primary key` replaces an overlay while a connection still points at the old one, already has a `NOTE:` at its site, and its condition has not been met.

**Left alone:** `installConnectionLifecycleCheck` still does not report a call to a removed connection. The implementer's reason holds: it wraps the connection object, so it would also report a module calling its own connection, which is legal. The direct engine tests cover the rule.

**Follow-up from the implement stage:** `bug-renaming-an-isolated-table-then-rolling-back-leaves-its-uncommitted-state` in `backlog/` was read and is a separate defect.

# Validation

Lint, build, typecheck, `docs:check` and the script tests are clean. Engine: 11,541 passing in memory mode and 11,534 in store mode. Isolation 491, store 2,181 and sync 879 passing, and every other package passes. The engine suites were run in parts, with the timing-sensitive specs on their own; together the parts cover all 471 spec files in both modes. The `bench-tempdir.spec.ts` failure reported by the implement stage was fixed by the triage commit and did not recur with both modes running at once.
