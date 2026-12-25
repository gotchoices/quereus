---
description: With the store module, a declared text key without a collation ignores letter case after the first `apply schema` and distinguishes it after the second one. The table is re-keyed without a word, lookups in another letter case stop finding rows, and near-duplicates are accepted.
architecture: docs/schema-declarative.md
files:
  - packages/quereus/src/schema/schema-differ.ts   # `computeSchemaDiff` 561, `declaredColumnCollation` 1613, `declaredIndexCanonicalBody` 1681, `extractDeclaredCollation` 3353, `computeColumnAttributeChange` 3442 (the comparison at 3501)
  - packages/quereus/src/runtime/emit/schema-declarative.ts   # the two calls: `diff schema` 238, `apply schema` 377
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `normalizeBackingShape`, which already asks the module
  - packages/quereus/src/schema/create-normalization.ts   # new: the shared question to the module
  - packages/quereus-store/src/common/store-module.ts   # `normalizeCreateSchema` 352
  - packages/quereus-store/src/common/store-module-schema-rewrite.ts   # `reconcilePkCollations` 41
  - packages/quereus-store/test/apply-schema-key-collation.spec.ts   # new
  - docs/schema-declarative.md
  - docs/schema.md
  - docs/module-authoring.md
  - docs/store-catalog-persistence.md
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

With the store module and default settings:

```sql
declare schema main { table parts { code text primary key, v text } }
apply schema main;
insert into parts values ('abc', 'x');
select v from parts where code = 'ABC';   -- x
apply schema main;                        -- the same declaration
select v from parts where code = 'ABC';   -- nothing
insert into parts values ('ABC', 'y');    -- accepted; refused before the second apply
```

A program that applies its schema at every start therefore changes its keys on the second start.

# Why

A text key column with no `collate` gets its collation from the module when the table is created: `StoreModule.normalizeCreateSchema` gives it the table's key collation, `NOCASE` by default. The schema differ does not know this. `extractDeclaredCollation` fills the missing `collate` from the session's `default_collation` (`BINARY`), sees a difference from the live column and plans `alter column code set collate BINARY`. The apply then re-keys the table and rebuilds its indexes. Later applies plan nothing, so the change stays.

Text members of a composite key and of the implicit all-columns key are affected as well. A key with its own `collate` is not, and neither is a table `using store(collation = 'BINARY')`.

# Expected

Applying the same declaration again plans nothing, in the same session and after a reopen, and the key keeps the collation it was created with.

# Direction

The differ asks the module what it would make of the declared columns, with the same hook the create uses. That code already exists inside `normalizeBackingShape` for materialized views: move it to a function of its own (`normalizeColumnsForCreate`) and call it from both places. `computeSchemaDiff` takes it as an optional argument, so a caller without a live database is unchanged, and `diff schema` and `apply schema` pass it. Work out each declared column's collation once per table, and use that one answer for the column comparison and for the index comparison, since an index that names no collation inherits its column's.

A missing `collate` matches a live column that holds **either** the session default **or** the module's default. Only a live column that holds neither is moved, to the module's default, as a fresh create would give.

**Databases that have already switched stay as they are.** The catalog does not record whether a collation was declared, so a switched key looks the same as one declared `collate binary`. Switching back re-keys the table, and fails when two keys now differ only in letter case, which would stop a program that applies its schema at start. A person switches back by declaring `collate nocase`.

No stored format changes, and no query over the same stored rows answers differently, so `BUILTIN_SEMANTICS_EDITION` stays. An older version that opens a database written by the new one still makes the switch at its next apply.

# Edge cases

- An index on a `materialized view` item has no declared columns: take the live columns' collations. Today it is compared as `BINARY` and rebuilt at every apply.
- A column added later gets the session default from `add column`, even when it joins the key. Leave it alone.
- A renamed column is compared with its live column under the old name.
- Removing a declared `collate nocase` from such a key plans nothing. To get `BINARY`, declare it.
- Removing a declared `collate rtrim` moves the key to `NOCASE`, as a fresh create would give. The apply fails, and keeps the rows, when two keys then collide.
- A module without the hook, such as the memory module, behaves as today.

# Tests

- New store spec, on the bare and on the isolated store: the second apply plans nothing and the lookup still finds the row; a composite key and an all-columns key; an index that inherits the collation; a table with a `collation` argument; an index on a materialized view; a column added later; a key that has already switched (left alone; switched back by declaring `nocase`; refused, with the rows kept, on a collision).
- On the bare store: the apply after a reopen.
- `mv-backing-normalize-shape.spec.ts` covers the moved code unchanged.
