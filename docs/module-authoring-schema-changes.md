# Schema Changes (`SchemaChangeInfo`)

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

The `alterTable` contract: every arm of the `SchemaChangeInfo` union, what the engine guarantees before it calls, what a module owes each arm, the `ddl` emit-iff-set rule, and the engine-side rebuild fallback when a module raises `UNSUPPORTED`. Also two separate optional hooks: [`alterTags`](#altertags-metadata-tag-edits) for metadata-tag edits, and [`whenSchemaPersisted`](#whenschemapersisted-saving-a-schema-change-before-the-statement-returns) for a module that saves its catalog when the engine announces a change. A satellite of [Virtual Table Module Authoring Guide](module-authoring.md).

When `ALTER TABLE` performs a data-affecting change, the engine calls

```typescript
VirtualTableModule.alterTable(db, schemaName, tableName, change): Promise<TableSchema>
```

passing a `SchemaChangeInfo` discriminated union as `change` and registering the returned `TableSchema` in the catalog. This is a **module-level** hook; the engine never dispatches an `ALTER TABLE` statement through the optional per-table `VirtualTable.alterSchema` method. That method survives for *in-process wrappers* that own a table instance directly — the isolation layer forwards a change to a connection's overlay table through it. Such a caller may pass `alterSchema(change, /* validateOnly */ true)`, which must run every pre-mutation validation the change would run, throw exactly what the real application would throw, and **mutate nothing**; a module that cannot validate without mutating must throw `UNSUPPORTED` rather than silently apply. The statement dispatch lives in `runtime/emit/alter-table.ts`: each `run*` helper resolves the change and, if `module.alterTable` is absent, throws a sited `QuereusError(StatusCode.UNSUPPORTED)`. `ALTER TABLE ... RENAME TO` is schema-only and routes through the separate `renameTable` hook instead.

If your table instances report `VirtualTable.tableSchema`, an instance connected after `alterTable` returns must agree with the returned `TableSchema` on column count, column names in order, generated-ness and the primary key. The engine compares the two at every connect to detect a catalog left stale by another `Database` sharing your module, and fails a mismatch with `SCHEMA` (see [schema.md § Catalogs are per connection](schema.md#catalogs-are-per-connection)).

The current arms of the union (`vtab/module.ts`):

```typescript
export type SchemaChangeInfo = (
	| { type: 'addColumn'; columnDef: ColumnDef; backfillEvaluator?: (row: Row) => SqlValue | Promise<SqlValue>;
	    insertAtIndex?: number }
	| { type: 'dropColumn'; columnName: string }
	| { type: 'renameColumn'; oldName: string; newName: string; newColumnDefAst?: ColumnDef }
	| { type: 'alterPrimaryKey'; newPkColumns: ReadonlyArray<{ index: number; desc: boolean }> }
	| { type: 'addConstraint'; constraint: TableConstraint; restoring?: true }
	| { type: 'dropConstraint'; constraintName: string }
	| { type: 'renameConstraint'; oldName: string; newName: string }
	| { type: 'alterColumn'; columnName: string;
	    setNotNull?: boolean; setDataType?: string; setDefault?: Expression | null; setCollation?: string }
) & { readonly ddl?: string };
```

## `ddl`: the emit-iff-set rule

Every arm also carries an optional `ddl` — the statement's **canonical, fully-qualified
SQL**, rendered by the engine at plan-build time from the *resolved* table reference (so
an unqualified `alter table orders …` arrives qualified against the schema the table
actually lives in, never re-resolved against a receiver's default schema). The engine
sets it **only on the call that IS the statement's action**. A call without `ddl` is an
engine-internal sub-step: the per-inline-constraint `addConstraint` follow-ups behind
`ALTER TABLE … ADD COLUMN`, the `dropConstraint`/`dropColumn` calls of a failed ADD
COLUMN's revert, and the materialized-view backing reshapes.

> A module with its own event emitter emits a schema-change event for an `alterTable`
> call **iff** `change.ddl` is set, and puts that text on the event.

That is what keeps one statement = one event: `add column sku text unique` is one
`addColumn` call plus one `addConstraint` call, but only the first carries `ddl`, so the
module announces once — with the whole statement's text. A statement that unwound (the
revert path) announces nothing at all. The `renameTable` hook has the same contract via
its trailing `ddl?: string` parameter; its event additionally carries `oldObjectName`
(the pre-rename table name), since `objectName` names only the new one. A module without
an emitter needs none of this — the engine's own ALTER arms announce the same text
through the auto-event gate.

## Per-arm mandate

Each arm carries its own contract. A module that implements `alterTable` is responsible for every arm it is handed — see the [`alterTable` sub-arm table](module-capabilities.md#altertable-sub-arms--the-fine-grained-mandate-layer) for the implementation status of the built-in modules.

| Arm | Mandate |
| --- | --- |
| `addColumn` | Append the column and backfill existing rows. A literal / NULL default is bulk-written; a **per-row value source** — a non-foldable default (e.g. `new.<col>`) or a `GENERATED ALWAYS AS` expression — arrives as `backfillEvaluator`, which the module must call **per existing row**. Key the module's own "NOT NULL needs a value source" rejection on the evaluator's *presence*, not on which kind of DEFAULT the column def carries: a generated column has no DEFAULT at all, yet the evaluator fills every row (and a row it evaluates to NULL is rejected per row during the backfill). A literal default must be folded **and converted to the new column's declared logical type** — use the exported `foldDefaultToType(expr, logicalType, columnName)`, never a bare `tryFoldLiteral`, or the backfilled cell holds the raw literal (`INTEGER DEFAULT '7'` → the text `'7'`) where an INSERT under the same DEFAULT stores the converted one. `backfillEvaluator`'s result is already converted by the engine and must be stored as-is. NOT-NULL backfill rejection is gated by the `delegatesNotNullBackfill` capability. `insertAtIndex`, when present, asks for the column at that slot instead of the end (every existing column at or after it shifts right by one, and every index-bearing schema field — PK definition, index / UNIQUE / FK column lists — must be renumbered to match). SQL never produces one; it reaches a module only from an in-process wrapper. A module that cannot place a column anywhere but the end must **throw `UNSUPPORTED`** for a position it cannot honor rather than silently appending. |
| `dropColumn` | Remove the column slot and reindex remaining columns — every index-bearing schema field (PK definition, index / UNIQUE / FK column lists) renumbers down over the removed slot, the mirror of `addColumn`'s `insertAtIndex` obligation. Don't hand-roll it: the exported `shiftSchemaIndicesForDrop(schema, colIndex)` returns the renumbered `columns` / `primaryKeyDefinition` / `indexes` / `uniqueConstraints` / `foreignKeys` and is what both built-in modules use. A PRIMARY KEY member, UNIQUE constraint, foreign key, or UNIQUE index that *names* the dropped column is removed **outright**, not narrowed to its surviving columns — one missing a column is a different, stronger constraint; a plain index is narrowed, and one left with no columns is dropped. It also returns `removedUniqueConstraints` (pre-shift column indices) so a module that materializes a physical structure per UNIQUE constraint can tear down exactly the ones this drop removes. `columnIndexMap` is the caller's to rebuild via `buildColumnIndexMap`. **The schema rewrite is only half the arm for a module that keeps a physical structure per index.** Diff the pre-drop index list against the returned `indexes`, by name, and act on both differences: an index the helper **removed** must have its physical structure **torn down** — the same teardown `dropIndex` performs — or it leaks, and a later `CREATE INDEX` reusing that name adopts the stale entries and answers a range scan with each row twice; an index the helper **narrowed** must have its physical structure **re-encoded** from the post-drop rows, because its key now holds one fewer column value while all later maintenance uses the narrow layout — leave it and an indexed lookup silently misses pre-drop rows and a DELETE orphans their entries. A survivor whose column *count* is unchanged needs nothing: its column indices shifted, but it encodes the same values in the same order. Ordering: re-encode after the row migration (the rebuild reads the migrated rows), tear down after the catalog write (so a failed physical delete cannot resurrect the index on reopen). |
| `renameColumn` | Schema-only rename (no row migration). |
| `alterPrimaryKey` | Re-key in place **or** throw `UNSUPPORTED` (see below). Don't hand-roll the schema swap: the exported `rekeySchemaPrimaryKey(schema, newPkColumns)` returns the re-keyed `TableSchema` and is what both built-in modules use. Swapping `primaryKeyDefinition` alone is **not enough** — the per-column `primaryKey` / `pkOrder` flags mirror it, and a stale mirror makes the canonical DDL generator emit the *retired* key (which, for a store-backed table, is what gets persisted and reloaded on reopen). See below. |
| `addConstraint` | Materialize and validate the constraint (UNIQUE / FK) against existing rows; throw `CONSTRAINT` on a violation. A CHECK needs no module-side scan — the engine validates it against the existing rows *before* calling this arm, so the arm only appends it to the schema. A module declaring `delegatesAddCheckValidation` gets no such scan and judges the rows itself: it may refuse, or accept and return the CHECK with `unverified: true` unless it established that every stored row satisfies it ([constraint verification state](module-capabilities.md#constraint-verification-state)). Also reached from `ALTER TABLE ADD COLUMN`: a constraint declared **inline** on the added column arrives as its own follow-up `addConstraint` call (UNIQUE → CHECK → FK) right after the `addColumn` call, so the module — not the engine's catalog copy — owns it and it survives later structural ALTERs. Implementing `addColumn` without `addConstraint` therefore makes `add column … check (…)` / `… references …` fail rather than silently lose the constraint. If one of those follow-ups throws, the engine reverts by handing each already-accepted CHECK / FK back through `dropConstraint` (newest first) and then `dropColumn`, so both arms must tolerate being called for a constraint/column added moments earlier in the same statement. `restoring`, set only while a failed `apply schema` is being [unwound](schema-undo-plan.md#guards-during-an-unwind), means this call puts back a constraint the table already had: skip every judgement of the existing rows and still build every structure, covering index included. A module that ignores it fails safely, since its scan refuses and the apply reports that the schema could not be restored. |
| `dropConstraint` / `renameConstraint` | Rewrite the schema (and any implicit covering index that backs a UNIQUE). No row migration. |
| `alterColumn.setNotNull` | Backfill NULLs from the column default if present, else throw `CONSTRAINT`. Fold the default through `foldDefaultToType` so the fill value is converted to the column's declared type, as `addColumn`'s is. On a **PRIMARY KEY** member the backfill moves key VALUES — any key column may be nullable ([Schema § Primary-key nullability](schema.md#columnschema)) — so treat it as a re-key: pre-check the converted rows for two keys converging on one (`CONSTRAINT`) and physically re-key afterwards, exactly as `setCollation` below obliges. Loosening (`setNotNull: false`) on a key column is always metadata-only and must be accepted. |
| `alterColumn.setDataType` | Convert each row and throw `MISMATCH` on loss (narrowing, NaN, overflow) when the physical type changes. Don't hand-roll the decision or the converter: the exported `planRetypeConversion(dataType, oldLogicalType, columnName)` resolves the declared type, returns a `null` converter for an alias retype (nothing to rewrite), and otherwise returns the per-value converter that validates, normalizes, and throws the engine's own `MISMATCH` message — the isolation layer keys its staged-row handling off that status code, so a module that invents its own message/code diverges from it. When the physical type is **unchanged**, no value moves — but the change is schema-only only if the two logical types also *compare* identically. If they do not (`TEXT` ↔ `TIMESPAN`, where `'PT1H'` ≡ `'PT60M'`; `TEXT` ↔ `JSON`, where `'{"a":1}'` ≡ `'{ "a" : 1 }'`; `TEXT` ↔ `DATE`/`TIME`/`DATETIME`, whose comparison ignores the column's collation), the module owes the same obligation as `setCollation` below: re-key / re-sort every structure ordered by the column and re-validate uniqueness under the new comparator, throwing `CONSTRAINT` on a collapse. Skipping it leaves lookups missing rows and duplicates slipping past UNIQUE. Retyping a PRIMARY KEY column is refused by the engine before dispatch. |
| `alterColumn.setDefault` | Schema-only — new inserts pick up the default, existing rows are untouched. |
| `alterColumn.setCollation` | Re-key / re-sort any PK / UNIQUE / index ordered by the column and re-validate uniqueness under the new collation (a set unique under `BINARY` may collide under `NOCASE` → throw `CONSTRAINT`). A module that enforces the PRIMARY KEY *physically* under a fixed table key collation (the store) instead negotiates the PK-column case **honor-iff-consistent**: apply schema-only when the target equals that fixed key collation, else throw `UNSUPPORTED` (sited) — never silently no-op. |

## Verification state in the returned schema

The `TableSchema` an `alterTable` call returns may also say that the stored rows are not known to satisfy a declared constraint: `notNullUnverified: true` on a NOT NULL column, `unverified: true` on a CHECK or foreign key. A module that adds a NOT NULL column over existing rows without filling it (once `delegatesNotNullBackfill` has handed it that decision) returns the column unverified; one that fills the rows or rejects the change needs nothing.

The answer can add doubt but cannot clear it. Between changes the engine's registered record is the authority, and before registering an answer the engine carries that record's state onto it (`carryConstraintVerification`): an item the record holds unverified stays unverified unless this change re-established it — the constraint `addConstraint` added, the column `addColumn` added, a NOT NULL `alterColumn { setNotNull: true }` newly set. Items are matched by name, through the change's own rename. So a module need not keep the state in its own copy of the definition or return it from every call, and returning an item without the field does not make it verified. (Verification state and a maintained table's `derivation` are the only catalog-only state the engine carries for you; everything else the catalog holds is yours to pick up — see [The registered record is the authority](#the-registered-record-is-the-authority) below.) A module that validated such an item says so with `db.schemaManager.setConstraintVerification(…, true)`, which may be called from inside `alterTable`. The engine also marks what an ALTER let past the rows unchecked (a foreign key added with `foreign_keys` off, a constraint restored by an unwind, a retype or recollation): see [Module capabilities § Constraint verification state](module-capabilities.md#constraint-verification-state).

**Ordering a change against a write.** Outside `alterTable`, the state changes through `db.schemaManager.setConstraintVerification`. Call it before the storage write that would break the constraint, inside the same hold of the execution lock: `Database.ingestExternalRowWrite(write)` runs `write` inside one such hold, and calling `setConstraintVerification` from inside `write`, before the write, is supported. An `alterTable` call already runs inside one. The guarantees this ordering buys are in [Module capabilities § Constraint verification state](module-capabilities.md#constraint-verification-state).

## The registered record is the authority

Between structural changes the registered `TableSchema` — the object the engine's catalog holds for the table — is the authority on everything about it. A module that keeps its own copy refreshes that copy whenever the catalog announces a change, so its next `alterTable` answer is built from current state.

This matters because the engine registers an `alterTable` answer **verbatim** apart from the verification state and the `derivation` it carries over (above). An answer built from a copy that has fallen behind therefore overwrites every change the engine made to the catalog without calling the module — a **catalog-only write**. Those are: `ALTER TABLE … SET / ADD / DROP TAGS` on the table, a column, or a named constraint, and `ALTER INDEX … SET TAGS` (see [ALTER § Tags](sql-alter.md)); a foreign key's target rewritten when the table or column it references is renamed; `ANALYZE` statistics; and a `derivation` attached or detached by `ALTER TABLE … SET / DROP MAINTAINED` or attached, without an announcement, by catalog import (the engine keeps this one right whatever the answer says). Overwriting these is not a cosmetic loss: a reverted foreign-key target points at a table or column that no longer exists, so every write to the referring table fails, valid or not.

So: **subscribe, and read the record by name.** Both bundled modules do — `StoreModule` through `ensureSchemaSubscription` / `onEngineSchemaChange`, `MemoryTableModule` through `ensureCatalogSubscription`. Refresh on `table_modified` and on the `materialized_view_added` / `_modified` / `_removed` events, and take the record from `db.schemaManager.getTable(schemaName, objectName)` rather than from the event payload: `materialized_view_removed` carries the *departing* object, which still holds the derivation the detach has just removed.

Not every registration announces, so a refresh is a floor and not a guarantee — mid-statement registrations and the revert paths of a failed `ADD COLUMN` are deliberately silent, because each is followed (or preceded) by a record the module already matches. A module whose own copy can diverge *structurally* from the catalog — holding a different column set, key or index list — is a separate problem that no refresh can paper over; the memory module declines such a record and logs rather than swapping half a table underneath its storage layers.

## No silent divergence

> **Invariant:** [SCH-004](invariants.md#sch-004--a-module-never-silently-no-ops-an-altertable-arm)

The rule binds every arm. The store's PK-column `setCollation` was the canonical violator and now honors it: a divergent PK collation throws a sited `UNSUPPORTED` (a consistent one applies schema-only) instead of silently applying a schema change the fixed-collation key bytes never enforce. See the [recommended pattern](module-capabilities.md#recommended-capability-negotiation-pattern), rule 4.

## `alterPrimaryKey`

The `alterPrimaryKey` variant is dispatched for `ALTER TABLE ... ALTER PRIMARY KEY (...)`. Each entry in `newPkColumns` gives the column `index` (0-based position in the table's column list) and whether the column is `desc`. An empty array means the table reverts to an implicit key.

**Build the returned schema with `rekeySchemaPrimaryKey`.** A table records its key twice: `TableSchema.primaryKeyDefinition` (authoritative — what `table_info`, key extraction and the canonical DDL generator read) and the per-column `ColumnSchema.primaryKey` / `pkOrder` flags (a `CREATE TABLE`-time mirror feeding the planner's uniqueness hints and the `ColumnDef` AST that `RENAME COLUMN` reconstructs). A module that swaps only the definition leaves the mirror naming the retired key. The exported helper — the ALTER PRIMARY KEY sibling of `dropColumn`'s `shiftSchemaIndicesForDrop` — rebuilds both together:

```typescript
import { rekeySchemaPrimaryKey } from '@quereus/quereus';

const updatedSchema = rekeySchemaPrimaryKey(oldSchema, change.newPkColumns);
```

It returns a frozen schema with a frozen `primaryKeyDefinition` (each member carrying its column's `collation`, so a `NOCASE` key column isn't silently re-keyed under `BINARY`) and a frozen **new** column array of **new** `ColumnSchema` objects — the incoming columns are never mutated, which matters because the pre-ALTER schema is handed onward as `oldObject` on the `table_modified` notification and kept by the memory module as its rollback snapshot. It performs no *user-level* validation: the engine's `runAlterPrimaryKey` validates the column list (existence, no duplicates) by name before dispatch, and a module driving the API directly should keep its own pre-checks. A **nullable** member needs no check on either side — key membership does not imply NOT NULL ([Schema § Primary-key nullability](schema.md#columnschema)), so a module must accept a nullable column into a key and key NULL as an ordinary self-equal value. It does assert the two inputs that would produce a self-inconsistent schema instead of a rejected statement — an out-of-range column index and a repeated one — throwing `INTERNAL`, exactly as `shiftSchemaIndicesForDrop` asserts its column index. The per-column `pkDirection` is deliberately left untouched — direction lives in `primaryKeyDefinition.desc`, which is what the DDL generator and every key builder read.

It is the template for the no-silent-divergence rule. Modules that can re-key in place should handle the change directly and return an updated `TableSchema` — both built-in modules do (the memory module re-keys its trees, secondary indexes, and any open transaction's pending layers and pending change events; the store physically re-keys the data store). Modules that **cannot** re-key in place should throw `QuereusError(StatusCode.UNSUPPORTED)` — `runAlterPrimaryKey` catches that specific code and falls back to a generic shadow-table rebuild that copies all rows from the old table into a new table with the updated PK definition, then swaps it in place. Any other thrown error propagates unchanged. Beware what the fallback cannot do: a shadow rebuild copies **committed** rows only, so a module that owns transactional pending state must either re-key it natively or refuse the change with a non-`UNSUPPORTED` error (`BUSY` reads best) while a transaction holds uncommitted writes — an `UNSUPPORTED` refusal is swallowed by the fallback and the pending writes are silently lost.

The engine will also decline to run the fallback at all in four cases, raising a sited error instead (so "throws `UNSUPPORTED`" does not guarantee the statement then succeeds):

- **The module implements no `renameTable`.** The rebuild finishes by renaming the shadow table over the original, and a module that never hears about that rename keeps its rows under the shadow name — the rebuilt table cannot be connected. Refused with `UNSUPPORTED` regardless of transaction state. A module that wants the fallback must implement `renameTable`.
- **The module implements no `createIndex` and the table carries user indexes.** The shadow table is rendered from the live `TableSchema` through the canonical DDL writer, so it declares every constraint the table has, but an index is a separate statement — the rebuild re-creates each user index on the rebuilt table. Without the hook the index would be lost silently, so the statement is refused with `UNSUPPORTED` up front rather than after the original table is gone. (A UNIQUE constraint's implicit covering structure does not count: it re-materializes from the constraint itself.)
- **An explicit (`BEGIN`-opened) transaction is in progress.** The rebuild's `DROP` + `RENAME` survives `ROLLBACK`, so its row copy has to commit first, and inside a transaction that commit would commit the user's earlier writes behind their back. Refused with `ERROR` (not `BUSY` — retrying inside the same transaction can never succeed). This is the engine's backstop for *any* module; it does not remove a module's own obligation to refuse with `BUSY` when it holds uncommitted writes, since that refusal has to happen even when the module's own `alterTable` is present.
- **An `apply schema` would do anything besides the rebuild.** The rebuild's commit would commit the apply's earlier steps, and the rebuild could not be rolled back with a later one. A rebuild runs in an apply only when the plan has one step, no seed rows will be applied, and no registered module defines `endSchemaBatch`. That last condition covers every module, not just the table's owner, so **defining `endSchemaBatch` refuses every rebuild an apply would run, in any database your module is registered in**. Refused with `ERROR`; a direct `ALTER PRIMARY KEY` in autocommit is unaffected. See [Undo Plan § A primary-key rebuild](schema-undo-plan.md#a-primary-key-rebuild).

None of these checks run before your `alterTable` — all sit between it and the rebuild, so a module raising `UNSUPPORTED` (which by contract has mutated nothing) still sees the catalog, the table and the transaction left untouched by the refusal.

Two commits reach your connections during a rebuild: one carrying the copied rows, before the `DROP`, and one at the statement's end with nothing staged. Do not fail a commit that has no work in it: the statement would report an error after the key changed, and no `alter` event would be delivered. If `renameTable` throws, the original table is already gone, so the rows stay in the shadow table, which the error names along with the statement that restores it ([SQL § ALTER PRIMARY KEY](sql-alter.md)).

## `alterTags`: metadata-tag edits

`alter table … set / add / drop tags`, on the table, a column or a named constraint, is not an `alterTable` arm. It reaches a module through a separate optional hook, and presence is the opt-in:

```typescript
export type TagChangeTarget =
	| { kind: 'table' }
	| { kind: 'column'; columnName: string }
	| { kind: 'constraint'; constraintName: string };

export type TagEdit =
	| { readonly mode: 'replace' | 'merge'; readonly tags: Readonly<Record<string, SqlValue>> }
	| { readonly mode: 'drop'; readonly keys: readonly string[] };

export type TagChangeInfo = { readonly target: TagChangeTarget; readonly ddl?: string } & TagEdit;

VirtualTableModule.alterTags?(db, schemaName, tableName, change: TagChangeInfo): Promise<TableSchema>
```

A module without the hook owes nothing: the statement edits the engine's catalog and fires `table_modified`. Implement the hook if the module keeps its own durable copy of the table definition, or gives some tag keys a storage meaning and so has to refuse some edits. A `table_modified` listener can do neither: the notifier catches and logs a listener's throw, listeners are synchronous while a durable write is async, and a listener cannot tell a user's tag edit from the module's own schema re-publish. The generic store stays on its listener, because it has no key it must refuse.

`mode` is `replace` for SET, `merge` for ADD and `drop` for DROP. `change` carries what the user wrote, not the resulting set, so compute the result against your own stored view, which may hold keys the engine's view does not. `target` names the column or constraint in its stored spelling, so `alter column V …` on column `v` arrives as `v`. Tag keys are verbatim, because they are case-sensitive. A `null` value in `tags` is a stored value, distinct from a drop.

**When the engine calls.** First it runs every check the catalog-only path runs, against the live table, so an unknown column or constraint, an ambiguous constraint name and a DROP of an absent key all fail with no call to you. Then it awaits the hook. Then it registers your answer, fires `table_modified` and announces the statement. These never reach the hook:

- an empty `add tags ()` or `drop tags ()`, which changes nothing (`set tags ()` is a real clear, and does call);
- a reserved `quereus.*` key on SET or ADD that fails validation at plan-build (a DROP of a reserved key is legal, and does call);
- a materialized view, which `ALTER TABLE` refuses before dispatch;
- `alter index`, `alter view` and `alter materialized view … set tags`, which stay catalog-only.

**What the hook owes.**

- **Apply or throw.** Never accept the call and leave the edit unapplied ([SCH-004](invariants.md#sch-004--a-module-never-silently-no-ops-an-altertable-arm)). The engine cannot detect this, because your result may legitimately differ from what it would compute.
- **Be atomic.** A throw reaches the user unchanged, with the catalog untouched and no `table_modified` and no event. Undoing anything you wrote before throwing is your duty.
- **Change only tags.** The engine registers the returned schema verbatim and does not check it. On the `apply schema` path the restore check is the backstop. That same verbatim registration is why every `alterTable` answer — this hook's included — must start from the registered record ([above](#the-registered-record-is-the-authority)).
- **Accept a restoring edit you accepted before.** `apply schema` runs the differ's tag drift as ordinary `SET TAGS`, so the hook is called in `replace` mode inside your schema batch, and an unwind's restoring `SET TAGS` calls it too. See [Restoring a failed apply](schema-undo-plan.md#restoring-a-failed-apply).

You need not carry `ANALYZE` statistics or the generated-column graph in your answer. The engine keeps the live statistics when the return omits them, since a tag edit moves no value, and re-derives the graph as it does for ADD COLUMN.

The hook falls under your `ddlTransactionality` declaration: on a non-transactional module a tag edit escapes `rollback`, like every other ALTER arm, and `ddl_transaction_policy = strict` refuses it inside an explicit transaction before dispatch.

**Announcing.** Tag statements on a module without the hook report nothing, but a call to the hook announces, because tags a module opted into may change storage behavior that a replicating peer must replay. A module with its own emitter emits iff `change.ddl` is set, using the exported `tagChangeEventShape(change)`: `alter`/`column` with `columnName` for a column target, `alter`/`table` otherwise. The engine announces the same shape for a module with no emitter.

`IsolationModule` assigns `alterTags` only when its underlying has it. The forward touches no overlay, since a tag edit moves no row. The programmatic `SchemaManager.set*Tags` / `merge*Tags` / `drop*Tags` are synchronous and bypass the hook.

## `whenSchemaPersisted`: saving a schema change before the statement returns

```typescript
VirtualTableModule.whenSchemaPersisted?(): Promise<void>
```

Many schema changes, views and tags among them, reach a module only as `SchemaChangeNotifier` events. A listener is synchronous, so a module that saves its catalog from one can only start the write. Implement this hook to have the statement wait for it. Return a promise that resolves once every change announced so far is durable, and rejects if saving one failed.

**When the engine calls.** On every registered module, at the end of each statement that announced a schema change: after its implicit transaction has finished, and before the execution mutex is released. `exec` with several statements, and `apply schema`, call once at the end. `Database.close()` always calls. A statement that announced no change never does.

**What you owe.**

- **Never run a statement on the database from the work the promise waits for.** The caller holds the execution mutex, so that deadlocks.
- **Report a failure once, and say that the change is in effect.** The engine rejects the statement with your error but undoes nothing, because the transaction has committed. The next call is about later changes.
- **A wrapper module must forward the hook**, or the statement returns before the wrapped module has saved.

A definition you could never save should be refused before it takes effect, with `assertCatalogObjectPersistable`. See [view-persistence.md](view-persistence.md) for how the store uses both.
