description: A table column can be declared to hold references to large content kept outside the row, but nothing stops it being declared on a table whose storage has nowhere to keep that content, which leaves rows pointing at content nobody stores. Make the engine refuse such a declaration and say which column and which storage module are the problem.
prereq: content-store-contract-and-table-routing
architecture: docs/module-authoring.md
files:
  - packages/quereus/src/schema/content-reference-gate.ts          # NEW: the one check, called from the four sites below
  - packages/quereus/src/schema/manager.ts                         # SchemaManager.createTable: call it beside the other pre-create guards (~l.3297), skipped for a maintained table
  - packages/quereus/src/runtime/emit/alter-table.ts               # runAddColumn (~l.773), runAlterColumn's set-data-type block (~l.1632), runDropMaintained (~l.2370)
  - packages/quereus/src/vtab/module.ts                            # one sentence added to the getContentStore doc comment
  - packages/quereus/src/schema/table.ts                           # read only: columnTypeSubject (l.615) and requireVtabModule (l.114), both reused
  - packages/quereus/test/content-reference-column-gate.spec.ts    # NEW: the tests below, with the two fixture modules defined in the file
  - packages/quereus/test/no-alter-module.ts                       # read only: the pattern the fixture modules follow
  - docs/module-content-store.md                                   # new section "Where a reference column may be declared"
  - docs/module-capabilities.md                                    # the getContentStore inventory row names the refusal
difficulty: medium
----

# A reference column is refused where there is no content store

## Context

`content-store-contract-and-table-routing` lets a storage module (the code behind a table that stores its rows) keep large content outside the rows. A column holds a short text *reference* to that content when its type is registered with `contentReference: true`. The module says it can keep content by having a `getContentStore` method.

Nothing yet connects the two. A column of a reference type can be declared on a table whose module has no `getContentStore`. Such a table accepts references and can never store or read the content they name, which is the failure seen with applications that keep a key to an external object store in a row: the row and the content drift apart and nothing notices. This ticket makes the engine refuse the declaration.

## The rule

A table that a user declares, and can write to, may have a column of a reference type only if its module has a content store. The engine checks this when the column is declared, never when a stored catalog is reopened.

"Has a content store" means `typeof module.getContentStore === 'function'`. The check reads the member's value and never uses `in`: the isolation wrapper declares each forwarded hook as a class field, which the build emits as an own property valued `undefined` when the wrapped module lacks the hook (`packages/quereus-isolation/src/hook-policy.ts:20-26`), so `'getContentStore' in module` is true for a wrapper over a module with no store.

The check does not call `getContentStore`. At `create table` the table does not exist yet, so there is no table to ask about. A module that has the method but keeps content for only some of its tables refuses the others itself, in its `create` or `alterTable`.

## Design

### The check

New file `packages/quereus/src/schema/content-reference-gate.ts`:

```ts
/** What the check needs of a column. `ColumnSchema` satisfies it. */
export interface TypedColumn {
	readonly name: string;
	readonly logicalType: LogicalType;
}

/**
 * Refuses `operation` when `columns` holds a column of a reference type
 * (`LogicalType.contentReference`) and `module` provides no content store.
 * Presence of the method is read by value: a wrapping module declares it as a field that is
 * present and undefined when the wrapped module lacks it.
 *
 * Called only where a user declares the column or makes a derived table writable. Never on
 * catalog import, so a catalog written before the type was marked still opens.
 */
export function assertContentStoreForReferenceColumns(
	module: AnyVirtualTableModule,
	moduleName: string,
	schemaName: string,
	tableName: string,
	columns: ReadonlyArray<TypedColumn>,
	operation: string,
): void;
```

Behaviour: return when `typeof module.getContentStore === 'function'`. Otherwise find the first column whose `logicalType.contentReference === true`; return when there is none. Otherwise throw `QuereusError` with `StatusCode.UNSUPPORTED` and the message

```
Cannot <operation>: <columnTypeSubject(column.name, schemaName, tableName)> has type '<column.logicalType.name>', which references content kept outside the row, and module '<moduleName>' provides no content store
```

for example `Cannot create table 'Attachment': column 'Content' of table 'main.Attachment' has type 'contentref', which references content kept outside the row, and module 'memory' provides no content store`. `Cannot <operation>: …` is the form the neighbouring guards use (`assertNoDuplicateConstraintNames` in `packages/quereus/src/schema/catalog.ts:894`), and `UNSUPPORTED` is the code the engine already uses when a module lacks an optional ability (`Module for table '…' does not support ALTER TABLE ADD COLUMN`, `alter-table.ts:775`).

### The four call sites

`SchemaManager.createTable` has two callers: the `create table` statement (`packages/quereus/src/runtime/emit/create-table.ts:44`) and `createMaintainedTable` (`packages/quereus/src/runtime/emit/materialized-view-helpers.ts:1986`). A materialized view's own table is built by `createBackingTable` instead (`manager.ts:3373`, one caller at `materialized-view-helpers.ts:699`). Bundle import and `apply schema` run ordinary DDL text, and the engine's rebuild of a table for `alter primary key` on a module that cannot re-key in place creates its replacement table by running a `create table` statement, so all three arrive at the sites below.

1. **`SchemaManager.createTable`** (`packages/quereus/src/schema/manager.ts`), with the other pre-create guards, before `module.create` so a refusal leaves no storage behind:

   ```ts
   if (stmt.maintained === undefined) {
   	assertContentStoreForReferenceColumns(
   		moduleInfo.module, moduleName, targetSchemaName, tableName,
   		baseTableSchema.columns, `create table '${tableName}'`,
   	);
   }
   ```

   Give it a comment in the style of its neighbours: why it is here and not in `buildTableSchemaFromAST` (that builder is shared with catalog import, and a catalog must still open), and why a maintained table is skipped (see *Derived tables* below).

2. **`runAddColumn`** (`packages/quereus/src/runtime/emit/alter-table.ts`), after the module is resolved and found to have `alterTable`, before anything is changed. The new column's type is `inferType(columnDef.dataType)`, already computed a few lines above for the default fold; keep it in a constant and pass `[{ name: columnDef.name, logicalType }]`, with operation `` `add column '${columnDef.name}' to table '${tableSchema.name}'` ``. The module name is `tableSchema.vtabModuleName`.

3. **`runAlterColumn`**, inside the existing `if (action.setDataType !== undefined)` block, after the collation and default checks, with `requireVtabModule(tableSchema)`, `[{ name: action.columnName, logicalType: newLogicalType }]` and operation `` `set data type of column '${action.columnName}' in table '${tableSchema.name}'` ``. Changing a column's type *away* from a reference type passes, because the new type is what is checked.

4. **`runDropMaintained`**, before `detachMaintainedDerivation`, with `requireVtabModule(live)`, `live.vtabModuleName`, `live.columns` and operation `` `drop maintained on '${live.name}'` ``.

### Derived tables

A materialized view, and a table declared `create table … maintained as select …`, holds rows the engine computes from other tables. Internally they are the same thing (`isMaintainedTable`, `packages/quereus/src/schema/derivation.ts:114`). When the defining query selects a reference column, the derived table's column has the reference type too: the derived shape takes each column's type from the query (`materialized-view-helpers.ts:166`), and a maintained table's declared column types must match that shape by name (`materialized-view-helpers.ts:980`).

A derived table is not checked. It copies references the way a view shows them; a user cannot write to it; and every reference in it was written first to a source table, which was checked. A host reads the content through the source table's store, as it does for a view. Checking it would forbid a materialized view over a reference column unless the view's own module could keep content, for no benefit. So:

- `createBackingTable` gets no call.
- `createTable` skips the check when `stmt.maintained` is set.
- The engine's own reshaping of a derived table when its query changes is not checked either. It builds its change records itself and calls the module's `alterTable` directly (`materialized-view-helpers.ts:2906-2915`); `runAddColumn` and `runAlterColumn` each have one caller, the `alter table` statement (`alter-table.ts:198`, `:209`). A user's structural `alter table` on a maintained table is already refused before either runs (`alter-table.ts:163-180`).

`alter table … drop maintained` turns a derived table into an ordinary, writable one and keeps its rows. That is the moment it becomes a table a user declares and writes to, so it is checked there (site 4). Without that check, `create materialized view … ; alter table … drop maintained` would be a way around the rule.

### Reopening a stored catalog

`SchemaManager.importCatalog` (through `importTable`, `manager.ts:3800`) is not checked, following the rule the neighbouring create-time guards state in their comments (`manager.ts:3269-3275`, `3294-3296`): a catalog written before a guard existed must still open. There are two ways a stored catalog comes to hold a reference column on a module with no store, and both are legitimate:

- The type was registered without `contentReference` when the table was created, and a later release of the module that owns the type added the flag. Optimystic's `blobref` is exactly this case.
- The type name was not registered at all when the table was created, so the column was typed by the name-affinity rules, and a later process registers the name as a reference type. The stored DDL keeps the declared name.

Such a table opens, reads and writes as before. `Table.getContentStore()` returns `undefined` for it. New declarations on it are checked like any other: adding another reference column is refused.

## Edge cases & interactions

- **A module behind the isolation wrapper.** The registered module is the wrapper, which has `getContentStore` exactly when the wrapped module does (added by the prerequisite ticket). Verified by inspection of the by-value read; the wrapper's mirroring is covered by the existing policy test in `packages/quereus-isolation/test/hook-parity.spec.ts`.
- **The wrapper's private per-connection tables.** They are created by calling the overlay module's `create` directly (`packages/quereus-isolation/src/isolated-table.ts:301`, `isolation-module.ts:2279`), never through `SchemaManager.createTable`, so they are not checked. They hold a copy of the wrapped table's uncommitted rows and need no store. Inspection.
- **`create table if not exists` for a table that exists.** Returns before the check, as it does before every other guard. Inspection.
- **A refused `create table` leaves nothing behind.** The check runs before `module.create`. Test 1 asserts the table is not in the catalog.
- **A refused `add column` or `set data type` changes nothing.** The check runs before `module.alterTable`. Tests 3 and 4 assert the column list is unchanged.
- **`alter primary key` on a reopened table with a reference column and no store, on a module that cannot re-key in place.** The rebuild creates its replacement table with a `create table` statement, which the check refuses before any row is copied or the original is touched, so the statement fails and the table is unchanged. The rebuild already reports a failure of that step against the user's table and not the replacement's generated name (`reportedOnUserTable`, `alter-table.ts:2529`). Acceptable: the table is already outside the rule, and the remedy is the one the message implies (a module with a store, or a different column type). Inspection of `rebuildViaShadowTable` (`alter-table.ts:2484`): the replacement is created first, at l.2530.
- **A generated column of a reference type.** It is a stored column of the table, so it is checked like any other. Inspection: the check reads `baseTableSchema.columns`.
- **A context variable of a reference type** (`with context (…)`). Not a stored column; not checked. Inspection.
- **A logical (lens) table or a view over a reference column.** Neither is created by `createTable`, neither has a storage module, and neither is checked. Inspection.
- **A module that has `getContentStore` and returns `undefined` for this table.** Passes the engine's check. The module refuses in `create` or `alterTable` if it wants to. Documented.
- **`drop maintained` on a derived table with no reference column, or on a module with a store.** Passes; the check finds nothing to refuse. Inspection.
- **Type names in the message.** `logicalType.name` is printed as the type was registered. The tests match the column and module names and the status code, not the type's letter case.

## Tests

One spec, `packages/quereus/test/content-reference-column-gate.spec.ts`.

Fixtures, defined in the spec file:

- A reference type registered once with a name no other test uses (for example `gate_ref`), `physicalType: PhysicalType.TEXT`, `contentReference: true`. The type registry is shared by the whole test process.
- `makeStorelessModule()`: a plain object built from a fixed list of an inner `MemoryTableModule`'s members, in the way `packages/quereus/test/no-alter-module.ts` does: `concurrencyMode`, `create`, `connect`, `destroy`, `getCapabilities`, `getBestAccessPlan`, `alterTable`, `renameTable`, `createIndex`, `dropIndex`, `getBackingHost`, plus any further member the maintained-table statements in test 6 turn out to call. It must not be a subclass of `MemoryTableModule` and must not spread the inner module: the memory module is planned to gain a content store (`content-store-for-memory-tables`), and a fixed member list stays without one.
- `makeStoreModule(store)`: the same object with `getContentStore: () => store`, where `store` is a stub whose three methods throw. No test calls them.
- Each test registers the two modules under the names `storeless` and `withstore` on a fresh `Database`.

Tests:

1. **`create table` is refused without a store.** `create table Attachment (Id integer primary key, Content gate_ref) using storeless` rejects with a `QuereusError` whose `code` is `StatusCode.UNSUPPORTED` and whose message contains `Content` and `storeless`. Afterwards `db.schemaManager.getTable('main', 'Attachment')` is `undefined`.
2. **With a store, a reference column is ordinary text.** `create table Doc (Content gate_ref primary key, Name text, Alt gate_ref null unique) using withstore` and `create index DocName on Doc (Name)` succeed. Insert two rows; `select Name from Doc where Content = ?` and `select Name from Doc where Alt = ?` each return the right row. `db.getTable('main', 'Doc')!.getContentStore()` is the stub store, by identity. This is also the only end-to-end check that `Database.getTable` routes to the module's store.
3. **`add column`.** On a `storeless` table with no reference column, `alter table T add column Content gate_ref null` rejects with `UNSUPPORTED` naming `Content` and `storeless`, and the table still has its original columns. The same statement on a `withstore` table succeeds.
4. **`set data type`.** On a `storeless` table with a `Note text null` column, `alter table T alter column Note set data type gate_ref` rejects with `UNSUPPORTED`, and the column's type is unchanged.
5. **A reopened catalog is not refused.** Create `Old (Id integer primary key, Content text) using storeless`, so the inner memory module has storage to connect to (the pattern in `packages/quereus/test/schema/declaration-determinism-import.spec.ts`). Then `db.schemaManager.importCatalog(['create table Old (Id integer primary key, Content gate_ref) using storeless'])` resolves; `db.schemaManager.getTable('main', 'Old')!.columns[1].logicalType.contentReference` is `true`; `db.getTable('main', 'Old')!.getContentStore()` is `undefined`; an insert and a select of a row round-trip; and `alter table Old add column More gate_ref null` is refused with `UNSUPPORTED`.
6. **A derived table is not refused, and detaching it is.** With a source table `Src (Id integer primary key, Content gate_ref) using withstore`: `create materialized view RefView using storeless() as select Id, Content from Src` succeeds, and its `Content` column has `contentReference === true` (this is what makes the test mean something: the reference type did reach the derived table). `create table RefCopy (Id integer primary key, Content gate_ref) using storeless maintained as select Id, Content from Src` succeeds. `alter table RefCopy drop maintained` rejects with `UNSUPPORTED` naming `Content` and `storeless`, and `RefCopy` is still a maintained table.

## Documentation

- `docs/module-content-store.md`: a new section after "Providing a store", titled "Where a reference column may be declared", of about 200 words: the rule; the four statements that are checked (`create table`, `alter table … add column`, `alter table … alter column … set data type`, `alter table … drop maintained`) and the error they raise; that the check reads only whether the module has the method; that a materialized view or maintained table is not checked and why; that reopening a stored catalog is not checked, the two ways such a table arises, and what the table then does; that a module providing stores for only some of its tables refuses the others itself.
- `docs/module-capabilities.md`: in the `getContentStore` row of the Surface inventory, extend the unsupported-path cell to say that declaring a reference column on a table of a module without it is refused with `UNSUPPORTED`.
- `packages/quereus/src/vtab/module.ts`: add to the `getContentStore` doc comment: "A column of a reference type can be declared only on a table whose module has this method (see docs/module-content-store.md § Where a reference column may be declared)."
- `docs/invariants.md`: add nothing. The register is at its word cap, and how it grows is the open ticket `invariant-register-outgrows-word-cap`.

## TODO

- Add `packages/quereus/src/schema/content-reference-gate.ts` with `TypedColumn` and `assertContentStoreForReferenceColumns`.
- Call it from `SchemaManager.createTable` (skipped when `stmt.maintained` is set), `runAddColumn`, the set-data-type block of `runAlterColumn`, and `runDropMaintained`, each before the first change the statement makes.
- Write the spec with its two fixture modules and six tests.
- Add the doc section, the inventory-row text and the doc-comment sentence.
- Run `yarn docs:check`, `yarn build`, `yarn lint` and `yarn test`.
