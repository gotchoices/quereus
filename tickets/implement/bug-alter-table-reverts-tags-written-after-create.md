description: On the in-memory backend, metadata tags added to a table after it was created are silently thrown away by the next structural change to that table, so labels a user attached to a table, its columns, constraints or indexes disappear the moment a column is added, dropped or renamed. The same defect also breaks foreign keys: after the referenced table or column is renamed, the next structural change to the referring table makes every insert into it fail.
architecture: docs/module-authoring-schema-changes.md
files:
  - packages/quereus/src/vtab/memory/layer/manager.ts                  # new `adoptRegisteredSchema(record): boolean`; the renameTable tail (l.1579-1612) is the closest existing sequence; reword the sibling-commit NOTE at l.660-667
  - packages/quereus/src/vtab/memory/layer/transaction.ts              # new `adoptCatalogState(newSchema)`: replaces `tableSchemaAtCreation` and nothing else; `adoptSchema` (l.263-297) and its doc comment unchanged
  - packages/quereus/src/vtab/memory/layer/schema-congruence.ts        # new: `firstLayerVisibleDifference(mine, record): string | undefined`, the congruence check (manager.ts is 3,987 lines, `wc -l`)
  - packages/quereus/src/vtab/memory/module.ts                         # subscribe once per Database from `create` (l.559) and `connect` (l.606); delete the statistics NOTE at l.1443-1452
  - packages/quereus/src/schema/constraint-verification.ts             # reword the declined-alternative NOTE at l.138-141
  - packages/quereus/src/vtab/module.ts                                # `alterTable` doc comment, l.584-586
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts     # one `NOTE:` at the temporary-swap site, l.1274; no behaviour change
  - packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic  # new: tests 1-8
  - packages/quereus/test/optimizer/statistics.spec.ts                 # test 9
  - packages/quereus-isolation/test/alter-table-conformance.spec.ts    # test 10
  - packages/quereus/test/optimizer/cardinality-feedback.spec.ts       # comment at l.338-339 only
  - docs/module-authoring-schema-changes.md                            # new section stating the rule; l.78 and l.149
  - docs/sql-alter.md                                                  # l.210 parenthetical
  - docs/memory-table.md                                               # new paragraph after the `RENAME TO` adopt paragraphs (l.607-625)
  - docs/optimizer-costing.md                                          # l.188, "the memory backend (which returns a schema carrying none)"
  - tickets/blocked/invariant-register-outgrows-word-cap.md            # append the held-back invariant entry
  - tickets/backlog/debt-catalog-aliases-caller-ast.md                 # one sentence in its section on what fixed looks like
difficulty: hard
repro: verified
----

# The memory module's copy of a table falls behind the catalog, and every ALTER writes the stale copy back

## Terms

- **Registered record**: the `TableSchema` object the engine's catalog holds for a table (`Schema.addTable`, `packages/quereus/src/schema/schema.ts` l.50-92).
- **Catalog-only write**: a change the engine makes to the registered record without calling the table's module: `alter table … set / add / drop tags` on the table, a column or a constraint; `alter index … set tags`; rewriting a foreign key's target when the table or column it references is renamed; `analyze`; and the derivation that `alter table … set maintained` / `drop maintained` attaches or removes.
- **The manager's copy**: `MemoryTableManager.tableSchema`, the memory module's own `TableSchema` for a table. Every `alterTable` arm builds its answer by spreading it (for example `manager.ts` l.2144-2268), and `MemoryTableModule.alterTable` returns `manager.tableSchema` (`vtab/memory/module.ts` l.1453).
- **Layer**: the memory table's storage is a base layer (`BaseLayer`) plus a chain of transaction layers (`TransactionLayer`). Each layer holds a pointer to the `TableSchema` it was built under (`BaseLayer.tableSchema`, `TransactionLayer.tableSchemaAtCreation`).
- **Published committed head**: a committed transaction layer that has not yet been merged into the base layer. Its parent is the base "in name only" (`TransactionLayer.publishAsHead`; NOTE at `manager.ts` l.1602-1606): its inherited rows come from structures copied at fork time, not from the base layer's current trees.

## Approach

Between structural changes the registered TableSchema is the authority. A module that keeps its own copy refreshes it from `table_modified`; its next `alterTable` answer is then built from current state.

The memory module adopts the registered record when the catalog announces a change, the way the store module already does (`packages/quereus-store/src/common/store-module-schema-sync.ts` l.473-484).

**Declined: carrying state at the engine's registration seam beside `carryConstraintVerification`.** The set of catalog-only state is open-ended. Today it includes:
- tags on five holders (table, column, constraint, index, exposed implicit index);
- rewritten foreign-key targets;
- `analyze` statistics;
- the derivation;
- CHECK and DEFAULT expressions rewritten by rename propagation, which survive today only because the module's copy and the registered record share the same expression objects.

Each new kind would need its own carry and its own logic to follow renames. Adoption covers all of them by construction, and matches the store.

`carryConstraintVerification` stays: a module is not required to adopt, and some registrations announce nothing (see Edge cases).

## What is wrong

Only the memory backend and isolation over memory are affected. The store, and isolation over the store, keep everything below: the store refreshes its copy from `table_modified`. Observed with scratch specs against current source and built `dist`.

**Tags.** A table is created with an inline table tag `gone = 'inline-table'` and an inline tag `k = 'UQH-inline'` on `constraint uqh unique (h)`. Then:
- `alter table t set tags (tt = 'T')` replaces the table tags;
- tags are set on three columns, on a named CHECK, UNIQUE and FOREIGN KEY, on the auto-named CHECK `_check_0`, on index `ix`, and on the exposed implicit index `uqh`;
- `alter table t alter constraint uqh drop tags (k)` removes the inline constraint tag.

After any one of 20 ALTER arms, the result is the same: add column, drop column, rename column, add / drop / rename constraint, alter primary key, and every `alter column` form. In each case:
- every one of those tags is null;
- the table's tags are back to `{"gone":"inline-table"}`;
- `uqh` is back to `{"quereus.expose_implicit_index":true,"k":"UQH-inline"}`.

So a removed tag comes back. Stale state wins in both directions.

The only tags that survive are a renamed column's own tags and a renamed constraint's own tags: the engine hands the module a definition built from the live column. `rename table`, `create index` and `drop index` keep everything, because the engine builds those records from the registered record.

**Foreign keys.** Each case is run with `pragma foreign_keys = true`:

```sql
create table p (pid integer primary key);
create table a (id integer primary key, c integer null, constraint fka foreign key (c) references p(pid));
insert into p values (1);
alter table p rename to p2;                 -- the engine rewrites fka's target to p2
alter table a add column z integer null;    -- the module's stale copy reverts it to p
insert into a (id, c) values (10, 1);
```

| case (second statement differs) | FK target after `add column` | `insert into a (id, c) values (10, 1)` (valid) |
| --- | --- | --- |
| `alter table p rename to p2` | `p(pid)` | `CHECK constraint failed: fka — referenced table 'main.p' does not exist` |
| `alter table p rename column pid to pid2` | `p(pid)` | `Referenced column 'pid' not found in table 'p'` |
| self FK: `create table a (id integer primary key, c integer null, constraint sfk foreign key (c) references a(id))`, then `alter table a rename to a2`, then `alter table a2 add column z integer null` | `a(id)` | `CHECK constraint failed: sfk — referenced table 'main.a' does not exist` |

Every insert into the child fails, valid or not. A violating insert fails with the same message.

The same happens on isolation over memory. Observed from `dist`:
- after `alter table p rename column pid to pid2` and a later `alter column … set default` on the child, even a duplicate-UNIQUE insert fails with `Referenced column 'pid' not found in table 'p'`;
- the duplicate-UNIQUE insert is planned after the FK check, so the FK error comes first.

**`apply schema` rename by id:**

```sql
create table t (id integer primary key, v integer null);
declare schema main { table t (id integer primary key, v integer null with tags ("quereus.id" = 'V')) with tags ("quereus.id" = 'T') }
apply schema main;
declare schema main { table t2 (id integer primary key, w integer null with tags ("quereus.id" = 'V')) with tags ("quereus.id" = 'T') }
apply schema main;
diff schema main;
```

After the second apply, `t2` has tags null. `diff schema main` returns `ALTER TABLE t2 SET TAGS ("quereus.id" = 'T')` where it should return nothing. The apply ran `RENAME TO` and then `RENAME COLUMN`, and the second statement reverted the table's stored id. A rename declared by that id before the next apply pairs nothing and plans a drop and a create.

**Statistics.** After `analyze t` and then `alter table t add column z integer null`, the registered record has no `statistics`. The planner falls back to default estimates until the next `analyze`. This is the loss the NOTE at `vtab/memory/module.ts` l.1443-1452 accepts.

## Root cause

`MemoryTableModule.alterTable` returns `manager.tableSchema`, the manager's own copy. Catalog-only writes never reach that copy, by design: `docs/sql-alter.md` l.210 says tag verbs never round-trip through `alterTable`. Every `alterTable` arm builds its answer by spreading the copy, and the engine registers the answer (`vtab/module.ts` l.584-586: "The engine registers this in the schema catalog"). The registration carries over only constraint-verification state (`carryOntoAlterResult` → `carryConstraintVerification`). Everything else the catalog-only writes changed is overwritten by the stale copy.

## The fix

### 1. `MemoryTableManager.adoptRegisteredSchema(record: TableSchema): boolean`

The method is synchronous. In order, it:
1. Returns `true` at once when `record === this.tableSchema`.
2. Runs `firstLayerVisibleDifference(this.tableSchema, record)` (section 3). On a difference, it calls `logger.warn` naming the table and the difference, and returns `false`.
3. Sets `const previous = this.tableSchema; this.baseLayer.tableSchema = record; this.tableSchema = record;`.
4. Hands the record to the open layers (section 2), and returns `true`.

It does not call `initializePrimaryKeyFunctions` or `BaseLayer.updateSchema`: congruence guarantees the primary-key functions are unchanged. It never throws for a congruent record. The listener that calls it must not throw either, because `SchemaChangeNotifier.notifyChange` catches a listener's throw and only logs it (`schema/change-events.ts` l.225-281).

### 2. Adoption is a pure pointer swap

Adoption never constructs a `MemoryIndex` or a BTree and never moves a row. It must not call `adoptSchemaOnOpenLayers` or `TransactionLayer.adoptSchema`.

**Why (observed).** The prototype first adopted with `baseLayer.tableSchema = record; tableSchema = record; adoptSchemaOnOpenLayers(record)`, the `renameTable` tail. Starting from the base table `t` (rows `(1,'m',…)`, `(2,'b',…)`, index `ix on t(d)`):

```sql
begin; insert into t values (80, 'h', 800, 1); commit;
begin;
insert into t values (81, 'g', 810, 1);
alter index ix set tags (k = 'IX');
insert into t values (82, 'f', 820, 1);
commit;
select id from t order by d;     -- returned 82,81,80; expected 2,82,81,80,1
select id from t where d = 'b';  -- returned nothing; expected 2
```

The autocommit form fails the same way. It commits a transaction, then runs `alter index ix set tags (k = 'IX2')` outside a transaction:
- `select count(*) from t` returns all 6 rows;
- the index lookups `d = 'h'` and `d = 'f'` return nothing.

Without adoption both forms are correct.

**Cause (by reading).** The record carries new `IndexSchema` objects with the same content. `TransactionLayer.adoptSchema` (`transaction.ts` l.263-297) treats any `IndexSchema` that is not the very object it holds as re-keyed. It then rebuilds the layer's `MemoryIndex` over its parent's tree. Over a published committed head, that rebuild drops the head's inherited rows from the index (NOTE at `manager.ts` l.1602-1606). Primary-key scans still see the rows, so the row count is right while index scans and lookups lose them.

**The fix that worked in the prototype was rejected.** Before calling `adoptSchema`, the prototype re-pointed each layer's remembered `indexes` at the record's objects wherever they matched apart from tags. It is not the shape to ship: it works around `adoptSchema`'s identity test instead of stating what adoption is.

**What to add.** Add `TransactionLayer.adoptCatalogState(newSchema: TableSchema): void`, which sets `tableSchemaAtCreation = newSchema` and nothing else. Only `adoptRegisteredSchema` uses it. `adoptSchema`'s identity test and its doc comment stay as they are for the DDL arms.

**Which layers (by reading).** A new `TransactionLayer` copies `parent.getSchema()` at construction (`transaction.ts` l.157-166). Commit compares schema objects by identity in two places:
- the snapshot-wrap check (`manager.ts` l.596);
- the sibling-rebase check (`manager.ts` l.668).

So swap the pointer on:
- every `TransactionLayer` in the committed chain from `_currentCommittedLayer` down to the base;
- every layer in each registered connection's `pendingTransactionLayer ?? readLayer` chain;
- every layer in each connection's savepoint stack (`MemoryTableConnection.savepointStack`: `snapshot` and `readLayer`).

Swap a layer **only when its `getSchema()` is `previous`**. The commit path relies on a stale ancestor that "carries an out-of-date schema" being refused (`manager.ts` l.580-590 comment). Re-pointing such a layer would let a stale snapshot be wrapped into the committed chain.

The prototype walked only `openTransactionLayersOldestFirst()` (the DDL connection's chain) and swapped without the identity guard. That passed every observed case. The wider walk and the guard are by reading.

**What layers hold from the schema (by reading).**
- `MemoryIndex` copies the index's column specs and compiles its predicate at construction (`index.ts` l.79-101). It keeps a reference to the columns array, and reads it only during construction. It holds no `IndexSchema` reference, so nothing inside an index needs re-pointing.
- `TransactionLayer` keeps `pkFunctions` and a `secondaryIndexes` map keyed by index name. Its insert and delete paths iterate `getSchema().indexes` and look each index up by name (`transaction.ts` l.970-973, l.1046-1049).
- `BaseLayer` keeps its primary-key functions and a name-keyed map.

**Identity for a later DDL arm (by reading).** After adoption, the layers' schema and `manager.tableSchema` are both the record. A later additive arm (for example `createIndex`, `manager.ts` l.2752-2800) builds `{ ...this.tableSchema, indexes: [...this.tableSchema.indexes, new] }`. That reuses the record's `IndexSchema` objects, so `adoptSchema`'s `previous === indexSchema` holds for every existing index and only the new one is built.

Observed: in the scratch matrix, `create index ix2` after tag writes and adoption kept every tag, and table DML stayed correct.

### 3. Congruence check: exactly what the layers read

`firstLayerVisibleDifference(mine, record)` returns a short description of the first difference, or `undefined`. The list below is derived by reading `BaseLayer`, `TransactionLayer`, `MemoryIndex`, `utils/primary-key.ts`, `layer/plan-filter.ts`, `layer/scan-plan.ts` and the unique-constraint paths in `manager.ts` (l.1155-1300).

The check compares:
- **Table identity:** `schemaName` and `name`, case-insensitively.
- **Columns:** the same count. At each position: `name`, `logicalType` (by object identity; the type registry's design) and `collation`, normalised.
  - `logicalType` and collation feed every comparator (`primary-key.ts` l.96-101 and l.136-138; `index.ts` l.130-135 and l.154-156).
  - Collation is also read directly by `scan-plan.ts` l.135 and `vtab/memory/module.ts` l.297.
  - The synthesized all-columns key reads column collations when `primaryKeyDefinition` is absent (`primary-key.ts` l.51-54).
  - Names are read when a partial-unique predicate is compiled ad hoc (`manager.ts` l.1160).
- **`primaryKeyDefinition`:** present or absent the same way. The same length, and per entry `index`, `desc` and `collation`, normalised.
- **`indexes`:** the same set of names, compared case-insensitively. Per name:
  - `columns`: `index`, `desc` and normalised `collation` per entry;
  - `unique`;
  - `predicate`: compared as `expressionToString(predicate)` from `emit/ast-stringify.ts`, or both absent.
- **`uniqueConstraints`:** the same count in the same order. Per entry: `name`, `columns`, `derivedFromIndex`, and `predicate` compared as text. Enforcement iterates these and resolves each covering index by `derivedFromIndex` or name (`manager.ts` l.1181-1300).

Not in the check: `tags` anywhere, `foreignKeys`, `checkConstraints`, defaults, `generated` and the generated-column graph, `notNull` and its verification flag, `unverified`, `statistics`, `derivation`, `coveringStructureName` (set in place by `linkCoveredUniqueConstraints`, `materialized-view-helpers.ts` l.3280-3303), `vtabModule` / `vtabArgs` / `vtabAuxData`, `isReadOnly`, `isLogical`.

A field the layers do not read must stay out of the check. Including one would make adoption skip silently and bring back the bug for that table. The scratch prototype used a weaker check (column names, PK definition, index names, table name). Across every scenario below it never rejected a record. So a warning from this check is a defect signal, not a normal path.

### 4. Subscription

**How to subscribe.**
- Add `MemoryTableModule.ensureCatalogSubscription(db)`, called at the top of `create` (l.559) and `connect` (l.606).
- Store the unsubscribe function in a `WeakMap<Database, () => void>`, so each module instance subscribes once per Database.
- The Database-constructed instance is registered through `schemaManager.registerModule('memory', new MemoryTableModule())` (`core/database.ts` l.280). That path never calls `onRegister`, so `create` / `connect` is the only hook every instance gets. This is the store's `ensureSchemaSubscription` pattern.

**On each event**, the listener:
1. Checks that the type is `table_modified`, `materialized_view_added`, `materialized_view_modified` or `materialized_view_removed`.
2. Looks the manager up in its **own** `tables` map, by the key `${event.schemaName}.${event.objectName}` lowercased. It does not go through `record.vtabModule`. That is how the isolation wrapper's underlying memory instance is covered without the wrapper forwarding anything: that instance has its own `create` call and its own `tables` map.
3. Skips the event unless `manager.db === db` for the Database whose notifier delivered it.
4. Calls `manager.adoptRegisteredSchema(db.schemaManager.getTable(event.schemaName, event.objectName))` when that lookup returns a table.

**(a) Which record to adopt.** The record to adopt is what the catalog holds now, read by name, not the event payload.

`table_modified`, `materialized_view_added` and `materialized_view_modified` carry the registered object in `newObject`. `SchemaChangeNotifier.notifyChange` asserts this before dispatch (`assertAnnouncedTableIsRegistered`). For those three events, reading the catalog by name gives the same object.

`materialized_view_removed` carries only `oldObject`, the table still holding its derivation (`materialized-view-helpers.ts` l.1798-1816). Observed with the prototype adopting payloads only:

```sql
create table src (id integer primary key, x integer null);
insert into src values (1, 10), (2, 20);
create table m (id integer primary key, x integer null);
alter table m set maintained as select id, x from src;
alter table m drop maintained;
alter table m add column z integer null;   -- registered record regains the derivation
insert into m (id, x) values (9, 90);      -- reports success
select id from m order by id;              -- returned 1,2; expected 1,2,9
```

The `create materialized view m as select id, x from src` form behaves the same way. Without adoption, and with adoption of the record read by name on all four events, both return `1,2,9` (observed).

The `table_modified` fired by `database-materialized-views.ts` l.347 carries the same object as old and new, to signal that a backing table is invalidated. Adopting on it is harmless.

**(b) Isolation overlays (by reading).** The isolation wrapper stages each connection's writes in an overlay table. That table is created through the wrapper's `overlayModule`, a separate `MemoryTableModule` instance unless configured otherwise (`quereus-isolation/src/isolation-module.ts` l.228), with `create` (`isolated-table.ts` l.301, `isolation-module.ts` l.2199).

The overlay is named `_overlay_<table>_<id>` (`isolation-module.ts` l.2258), carries an extra deletion-marker column, and is never registered in the catalog. An event for `main.t` therefore looks up `main.t` in the overlay instance's map and finds nothing. Even a lookup by the overlay's own name would find no registered record.

**(c) Teardown (by reading).** The store unsubscribes in `StoreModule.closeAll` (`store-module.ts` l.765-770), so it can drain queued catalog writes before its provider closes. The memory module needs no teardown:
- The notifier belongs to the Database. `Database.close` clears the catalog through `schemaManager.clearAll`, which destroys every table, so the module's `tables` map loses its managers.
- A later event finds no manager and does nothing.
- The listener and the module live as long as the Database.

**(d) One instance seen by two Databases.** The module's `tables` map is keyed by `schema.table` only, so two Databases using one instance share managers. Each Database's notifier gets its own subscription (the `WeakMap`). A manager adopts only from the Database that created it (`MemoryTableManager.db`, `manager.ts` l.179). The other Database gets today's behaviour for that table. Whose catalog a shared manager should follow is out of scope.

### 5. Registrations that announce nothing (by reading)

Adoption only sees announced registrations. Each silent `Schema.addTable` site is listed below with why the manager's copy is not behind afterwards, or as a gap.

**Inside a statement (`runtime/emit/alter-table.ts`).**
- **l.1010, the ADD COLUMN column-only registration.** It runs mid-statement. The engine deliberately keeps each inline constraint out of the catalog until that constraint is validated (comment at l.991-1007). The statement ends with an announced registration (l.1087-1095), which is adopted. Nothing catalog-only can run in between.
- **l.1170, `revertAddColumn` restoring the pre-statement record.** Before the statement the manager had adopted that record. The revert's `dropConstraint` / `dropColumn` answers are built from it, so they hold the same catalog-only state in new objects. No gap. Observed:
  - the failing `alter table t add column z integer null default -1 check (z > 0)` was refused with `CHECK constraint '_check_z' violated by backfi…`;
  - the catalog columns went back to `id,d,u,c`;
  - the tags were intact;
  - the manager's copy was a different object with the same content;
  - the next `add column` kept every tag.

**`runtime/emit/materialized-view-helpers.ts`.** Several of these sites only re-register a record the engine built for its own work and change no catalog-only state.
- **l.1274 / l.1291 and l.1854 / l.1858: temporary swaps.**
  - l.1274 / l.1291 registers a copy with its constraints stripped while declared constraints are scanned, then restores `mt` in a `finally`.
  - l.1854 / l.1858 registers a copy with `stale: false` while `drop maintained` scans, then restores the original.
  - The manager never sees the swap. No event fires during the scans, so the manager cannot adopt the temporary record.
  - **Requirement:** keep it that way. A `table_modified` fired between such a pair would leave the manager on the stripped record. Add a `NOTE:` at l.1274 saying so.
- **l.1493 (`restorePrior`), l.1546 / l.1550 (restore after a partial reshape), l.1578 and l.1667 (the attach flow).** The attach ends with an announced `materialized_view_added` / `_modified` (l.1713-1724). On the failure paths, the catalog is restored to a record grafted from the module's own copy (`graftReshapedRecord`, l.2954-2956, carries the derivation and table tags) or to the prior record. The manager's copy then lacks at most the derivation, which a plain or re-attached table never reads from the module's answer: structural ALTERs are refused on a maintained table (`alter-table.ts` l.163-165), and the reshape paths graft it back. No gap.
- **l.830, `revertAdoptedDerivation`.** It follows a silent `attachDerivation` (`schema/manager.ts` l.953) whose row-time registration failed. The catalog ends at the plain table the manager already matched. No gap.
- **l.798, `adoptMaterializedView`.** This is catalog import. See the import entry below.
- **l.2640, `reregisterMaintainedRecord`.** It is followed by `announceVerificationChange` (`table_modified`, l.2622). Covered.
- **l.3147 / l.3185 and l.3787.** These are followed by `table_modified` (l.3191, l.3789). Covered.

**Other files.**
- **`schema/manager.ts` l.3335 / l.3407: `create table`.** These fire `table_added`, which adoption ignores. The registered record is the module's own `tableSchema`, plus the `vtab*` fields and the statistics prune (`finalizeCreatedTableSchema`, l.2774-2805). Nothing catalog-only differs. No gap.
- **`schema/manager.ts` l.3560, l.3830 and l.3953: catalog import** (`applyImportedIndexTags`, `importTable`, `importIndex`).
  - The memory module's `connect` throws when no manager exists (`vtab/memory/module.ts` l.607-612), so import reaches memory only over a table already created in the same Database. That is what `test/index-ddl-roundtrip.spec.ts` l.210-240 does.
  - Of these, `importIndex` registers an index the manager does not have (no `createIndex` call), so the catalog and the module disagree structurally. Adoption refuses the next record for that table with the warning. Today's behaviour continues: the next `alterTable` answer drops the imported index from the catalog.
  - **Gap, not closed here:** importing onto an existing memory table is a structural divergence that predates this ticket. It is by reading only. Check it by running (import an index onto an existing memory table, run any `alter table`, read `index_info`). If the imported index leaves the catalog, file it in `tickets/backlog/` as a `bug-` ticket. Name it in the review handoff either way.
- **`core/database.ts` l.1790: programmatic table definition.** It registers a definition the module never created. Memory has no manager for it, so there is nothing to adopt. No gap.

Two more sources of catalog-only change are not registrations at all:
- `linkCoveredUniqueConstraints` sets `uc.coveringStructureName` in place (`materialized-view-helpers.ts` l.3297), and `unlinkCoveredUniqueConstraints` clears it.
- `adoptShapeFacts` mutates a derivation in place.

Both reach the manager's copy through the shared objects, and both are excluded from congruence.

### 6. Statistics

Delete the NOTE at `vtab/memory/module.ts` l.1443-1452; adoption makes it false. Observed after the fix:
- `analyze t` then `alter table t add column z integer null` keeps `rowCount = 2` and the column entries for `id,d,u,c`;
- a later `alter table t rename column d to d2` re-keys the entry to `d2`.

Text that states the loss (grep of `docs/` and `packages/quereus/test` for statistics and ALTER):
- `docs/optimizer-costing.md` l.188: "…and the memory backend (which returns a schema carrying none)". Change it to say that the memory backend returns the registered statistics under the old column name, so the re-key repairs both backends the same way.
- `packages/quereus/test/optimizer/cardinality-feedback.spec.ts` l.338-339, the comment "The memory backend drops statistics on ALTER, so the partly-covered schema is a by-value copy with one column's entry removed". The test does not depend on the loss. Reword the comment to "a hand-built partly-covered schema stands in for a column added since the last ANALYZE".

No test asserts the loss.

### 7. NOTEs to reword

- **`schema/constraint-verification.ts` l.138-141.** It reads: "NOTE: declined alternative — each module adopting the registered record into its own copy (the store already refreshes its copy on `table_modified`). That needs the same code in every module, third-party ones included, and one that forgets it fails toward a wrong result; one carry at the registration seam covers them all." Replace with: "NOTE: the bundled modules adopt the registered record into their own copy on `table_modified` (store and memory), but this carry stays: adoption is not required of a module, and some registrations announce nothing, so the seam still carries verification state onto an answer built from a copy that is behind."
- **`vtab/memory/layer/manager.ts` l.660-667.** The sibling-commit NOTE names "a metadata-only change like `RENAME TO`" as the only change that moves `tableSchema` under a sibling's pending layer. Adoption makes every catalog-only write such a change. Sibling layers that held `previous` are now re-pointed (section 2), so the spurious BUSY described there no longer follows from a catalog-only write. Reword the NOTE to say so, and keep its point about `RENAME TO`.

## Edge cases & interactions

- **Rollback (existing behaviour, not changed).** A tag edit inside a transaction that is then rolled back stays in the catalog. This happens on memory and on the store alike, and no event fires on rollback. Observed: after the rollback, the memory manager's copy is the same object as the catalog record, and the store's cached copy is the same object as the catalog record. The memory module declares `ddlTransactionality: 'non-transactional'`. Transactional DDL is the open backlog ticket `feat-transactional-ddl-native-backends`. The code comments' `feat-ddl-transaction-capability` is on neither the board nor `tickets/.pruned-tickets.jsonl`. Covered by test 6.
- **Savepoint and `rollback to`.** Observed correct with adoption: `ids(order by d) = 2,60,63,1`. Covered by test 6.
- **Published committed head.** This is section 2's case. Test 5 pins the pointer-swap rule. It passes before the fix and fails under the naive adoption.
- **Incongruent record.** The record is not adopted, `logger.warn` names the first difference, and the table keeps today's behaviour. The only known reachable source is the import case in section 5. Verified by inspection.
- **The ADD COLUMN mid-statement and revert paths.** See section 5. Test 7 covers the revert path.
- **ADD COLUMN with two inline constraints.** Each constraint is installed by its own `alterTable` call, built from the manager's copy. Observed before the fix: table and `ix` tags were null, while the new `zu` and `zc` tags were kept. Observed after: every tag was kept, and both constraints enforce. Covered by test 8.
- **MV reshape.** Observed after the fix: a tagged source table `s` with an MV over it, `add column` on `s`, then the reshape. The source table's tags, its column tags and the MV's tags are all kept, and the MV rows are correct. Before the fix, `s` lost its tags. By inspection beyond that run; no new test.
- **`drop maintained` / `set maintained`.** See section 4(a). Covered by test 4.
- **The `alterTags` hook.** No production module implements it. `quereus-isolation` mirrors the wrapped module's hook. Only `quereus-isolation/test/alter-tags-forwarding.spec.ts` defines one, a `MemoryTableModule` subclass. For such a module the engine awaits the hook, registers its answer and fires `table_modified`. Adoption then replaces the manager's copy with that registered answer, which is what the hook returned. A non-memory module that implements the hook and keeps its own copy is covered by the rule ("refreshes it from `table_modified`"), not by this code. By inspection.
- **Listener order.** Engine listeners such as the MV manager, watchers and the assertion evaluator are synchronous, and so is adoption. Any async module work a listener starts runs after the whole listener loop, so it sees the adopted copy. By inspection.
- **`debt-catalog-aliases-caller-ast` (backlog).** That ticket would stop the catalog keeping, and rename propagation editing, the caller's AST in place. It does not mention the memory module. Today a CHECK or DEFAULT expression rewritten by rename propagation survives a memory `alterTable` only because the manager's copy and the registered record share the same expression objects, which the propagation edits in place. After this ticket, the rewritten record is announced (`table_modified` from the rename arms) and adopted. That ticket can therefore make propagation non-mutating without breaking memory. Add one sentence saying so to that ticket's `## What "fixed" looks like` section.
- **`debt-alter-pk-guard-blind-to-wrapper-modules` (in implement).** It edits the `renameTable` and `finalizeRename` doc comments in `packages/quereus/src/vtab/module.ts`, and isolation's `renameTable`. This ticket edits the `alterTable` doc comment in the same file (l.584-586), a different comment. No other overlap, and no ordering dependency. No other ticket in `tickets/implement` or `tickets/review` names `vtab/memory/layer/manager.ts` or `vtab/memory/module.ts`. Checked with `grep -rl` against those two paths.
- **`feat-index-tag-verbs-reach-the-owning-module` (backlog).** It edits the same `sql-alter.md` / `module-authoring-schema-changes.md` sections about catalog-only index tags. No conflict: adoption does not route tag edits to the module.
- **Two Databases sharing one module instance.** See section 4(d). By inspection.

## Tests

Pre-fix results are from the scratch runs against current source. The scratch matrix seed had more columns than test 1's; test 1 is that seed trimmed to one column per role, so its expected values are carried over by reading, not re-run. Post-fix results are from the same runs with the runtime prototype (adoption of the record read by name on the four events; the layers were handed the record through `adoptSchema` with their remembered `IndexSchema` objects re-pointed first, which rebuilds nothing for a congruent record — the effect section 2 asks `adoptCatalogState` to give directly).

Tests 1-8 go in one new file, `packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic`. The highest existing `41.x` file is `41.20-fk-written-unchecked-is-unverified.sqllogic`, and the 41 family is ALTER TABLE. The file runs on memory under `yarn test`, and on isolation over the store under `yarn test:store`. It is expected to pass there with the same expectations: the store keeps this state today (observed from `dist` for the tag, FK and rollback cases; the file itself has not been run in store mode). Every case below can be expressed in SQL:
- tags through `schema()`, `table_info`, `check_constraint_info`, `unique_constraint_info`, `foreign_key_info` and `index_info`. `index_info` lists the exposed implicit index; observed with `index_name = 'uqh'`.
- FK targets through `foreign_key_info`;
- failures through `-- error:`.

Statistics have no SQL surface, so test 9 is a spec.

The matrix is over kinds of catalog-only write, not over ALTER arms. After the fix, correctness depends on every catalog-only write being announced, not on which arm follows.

1. **Tags, set and removed, then `add column`.**

   Seed:
   ```sql
   create table p (pid integer primary key);
   create table t (id integer primary key, a integer null, d text null, h integer null, c integer null,
       constraint ck check (a is null or a >= 0), constraint uq unique (a),
       constraint uqh unique (h) with tags ("quereus.expose_implicit_index" = true, k = 'UQH-inline'),
       constraint fk foreign key (c) references p(pid), check (a is null or a < 100000))
       with tags (gone = 'inline-table');
   create index ix on t(d);
   ```

   Writes:
   - `set tags (tt = 'T')` on the table;
   - `k` tags on columns `a` and `d`, on `ck`, `uq`, `fk` and `"_check_0"`;
   - `alter table t alter constraint uqh drop tags (k)`;
   - `alter index ix set tags (k = 'IX')`;
   - `alter index uqh set tags (k = 'UQH-IDX')`.

   Then `alter table t add column z integer null`, and read every holder back.

   Pre-fix:
   - every written tag is null;
   - the table's tags are `{"gone":"inline-table"}`;
   - `uqh`'s constraint tags are `{"quereus.expose_implicit_index":true,"k":"UQH-inline"}`.

   Post-fix: every holder reads as written, and `uqh` reads `{"quereus.expose_implicit_index":true}`.
2. **The same writes, then an arm that rebuilds index structures:** `alter table t alter column d set collate nocase` on the indexed column. Pre-fix: the same losses (observed, matrix row "alter column d set collate nocase (indexed)"). Post-fix: all kept (observed, same matrix row).
3. **FK targets:** the three cases in the table under "What is wrong", each followed by a valid and a violating insert.
   - Pre-fix: the errors as tabled, and `foreign_key_info` shows `p` / `pid` / `a`.
   - Post-fix: the targets are `p2(pid)`, `p(pid2)` and `a2(id)`. The valid insert succeeds. The violating `insert … values (11, 999)` fails with `CHECK constraint failed: fka` (and `sfk` for the self FK).
4. **Derivation removal:** the `drop maintained` script in section 4(a). The final `select id from m order by id` is `1,2,9`, before and after the fix. Under payload-only adoption it is `1,2`. This case pins the read-by-name rule.
5. **Published committed head:** the script in section 2, in both its transaction and autocommit forms, then `select id from t order by d` and an equality lookup per `d` value. Expected `2,82,81,80,1` and one row per lookup, before and after the fix. Under the naive adoption: `82,81,80`, with empty lookups for `b`, `m`, `h` and `f`.
6. **Transaction and savepoint.**
   - `begin`, insert, tag edits on `ix`, `d` and the table, insert, `commit`: post-fix, `index_info` shows `ix` `{"k":"IX"}` after a following `add column` (observed: after the commit, the catalog and the manager's copy both hold `{"k":"IX"}`, pre-fix the manager holds null; the result after the following `add column` is by reading from that).
   - `begin`, insert, the same tag edits, `rollback`: post-fix, the catalog still shows the tags (existing non-transactional DDL behaviour, owned by `feat-transactional-ddl-native-backends`; say so in a comment beside the assertion, so that ticket knows the expectation is its to change), and a following `add column` keeps them (observed: after the rollback the manager's copy is the catalog record itself, pre-fix it holds null tags; the result after the following `add column` is by reading from that).
   - `begin; insert (60,'c',…); savepoint s1; insert (61,…); alter index ix set tags (k = 'IX'); insert (62,…); rollback to s1; insert (63,'f',…); commit;`: `select id from t order by d` is `2,60,63,1` before and after.
7. **Failed ADD COLUMN, then ADD COLUMN.** After the tag writes, `alter table t add column z integer null default -1 check (z > 0)` fails with `-- error: CHECK constraint '_check_z' violated`. Then `alter table t add column y integer null` runs.
   - Pre-fix: the tags are null after the second statement.
   - Post-fix: kept.
8. **ADD COLUMN with two inline constraints:** `alter table t add column z integer null constraint zu unique with tags (k = 'ZU') constraint zc check (z is null or z > 0) with tags (k = 'ZC')`.
   - Pre-fix: the table and `ix` tags are null, while `zu` and `zc` are kept.
   - Post-fix: everything is kept.
   - Before and after: a duplicate `z` fails with `UNIQUE constraint failed: t (z)`, and `z = -5` fails with `CHECK constraint failed: zc`.
9. **`packages/quereus/test/optimizer/statistics.spec.ts`**, new test `keeps ANALYZE statistics across ADD COLUMN on the memory backend`. Create `t (id integer primary key, d text null, u integer null, c integer null)`, insert 2 rows, `analyze t`, then `alter table t add column z integer null`.
   - Pre-fix: `db.schemaManager.getTable('main', 't')!.statistics` is `undefined`.
   - Post-fix: `rowCount` is 2 and `columnStats` has keys `id`, `d`, `u` and `c`.
   - Then `alter table t rename column d to d2`: `columnStats` has `d2` and not `d`.
10. **`packages/quereus-isolation/test/alter-table-conformance.spec.ts`**, a new `it` in `describe('ADD COLUMN with an inline constraint (isolation layer)')` (l.777; its `beforeEach` already registers `isolated` over a `MemoryTableModule`), `a child ALTER after a parent column rename keeps the foreign key target`. Run `create table p (pid integer primary key) using isolated`, then a child `t (id integer primary key, c integer null, constraint fk foreign key (c) references p(pid)) using isolated`, `insert into p values (1)`, `alter table p rename column pid to pid2`, `alter table t add column z integer null`, all with `pragma foreign_keys = true`.
    - Pre-fix: `insert into t (id, c) values (1, 1)` fails with `Referenced column 'pid' not found in table 'p'`.
    - Post-fix: it succeeds, `insert into t (id, c) values (2, 9)` fails with a message containing `CHECK constraint failed: fk`, and `foreign_key_info('t')` shows `pid2`.

Commands, from `C:\Projects\quereus` (uppercase drive letter, see AGENTS.md):

```
yarn workspace @quereus/quereus test --grep "41.21-alter-keeps-catalog-only-state"
yarn workspace @quereus/quereus test:store --grep "41.21-alter-keeps-catalog-only-state"
yarn workspace @quereus/quereus test --grep "keeps ANALYZE statistics across ADD COLUMN"
yarn workspace @quereus/quereus build
node --import ./packages/quereus-isolation/register.mjs node_modules/mocha/bin/mocha.js packages/quereus-isolation/test/alter-table-conformance.spec.ts --grep "keeps the foreign key target"
yarn workspace @quereus/quereus test
yarn workspace @quereus/quereus lint
```

The isolation spec imports `@quereus/quereus` from its built `dist`, so the build comes first.

## Docs

- **`docs/module-authoring-schema-changes.md`.** Add a section after § Verification state in the returned schema (l.74-80), `## The registered record is the authority`, stating the rule in the words under Approach above.

  Add: the engine registers an `alterTable` answer verbatim apart from verification state, so an answer built from a copy that has fallen behind overwrites every catalog-only change made since. That covers tags, foreign-key targets rewritten by a rename, `analyze` statistics and derivations. A module that keeps a copy therefore refreshes it from `table_modified` and the `materialized_view_*` events, reading the record by name. Name both bundled modules as doing so.

  At l.78, after "So a module need not keep the state in its own copy of the definition or return it from every call", add a pointer to the new section. At l.149 ("**Change only tags.** The engine registers the returned schema verbatim and does not check it."), add that the same verbatim registration is why every `alterTable` answer must start from the registered record.

  4,101 words today; the cap is 12,000.
- **`docs/sql-alter.md` l.210.** Replace the parenthetical "(The generic store does not use the hook: it recovers tag changes by subscribing to the `table_modified` event these fire, …)" with one saying that both bundled modules (store and memory) refresh their own copy of the table from the `table_modified` event these fire, so a later structural ALTER keeps the tags. The store also persists them, so table, column and named-constraint tag changes survive reconnect for store tables.

  l.244 ("all forms are catalog-only (no module / data round-trip; the tag change re-registers the in-memory schema object only)") stays true; no edit. 10,832 words today.
- **`docs/memory-table.md`.** Add a paragraph after the `RENAME TO` adopt paragraphs (l.607-625), headed `**Catalog-only writes are adopted, not rebuilt.**`, covering:
  - the subscription;
  - the congruence list;
  - why adoption re-points layers instead of calling `adoptSchema`, with the published-committed-head reason;
  - the identity-guarded walk.

  9,907 words today.
- **`docs/optimizer-costing.md` l.188.** As in section 6.
- **`packages/quereus/src/vtab/module.ts` l.584-586.** Replace "Returns the updated TableSchema after the operation. The engine registers this in the schema catalog." with: "Returns the updated TableSchema after the operation. The engine registers it verbatim, carrying over only constraint-verification state, so build it from the registered record: a module that keeps its own copy refreshes it from `table_modified` (docs/module-authoring-schema-changes.md § The registered record is the authority)."
- **Invariant register.** `docs/invariants.md` is at 11,986 words (`wc -w`), so no entry is added there. Append to `tickets/blocked/invariant-register-outgrows-word-cap.md`, after its last section, in the form its earlier held-back entries use:

  ```
  ## Module-copy invariant drafted but held back for room

  Added by `bug-alter-table-reverts-tags-written-after-create`, which built the change but could not add the entry: the register had 14 words of room (11,986 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/module-authoring-schema-changes.md` § The registered record is the authority meanwhile. When added, number it after the last `SCH` entry (SCH-007 at the time of writing; the held-back schema, constraint-verification and module entries above take the next numbers first if they land first), and add the `> **Invariant:**` back-link under that doc section.

  **Between structural changes the registered record is the authority.** code: `packages/quereus/src/vtab/memory/layer/manager.ts` — `adoptRegisteredSchema`, and `packages/quereus-store/src/common/store-module-schema-sync.ts` — `onEngineSchemaChange`. guard: `packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic`. doc: `module-authoring-schema-changes.md#the-registered-record-is-the-authority`. Body: the engine registers an `alterTable` answer verbatim apart from constraint-verification state, so a module that keeps its own copy of a table refreshes it from `table_modified` and the materialized-view events, reading the record the catalog holds under the event's name, and builds its next answer from that copy. Catalog-only state — tags, foreign-key targets rewritten by a rename, statistics, derivations — then survives every ALTER. The memory module's refresh moves no row and builds no index: it accepts only a record whose layer-visible shape matches its own.
  ```

  Re-measure `wc -w docs/invariants.md` when writing the paragraph, and use the measured number.

## TODO

- Add `schema-congruence.ts` with `firstLayerVisibleDifference`, covering exactly the fields in section 3.
- Add `TransactionLayer.adoptCatalogState`.
- Add `MemoryTableManager.adoptRegisteredSchema`, with the identity-guarded walk over the committed chain, each registered connection's chain and each savepoint stack entry.
- Add `MemoryTableModule.ensureCatalogSubscription` (a `WeakMap` per Database), called from `create` and `connect`. Handle the four event types, read the record by name, and check `manager.db`.
- Delete the statistics NOTE in `vtab/memory/module.ts`. Reword the NOTEs in `constraint-verification.ts` and `manager.ts` l.660-667. Add the temporary-swap `NOTE:` at `materialized-view-helpers.ts` l.1274.
- Add the sentence to `tickets/backlog/debt-catalog-aliases-caller-ast.md`.
- Write `41.21-alter-keeps-catalog-only-state.sqllogic` (tests 1-8), the statistics test (9) and the isolation test (10). Confirm tests 4 and 5 fail against a deliberately naive variant before relying on them.
- Update the docs as listed, and append the held-back invariant entry to the blocked ticket.
- Check the import-onto-existing-memory-table divergence (section 5) by running; file a backlog `bug-` ticket if it reproduces, and name it in the review handoff either way.
- Run the commands under Tests, including `test:store` for the new sqllogic file.
