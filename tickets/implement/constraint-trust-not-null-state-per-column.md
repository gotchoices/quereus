description: A storage module that might hold a row breaking a NOT NULL can only say so for all of its tables at once and for good, so tables that hold no such row pay the same lost optimizations as tables that do. Record per column whether stored rows are known to satisfy its NOT NULL, let the module report and change that as rows come and go, and make sure no query keeps running a plan that relied on a column the moment it stops being known-good.
prereq: declared-vs-verified-shape-checks-compare-declarations
architecture: docs/module-capabilities.md
difficulty: hard
files:
  - packages/quereus/src/schema/column.ts (`ColumnSchema` :10-88 — `notNull` :16; `tags` and `collationExplicit` are the precedents for fields outside the DDL round-trip)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` :228)
  - packages/quereus/src/schema/manager.ts (`commitTagUpdate` :1021-1035 — the existing catalog-only swap-and-announce; `finalizeCreatedTableSchema` :2657; `importTable` :3682)
  - packages/quereus/src/schema/schema.ts (`addTable` :75), packages/quereus/src/schema/change-events.ts (`TableModifiedEvent`; `assertAnnouncedTableIsRegistered` :207; `notifyChange` :257)
  - packages/quereus/src/core/statement.ts (`compile` :353-449 — the schema listener and its by-name dependency match; `invalidatePlan` :254; `_iterateRowsRawInternal` :517-613)
  - packages/quereus/src/core/database-materialized-views.ts (schema listener :144-226; `emitBackingInvalidation` :321), packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`tryRecompileMaterializedViewLive` :2207; `isBackingPkASuperkeyInShape` :1997)
  - packages/quereus/src/core/database-assertions.ts (generation bump on `table_modified` :196), packages/quereus/src/planner/analysis/check-extraction.ts (cache keyed by `TableSchema` object :43)
  - packages/quereus/src/runtime/stale-catalog-guard.ts (`assertCatalogMatchesModule` :35)
  - packages/quereus/src/schema/catalog.ts (`tableSchemaToCatalog` :319 — explicit field picks), packages/quereus/src/schema/ddl-generator.ts
  - packages/quereus/src/core/database.ts (`ingestExternalRowWrite` :3379 — one exec-mutex hold around a caller's storage write)
  - packages/quereus/test/alter-add-column-delegate.spec.ts (`TotalMemoryModule` :56 — a module that leaves NULLs in a NOT NULL column)
  - docs/module-capabilities.md, docs/module-authoring-schema-changes.md, docs/schema.md, docs/mv-schema-change.md
----
Third step of "keep declared apart from verified" (request from Lamina's board, ticket `per-constraint-trust-state-replaces-grandfathering-flags`; direction decided by Nathan Allan, 2026-12-01). The earlier tickets gave a column's type three states and made derived tables compare declarations. Until now the only source of "declared, unverified" is the module-wide flag `permitsGrandfatheredNotNullViolators`. This ticket adds the per-column state, the way a module reports it and changes it, and the invalidation guarantee. The flag keeps working unchanged; it is retired by `constraint-trust-retire-module-wide-flags`. CHECK and foreign keys follow in `constraint-trust-check-and-foreign-key-state`. Line numbers are at v5.8.0.

## Design

### The state

```ts
interface ColumnSchema {
	notNull: boolean;   // the declaration (obligation): what writes are held to, what shape checks compare
	/** True ⇒ the rows stored now are NOT known to satisfy this column's NOT NULL.
	 *  Meaningful only when `notNull` is true. Absent ⇒ verified.
	 *  A fact about one install's stored rows, not part of the declaration: never emitted
	 *  as DDL, never compared by the schema differ, never hashed, never sent to a peer. */
	notNullUnverified?: boolean;
}
```

`columnNeverNullOnRead(table, i, module)` returns false when the column carries it (in addition to the module flag and to `derivation.unverifiedNotNull`). Every read-side consumer already goes through that function or `tableColumnReadType`, so nothing else in the planner changes: the column's type becomes "declared, unverified", and the classification table in `declared-vs-verified-third-nullability-state` applies per column instead of per module.

Absent means verified because that is what the shipped modules guarantee: memory and store scan or backfill on every path that sets NOT NULL over existing rows. A module that cannot make that guarantee for a column says so.

### How a module reports it

In the `TableSchema` it hands the engine. The engine already registers those objects without rebuilding their columns: `create` (`finalizeCreatedTableSchema` spreads `tableInstance.tableSchema`) and every `alterTable` return (registered as returned, then announced as `table_modified`). So a module sets `notNullUnverified` on the columns of the schema it returns, and the state it returns from an `alterTable` is the state after that change: for example a module that adds a NOT NULL column over existing rows without filling it returns that column unverified.

A table registered from catalog DDL (`importCatalog` → `importTable`) is built from the parsed statement and so starts with every NOT NULL verified. A module whose tables are registered that way and that cannot vouch for them reports through the call below before it lets statements run.

### How it is changed afterwards

```ts
/** Which constraints of one table are known to hold over the rows stored now. */
interface ConstraintVerificationChange {
	/** Column name → `true` (verified) or `false` (unverified). Unnamed columns keep their state. */
	notNull?: Readonly<Record<string, boolean>>;
}

class SchemaManager {
	/** Records a change in what is known about stored rows and drops every plan that relied on the old answer. */
	setConstraintVerification(schemaName: string, tableName: string, change: ConstraintVerificationChange): TableSchema;
}
```

Behaviour:

- Table not found → `NOTFOUND`. A named column that does not exist or is not declared NOT NULL → `MISUSE` (a caller verifying a constraint that is not declared has a bug).
- Nothing differs from the current state → return the registered table, announce nothing.
- Otherwise build new column objects for the changed columns, register `{ ...table, columns }` with `schema.addTable`, and announce `table_modified` with the old record and the record `addTable` returned. This is the same swap-and-announce `commitTagUpdate` performs for a tag edit; share its tail.
- Synchronous. It takes no lock, calls no module method, runs no query, and emits no module or application schema event (no DDL text exists for it, and peers must not receive it).

It is on `SchemaManager` because that is where a module already reaches the catalog (`db.schemaManager`), including a module wrapped by the isolation layer: the wrapper does not need to forward anything.

### What the engine guarantees

Verified by reading the code named in `files:` and by a script against the built v5.8.0 package (swap a table's record, announce `table_modified`, observe a statement prepared earlier re-plan on its next use):

1. **When the call returns, no cached plan that read the table survives.** `notifyChange` runs its listeners synchronously. Each prepared `Statement` whose plan depends on the table (matched by schema and name) drops its plan; the assertion evaluator invalidates every cached assertion plan; the check-extraction cache is keyed by the table record, which is a new object; each maintained table that reads the table is recompiled or marked stale (below).
2. **Every execution that starts after the call returns is planned against the new state.** An execution compiles (or finds its plan dropped and recompiles) at its first pull, before it reads a row. There is no other plan cache.
3. **An execution that has already started keeps the plan it started with.** The engine does not interrupt it. So a module that is about to store a violating row must make sure no such execution can see that row. Two ways, and the engine provides the first:
   - Make the change and the write inside one hold of the execution lock. Every statement on the default (serialized) path holds that lock from its first pull until it finishes, so none is in flight. `Database.ingestExternalRowWrite(write)` runs `write` inside one such hold; calling `setConstraintVerification` from inside `write`, before the storage write, is supported. A module's `alterTable` already runs inside one (a DDL statement is executing).
   - Or rely on the module's own read visibility: an execution that started earlier reads the row set it pinned when it started, and the violating row is not in it.
4. **Known limit, shared with every schema change.** A read on the opt-in lock-free committed-read path (`readConcurrency: 'committed'`) compiles and then pins its snapshot a few asynchronous steps later, with no lock held. A change plus a committed violating write that both land inside that gap leave it running the old plan over the new rows. The same gap exists today for `alter column … drop not null` followed by an insert; closing it is backlog ticket `debt-concurrent-reads-schema-gate`. Document it; do not build the gate here.

Becoming verified again has no ordering hazard for readers (a plan compiled under "unverified" is only conservative). The module must make sure no violating write can land between its validating scan and the call; the same lock hold does that.

### Derived tables follow their sources

A maintained table's doubt is derived from its body (`derivation.unverifiedNotNull`, from the prereq). When a source column's state changes, the existing source-change listener in `MaterializedViewManager` receives the `table_modified` and calls `tryRecompileMaterializedViewLive`, which re-derives the shape. Add to its success path: when the re-derived `unverifiedNotNull` differs from the recorded one, record it, swap the maintained table's own catalog record for a new object (the derivation is shared across swaps, as with tag edits), re-register maintenance against that record, and announce `table_modified` for the maintained table with distinct old and new records. Statements reading the maintained table then re-plan, and a table maintained from it re-derives in turn. The chain ends because derivations are acyclic.

Do NOT use `emitBackingInvalidation` for this: it announces with the same object as old and new, which the listener reads as "cascade staleness" and marks every dependent stale.

### A derived table whose key was proved from the column

A materialized view may take its primary key from a source `NOT NULL UNIQUE` column. When that NOT NULL becomes unverified, the UNIQUE is no longer a key (several rows may hold NULL), and the backing's primary key is no longer a proved key of the body. The existing gate handles it: `tryRecompileMaterializedViewLive` finds the backing key is not a superkey of any proved key (`isBackingPkASuperkeyInShape`) and declines, and the view is marked stale. A stale view is read by re-planning its body, so answers stay correct; it is not maintained and not used by the read-side rewrite. When the column is verified again, `refresh` re-derives the same key and revives it. This is the behaviour a dropped UNIQUE constraint has today; losing verification of the NOT NULL is the same event for key purposes. Rejected: keeping the key and letting the backing merge or reject colliding NULL rows (silently loses rows, or fails a source write); rebuilding under another key automatically (a table with a declared shape has no other key to rebuild under).

Because the change is announced before the violating row is stored (guarantee 3), the view is already stale when the row arrives and maintenance does not run for it.

### What is not persisted

Nothing. The state lives on registered schema objects. A module that reports it owns its durability and reports again when its tables are registered after a reopen; a derived table's state is re-derived when its body is planned. Engine-side persistence arrives with foreign keys, where the engine itself is the party that knows (`constraint-trust-check-and-foreign-key-state`).

## Design constraints

- Carry the state on the schema objects. Do NOT add a module capability or make `getCapabilities()` answer differently over time: a capability is read per call and nothing invalidates a plan compiled under the old answer.
- Never touch the declaration: `notNull`, write enforcement, generated DDL, the catalog comparison (`tableSchemaToCatalog` picks fields by name — do not add this one), the schema hash, and anything a peer receives stay byte-identical whatever the state.
- The call never refuses for a data reason and never gates a write or a schema change.
- Announce through `table_modified` with distinct old and new records. Do NOT add a new event type: every plan cache already listens to this one.
- Keep the call synchronous and lock-free so it can be made inside `ingestExternalRowWrite`'s callback and inside `alterTable`.
- Absent means verified. Do NOT default to unverified for tables of modules that say nothing: memory and store guarantee their NOT NULLs, and the corpus must stay unchanged.
- Do NOT switch `keyColumnInfo` (`planner/mutation/capture-correlation.ts`) here; it moves with the flag's retirement.

## Edge cases & interactions

- **Module flag still declared** — every column of that module stays unverified whatever the per-column state says; the two are OR-ed in `columnNeverNullOnRead`. By inspection; the flag's existing tests pass unmodified.
- **Only the named column changes** — other columns of the same table stay verified and keep their conclusions (key promotion, IS NULL folding). Test.
- **Statement prepared before the change, stepped after** — re-plans. Test.
- **Statement mid-iteration during the change** — keeps its plan (guarantee 3). By inspection of `_iterateRowsRawInternal` (the scheduler is captured in a local before `scheduler.run`); documented, not tested.
- **Maintained table over the changed column; a table maintained from that one** — both follow, neither goes stale. Test.
- **Materialized view keyed on the column's NOT NULL UNIQUE** — goes stale at the change, answers stay correct, `refresh` after re-verification revives it. Test.
- **No-op call** — no event. Test (count `table_modified` through `getChangeNotifier().addListener`).
- **Module returns the state from `alterTable`** — registered as returned. Test, with a memory subclass that leaves NULLs in an added NOT NULL column and marks it.
- **A later `alterTable` on the same table** — the engine registers whatever the module returns, so a module that reports must return its current state every time. The memory and store modules do not carry the field in their own copies yet, so a state set on one of their tables by a host lasts only until that table's next module-routed ALTER. State this limit in the docs; it is lifted when native modules carry the state (`constraint-trust-check-and-foreign-key-state`).
- **`drop maintained` with unverified columns** — the prereq's refusal stays: the detached table would be a memory or store table, per the limit above.
- **Engine code that rebuilds a column object** — grep the engine for sites that construct a `ColumnSchema` for an existing column other than by spread (rename propagation in `runtime/emit/alter-table.ts` ~:2609 and ~:2768, `rekeySchemaPrimaryKey` in `schema/table.ts`, the reshape helpers) and confirm each spreads the old column. List them in the handoff.
- **`assertCatalogMatchesModule`** (run when a scan connects) compares the module's cached schema with the catalog record and throws "was altered outside this connection" on a layout difference. Confirm the new field is not part of what it compares; the tests scan after changing state, which would catch it.
- **Store module** — its `table_modified` listener rewrites the persisted catalog entry only when the generated DDL differs, so a state change writes nothing. By inspection of `persistTableCatalogEntryIfChanged`; run `yarn test:store` for the new spec's store-relevant cases if the spec can run there, else say so.
- **Sync** — peers exchange DDL text and row data, never `TableSchema` objects, and this call emits no schema event with DDL, so nothing reaches a peer. By inspection (`quereus-sync/src/sync/protocol.ts` `SchemaMigration`).
- **Lens prover** — a column made unverified this way carries the type mark, so `declared-vs-verified-lens-prover-reads-column-state` demotes it per column with no further change. A lens already deployed is not re-proved when state changes; its deploy-time classification of a logical NOT NULL as `proved` then stands over a column that can read NULL. Reads stay correct (types are re-derived per plan); the forward-write check is the basis column's own NOT NULL, which is unaffected. Record this as a `NOTE:` at `classifyNotNullConstraint`: revisit if a lens obligation classified `proved` is ever used to skip a read-side check.
- **Reads of older row sets** — the state describes the rows a registered table serves now. A module that serves historical row sets through other table registrations reports those separately. Documentation only.
- **Listener throws** — `notifyChange` logs and continues (existing behaviour), so a failing listener cannot leave the catalog half-changed; the record is swapped before listeners run.

## Tests

One spec, `packages/quereus/test/constraint-verification.spec.ts`:

- **Per column** — plain memory table `t (id integer primary key, a text, b text unique)`; `setConstraintVerification('main', 't', { notNull: { a: false } })`; `select a, b from t` announces `a` as `nullable: true, declaredNotNull: true` and `b` as `nullable: false`.
- **Re-plan** — a statement `select a from t` prepared before the call announces `nullable: false`; after the call the same statement object announces `nullable: true`; after `{ a: true }`, `false` again.
- **No-op and misuse** — the same call twice announces `table_modified` once; naming a column declared `null` throws `MISUSE`.
- **Derived tables follow** — `create table mt (id integer primary key, a text) maintained as select id, a from t` and a materialized view over `mt`; after `{ a: false }` both announce `a` unverified and neither derivation is stale; after `{ a: true }` both announce `nullable: false`.
- **Key lost** — `create materialized view mk as select b, a from t` (its key is `b`, proved from `not null unique`); after `{ b: false }` its derivation is stale and `select * from mk` still returns the rows of the body; after `{ b: true }` and `refresh materialized view mk` it is live again.
- **Reported from `alterTable`** — a memory subclass with `delegatesNotNullBackfill` (and without the NOT NULL flag) whose `alterTable` leaves existing rows NULL in an added NOT NULL column, as `TotalMemoryModule` does, and returns that column with `notNullUnverified: true`: after `alter table … add column w text not null` over two rows, `select count(*) from t where w is null` returns 2 and `w` announces unverified, while `id` announces `nullable: false`.

## Docs and invariants

- `docs/module-capabilities.md` — new section "Constraint verification state": the field, how a module reports and changes it, the four guarantees verbatim, what is not persisted, the native-module limit. This is the rule's home. In the `permitsGrandfatheredNotNullViolators` row, say the per-column state is the precise form and the flag the blanket one.
- `docs/module-authoring-schema-changes.md` — what an `alterTable` return says about verification; ordering a change against a write (`ingestExternalRowWrite`).
- `docs/schema.md` § Event Types — a verification change is a `table_modified` whose records differ only in verification state.
- `docs/mv-schema-change.md` — a source's verification change: recompile and follow, or stale when a key was proved from it.
- Register entry, drafted (13 words of room in `docs/invariants.md`; if the split in `tickets/blocked/invariant-register-outgrows-word-cap.md` has not landed, append the draft to that ticket's held-back list and keep the rule in `module-capabilities.md`): **Losing verification drops every plan that relied on it.** code: `packages/quereus/src/schema/manager.ts` — `setConstraintVerification`. guard: `packages/quereus/test/constraint-verification.spec.ts` — the re-plan test. doc: `module-capabilities.md#constraint-verification-state`. Body: whether stored rows satisfy a column's NOT NULL is recorded on the registered column, apart from the declaration. A change is made by registering a new table record and announcing `table_modified` synchronously, so when the call returns no cached statement, assertion or maintenance plan compiled under the old answer remains, and every execution that starts afterwards plans against the new one. An execution already running keeps its plan; the caller orders the change before any violating row becomes visible. The declaration, write enforcement, generated DDL and the schema hash never vary with it.

## TODO

- `ColumnSchema.notNullUnverified`; read it in `columnNeverNullOnRead`.
- `SchemaManager.setConstraintVerification` with `ConstraintVerificationChange`; share `commitTagUpdate`'s swap-and-announce tail; export the type from the package index.
- `tryRecompileMaterializedViewLive` success path: record a changed `unverifiedNotNull`, swap, re-register, announce.
- Confirm the engine column-rebuild sites and `assertCatalogMatchesModule`.
- `NOTE:` at `classifyNotNullConstraint`.
- Spec; `yarn lint`, `yarn test`, `yarn test:repr-strict`, `yarn test:store`.
- Docs; register draft per the precedent; `yarn docs:check`. (`tickets/backlog/debt-concurrent-reads-schema-gate.md` already carries the arm for guarantee 4.)
