---
description: When an application replaces a storage module by registering a new one under the same name, everything that already exists now moves to the new one. Before, writes could fail or report success without being saved, and materialized views could go wrong.
architecture: docs/schema.md, docs/mv-backing-host.md#cross-module-atomicity
files:
  - packages/quereus/src/core/database.ts  # registerModule, retireConnectionsOfModule, hookModuleEvents
  - packages/quereus/src/core/database-transaction.ts  # retireConnections, assertNoRetiredChanges, noteTableRename, changeLogKeysOf
  - packages/quereus/src/schema/manager.ts  # registerModule, reregisterTablesOfModule
  - packages/quereus/src/schema/schema.ts  # addTable, withRegisteredModule
  - packages/quereus/src/planner/analysis/plan-table-dependencies.ts  # recordTablesRead
  - packages/quereus/src/runtime/emit/alter-table.ts
  - packages/quereus/src/core/database-materialized-views.ts  # reregisterMaintainedViews
  - packages/quereus-isolation/src/isolated-table.ts  # buildConnection
  - packages/quereus-store/test/module-replacement.spec.ts
  - packages/quereus/test/core/module-replacement.spec.ts
  - docs/usage.md
---

`db.registerModule(name, module)` over a name in use replaces the module, and what already exists goes on with the new instance:

- **Table records** carry the instance registered under their module name (`Schema.addTable`, invariant SCH-008).
- **Compiled plans** are dropped or rebuilt on the `module_added` event: prepared statements, assertion plans, and the maintenance plans of materialized views.
- **Connections** of the old instance leave the registry. Those that are open are rolled back when the transaction ends.
- **An open transaction** that had changed a table of the module cannot commit. The error names the module, and everything rolls back.
- **Event emitters** follow the new instance; a shared emitter is heard once.

The behaviour for hosts is described in `docs/usage.md` § Replacing a registered module.

## Review findings

**Fixed in this pass**

- **A prepared statement could keep the old instance.** The optimizer can answer a query from a materialized view the SQL does not name. If that view was in the replaced module and the query's own tables were not, the plan had no dependency on the module, so it was not dropped and threw from the closed store. `recordTablesRead` now records the module of every table the optimized plan reads. New test, bare and isolated; the same scenario threw before the fix.
- **A transaction that wrote a table and then renamed it was not refused.** With the isolation wrapper, the connection keeps the old table name, so the replacement did not find it. If the old store was still open, both instances committed their halves separately, and the first half could not be read until then. The transaction manager now records renames, and connections and logged changes are also matched by a table's earlier names. New test for the isolated store; the same scenario committed before the fix.
- **Fewer needless refusals.** A renamed table of another module no longer blocks the commit. A dropped one still does.
- **Early commit.** `commitConnectionEarly` left a connection in the set of connections owed a rollback if its module was replaced during the early commit. It now removes it, as the ordinary commit loop does. By reading; no test.
- **Docs.** `docs/module-authoring-transactions.md` mentions the match by earlier name. The shortened SCH-004 text had made the `alterTags` duty unclear; it is stated again. The other three cuts in `docs/invariants.md` (RT-001, SCH-001, SCH-002) removed explanation only, no rule.

**Recorded in the code, no ticket**

- `packages/quereus/src/runtime/emit/scan.ts`: a foreign key or CHECK queued before the replacement still reads through the old instance. The implement ticket wanted transactions that wrote only other modules' tables to commit; with the old store closed, such a commit fails and rolls back if it has a queued check of this kind. Nothing is lost, and `docs/usage.md` tells hosts. Reading through the new instance instead would hand it an index choice the old one made.
- `packages/quereus-store/src/common/store-module.ts`: a replaced store leaves its cache-dropping connection registered, because that connection names no table. Harmless with the in-tree providers.

**Checked, nothing to change**

- Other caches that could hold the old instance: the materialized-view body cache, assertion facts, cardinality observations and internal foreign-key statements. Each is keyed by record identity, holds no module, or goes through `Statement`.
- Changes to materialized views reach the change log, so a transaction whose only change to the module is a view's upkeep is refused as well.
- Existing tests: each covers a behaviour described above; none cut.
- No major finding, so no new ticket.

**Remaining limits**

- A bare-named connection that could belong to another module's table stays registered (documented for module authors).
- A transaction is refused if it changed the table before the replacement, rolled that back to a savepoint, and changed it again afterwards. By reading.
- No permanent test covers a replacement during a running statement, inside a savepoint, the assertion re-plan, or a view marked stale because it could not be rebuilt.

**Validation** (all exit 0): engine 11,848 passing with 23 pending; engine in store mode 11,841 with 30 pending; store 2,226; isolation 512; sync 902; every other package's tests; engine lint; `yarn typecheck`; `node scripts/check-docs.mjs`.
