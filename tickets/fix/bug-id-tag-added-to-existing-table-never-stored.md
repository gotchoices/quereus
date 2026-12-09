description: Adding a stable id tag to a table that already exists, by re-applying the declared schema, silently stores nothing, so a later rename that relies on that id drops the table and creates an empty one, losing its rows without an error.
architecture: docs/schema-rename-detection.md#tag-drift-detection
files:
  - packages/quereus/src/schema/schema-differ.ts   # RENAME_HINT_KEYS / tagsForDriftCompare / tagsDrifted (~3112–3142); resolveRenames reads the stored quereus.id
  - docs/schema-rename-detection.md                # § Tag-drift detection states the exclusion
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: A host that tags tables with `quereus.id` from the start never hits this, and an explicit `alter table … set tags` works around it, so a maintainer may defer it; storing the id on drift also means deciding whether a changed id on an existing table is a legitimate edit or an error.
----

# An id tag added by re-declaring is never stored

Filed from the lamina board (found by the review of lamina's `sql-reopen-model-foreign-keys`, a randomized declarative-schema property test).

The declarative differ leaves both rename hints, `quereus.id` and `quereus.previous_name`, out of tag-drift comparison (`RENAME_HINT_KEYS`, `tagsForDriftCompare`), so that a declaration carrying only a hint does not produce a `SET TAGS` after its rename. A side effect: when the only change to an existing table is a newly declared `quereus.id`, the differ sees no drift and the id is never stored. The next declaration that renames the table and relies on that id finds no table carrying it, and the plan becomes `drop table` plus `create table`.

## Reproduction (published `@quereus/quereus` 5.5.0, memory backend)

```sql
declare schema main { table t1 { id integer primary key, v integer null } } apply schema main;
insert into t1 values (1, 10);
declare schema main { table t1 { id integer primary key, v integer null } with tags ("quereus.id" = 'T1') } apply schema main;
-- select name, tags from schema() where name = 't1'  →  tags: null
declare schema main { table t5 { id integer primary key, v integer null } with tags ("quereus.id" = 'T1') } apply schema main;
-- succeeds; select * from t5 returns no rows
```

The row is lost and nothing reports it. On lamina's storage module the same steps lose the row the same way. When another table holds a foreign key to `t1`, the drop is refused instead (`FOREIGN KEY constraint failed: cannot drop table 't1' …`) and the apply fails.

An explicit `alter table t1 set tags ("quereus.id" = 'T1')` between the first and last declarations stores the id, and the rename then keeps the row.

## Expected

A `quereus.id` declared on an existing table that does not carry it (or carries a different one) is stored by the apply, so a later declaration can rename the table by that id. Only `quereus.previous_name` is a one-shot hint whose presence or absence should not churn a `SET TAGS`; `quereus.id` is meant to stay the same across renames, so comparing it would not cause the churn the exclusion was added to avoid. That observation is a starting point for whoever designs the fix, not a decision.
