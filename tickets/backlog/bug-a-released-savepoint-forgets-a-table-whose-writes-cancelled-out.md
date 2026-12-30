---
description: If rows are added and removed again inside a savepoint, releasing the savepoint makes the database forget that the table was touched. A row count taken in between can then be kept as if it were the real one.
architecture: docs/progressive-optimizer.md
files:
  - packages/quereus/src/core/database-transaction.ts   # `mergeLayerInto`, `getChangedRowCounts`, `hasChangeLogEntry`
  - packages/quereus/test/incremental/transaction-merge.spec.ts
difficulty: easy
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: The rows themselves are right; from reading, the effect is a wrong row estimate for the query planner until the table is counted again.
---

# What happens

The transaction's change log keeps an entry for every table the transaction wrote, even when the writes cancelled out. `getChangedRowCounts` and `hasChangeLogEntry` document this, and so do `docs/progressive-optimizer.md` and `docs/mv-backing-host.md` (gate 5 of "Adopt on create"). Releasing a savepoint loses such an entry.

```sql
create table t (id integer primary key, v integer);
begin;
savepoint s;
insert into t values (1, 1);
delete from t;
-- hasChangeLogEntry('main.t') is true, and getChangedRowCounts() holds main.t → 0
release s;
-- hasChangeLogEntry('main.t') is false, and getChangedRowCounts() is empty
commit;
```

This was run on 2026-12-29. The merge of the released layer copies records one by one, so a table with no records left is not carried over to the parent.

# Effect

Both effects are from reading and were not run.

- A row count that a query observed between the insert and the delete is held until commit and dropped for tables the transaction wrote. With the entry gone it is recorded, although it counted rows that no longer exist. Running a count between the two statements and reading the recorded count after the commit would confirm it.
- The check that decides whether stored rows of a maintained table can be adopted asks the same question. The rows are the same as before the transaction, so no wrong result is known there.

# Expected

After a release, the parent layer has an entry for every table the released layer has one for.
