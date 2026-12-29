---
description: An insert whose select, or whose "on conflict do update" part, looks up other rows of the table being written also sees rows the same statement has just written, so values come out wrong without an error.
architecture: docs/runtime-dml.md#scans-opened-after-the-first-write
files:
  - packages/quereus/src/runtime/emit/dml-read-phase.ts   # what update and delete do
  - packages/quereus/src/runtime/emit/insert.ts
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `runInsert`, `executeUpsertUpdate`
  - docs/runtime-dml.md   # lists both cases as not covered
  - docs/sql-dml.md   # "Reads before writes" in 2.3
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Both cases are documented as not covered, and a fix has to hold the inserted rows in memory and keep column defaults that count rows one by one working, so a maintainer may accept the documented limit.
---
# Inserts read their own writes

Update and delete now compute every row from the data as it was before the statement. Insert does not. Both runs below are on memory tables.

**The source of `insert … select`**

```sql
create table t (id integer primary key, w integer, pos integer);
insert into t values (1, 2, 10), (2, 1, 20);
insert into t select t.id + 10, 0, (select count(*) from t b where b.id > t.id) from t;
-- today: rows 11 and 12 both get 1
-- expected: 11 gets 1, 12 gets 0 (no row had an id above 2 before the statement)
```

**The `set` of `on conflict do update`** (its `where` was not run, but is evaluated at the same point)

```sql
-- same table and first two rows
insert into t values (1, 0, 0), (2, 0, 0)
  on conflict (id) do update set pos = (select b.pos from t b where b.id = t.w);
-- today: 20, 20
-- expected: 20, 10
```

# Expected

A subquery in either place reads the data as it was before the statement. Earlier statements of the same transaction stay visible.

# What makes it harder than update and delete

- Column defaults run row by row and may use `mutation_ordinal()`. A default that reads the target, such as `coalesce((select max(id) from t), 0) + 1`, may rely on seeing the rows inserted before it. Whether it may is part of the design.
- The upsert values are computed inside the executor after the conflict is found, so reading the source ahead does not help. A second conflict with a row this statement wrote must still see that row as the current one.
- Stores without `scanSnapshotIsolation` are affected as well by reading the code: an insert never reads ahead on any module. Not run.

A read view fixed at the start of the statement would cover both cases, and subqueries in `returning` if wanted.
