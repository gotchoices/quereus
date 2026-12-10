description: Metadata tags added to a table after it was created are silently thrown away by the next structural change to that table, so labels a user attached to a table or its columns disappear the moment a column is added, dropped or renamed.
architecture: docs/sql-alter.md#27-alter-table-statement
files:
  - packages/quereus/src/runtime/emit/alter-table.ts                     # carryOntoAlterResult (~l.87) — the one seam; carries constraint-verification state from the live catalog onto the module's returned schema but not tags
  - packages/quereus/src/vtab/memory/layer/manager.ts                    # renameColumn (~l.2144) and its siblings return `{...this.tableSchema, …}` — the module's own cached copy, stale for any catalog-only tag write
  - packages/quereus/src/vtab/memory/module.ts                           # alterTable dispatch (~l.1390-1425): every arm goes through the manager
  - packages/quereus/src/schema/schema-manager.ts                        # the catalog-only tag setters the differ and the imperative verbs use
  - docs/sql-alter.md                                                    # § tag verbs: "Catalog-only by default" is the premise that makes this reachable
  - docs/module-authoring-schema-changes.md                              # the alterTable / alterTags contract this has to settle
repro: verified
----

# Any ALTER TABLE reverts tags written after the table was created

## What is wrong

A metadata tag written *after* a table was created is reverted by the next `ALTER TABLE` that reaches the owning module. Table-level tags, every column's tags, and named-constraint tags all go, whether or not the ALTER has anything to do with them. Tags written *inline in the CREATE* survive.

Observed on the memory backend, default options, against current source:

```sql
create table t (id integer primary key, v integer not null default 0);
alter table t set tags (owner = 'tbl');
alter table t alter column v set tags (owner = 'col');
-- schema() → tags {"owner":"tbl"};  table_info('t') → v: {"owner":"col"}

alter table t add column z integer null;
-- schema() → tags null;  table_info('t') → v: null      ← both silently gone
```

The same loss on `drop column`, on `rename column` (the renamed column's own tags survive; the table's and every *other* column's do not), and on `rename constraint` (that constraint's tags go). No error, no warning.

```sql
create table t (id integer primary key, v integer null, other integer null);
alter table t alter column other set tags (owner = 'me');
alter table t set tags (owner = 'tbl');
alter table t rename column v to w;
-- table tags → null;  other's tags → null
```

Contrast, same verb, tags authored in the CREATE:

```sql
create table t (id integer primary key, v integer null, constraint ck check (v>0) with tags ("quereus.id"='K'));
alter table t rename constraint ck to ck2;
-- ck2 keeps {"quereus.id":"K"}
```

## Root cause

One site: **`carryOntoAlterResult`** (`packages/quereus/src/runtime/emit/alter-table.ts:87`).

Tag writes are **catalog-only** by design — `docs/sql-alter.md` states it outright: "Tags touch no stored row and no physical layout, so none of these round-trips through the module's `alterTable`". So a module's own cached `tableSchema` never learns about them. Every `alterTable` arm then builds its result by spreading that cached copy (`packages/quereus/src/vtab/memory/layer/manager.ts:2144`: `{ ...this.tableSchema, columns, … }`), and the engine installs the returned schema as the new catalog entry. `carryOntoAlterResult` is the existing seam for exactly this problem — live catalog state the module does not know about — but it currently carries only constraint-verification state (`carryConstraintVerification`). Tags are a second instance of the same class and are not carried, so the stale copy wins and the tag write is reverted.

That also explains the two survivors. The renamed column's tags survive because the engine hands the module a `ColumnDef` built from the **live** column (`columnSchemaToColumnDef(existingCol, newName)`); inline-in-CREATE tags survive because the module's cached definition genuinely has them.

## Why it matters now

Two user-visible consequences, one of them new:

- **Free-form tags**: any label a user attaches with `ALTER … SET TAGS` / `ADD TAGS` is lost by the next structural ALTER on that table. Pre-existing, silent.
- **`quereus.id` rename hints**: as of `bug-id-tag-added-to-existing-table-never-stored`, the declarative differ stores a declared `quereus.id` on an existing object with a `SET TAGS` (previously it stored nothing). That stored id is now subject to this defect. Measured: a declaration that renames a table **and** one of its columns by id emits `ALTER TABLE t RENAME TO t2` + `ALTER TABLE t2 RENAME COLUMN v TO w`, and the `RENAME COLUMN` reverts the table's stored id — so `diff schema` straight after `apply schema` is not empty (it re-emits `ALTER TABLE t2 SET TAGS ("quereus.id" = 'T')`), and a rename declared by that id before the next apply pairs nothing and plans a drop + create. `apply schema` does self-heal on the following apply; the window is the hazard.

## What needs settling

- **The carry set.** Table tags, per-column tags, per-named-constraint tags — carried from the live catalog onto the returned schema, keyed so a column the arm renamed or dropped is handled correctly (the renamed column already carries its own; a dropped column's entry must go; an added column's declared tags must not be overwritten by a stale absence).
- **Who owns tags across `alterTable`.** Alternative to carrying at the seam: have the arms read the live catalog instead of their cached copy, or push tag writes into the module. Both are larger and spread across modules; the seam already exists for this exact purpose, which argues for fixing it there. Weigh and decide.
- **The `alterTags` hook.** A module that implements the optional `alterTags` hook does learn about tag writes, so its cached copy may be current; the fix must not clobber a module that is already right.
- **Other backends.** Verify on `packages/quereus-store` (its catalog recovers tag changes by subscribing to `table_modified`, which is a different path from the module's cached schema) and through `packages/quereus-isolation` (the wrapper forwards `alterTable` to its underlying module). The repro above is memory-only so far.
- **Scope of the class.** `alterPrimaryKey`, `addConstraint`, `dropConstraint`, `alterColumn` all route through the same dispatch and were not individually measured; assume the whole arm set until checked.

## Tests the fix should carry

One reproduction at the lowest layer that shows it — a tag written after create surviving one `alterTable` arm — plus the generalized form if the carry set is implemented at the seam: for each `alterTable` arm, a table carrying table / column / constraint tags written after create comes out of the arm with those tags intact. That generalized test is the point: it pins the whole class at the one seam rather than one arm at a time.
