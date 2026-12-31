description: When a change that redefined or refreshed a derived table is rolled back, the old rows return but the engine now believes a column has no empty values when it does, so a query looking for the empty ones finds nothing.
architecture: docs/materialized-views.md#declared-and-verified-not-null
files:
  - packages/quereus/src/core/database-materialized-views.ts               # markStaleIfUndone, finderAfterUndo
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts         # attachMaintainedDerivation, notNullsInDoubtAfterDetach, adoptShapeFacts
  - packages/quereus/src/runtime/emit/materialized-view.ts                 # refresh, the other caller of _markStaleIfUndone
  - packages/quereus/test/maintained-table-declared-nullability.spec.ts
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a storage module that lets NULL into a NOT NULL column, plus an attach or refresh whose transaction is undone; a refresh repairs the table as long as it has not been detached.
----
# An undone attach or refresh forgets which NOT NULLs are in doubt

A maintained table (a table whose rows are derived from a query, its body) may hold NULL in a column it declares NOT NULL when the body does not verify that NOT NULL. `TableDerivation.unverifiedNotNull` lists those columns, and reads treat them as nullable. An attach (`alter table … set maintained as`) or a refresh replaces the list with what the new or re-planned body verifies. That is catalog state, so when the transaction is undone the old rows come back and the new list stays. The undo action (`MaterializedViewManager.markStaleIfUndone`) marks the table stale but does not bring the doubt back, and reads of a stale table still trust its verified columns.

## Observed

`src` has an unverified NOT NULL on `v`; `m` is maintained from it and holds `(2, null)`; `good.v` is a verified NOT NULL. In each case `select * from m` afterwards shows `(2, null)`, `select id from m where v is null` returns nothing, and `table_info('m')` reports `v` verified:

- `begin; alter table m set maintained as select id, v from good; rollback`
- the same attach in autocommit, when an assertion fails its commit
- `m` is stale because `src` was dropped and recreated with a verified `v`; then `begin; refresh materialized view m; rollback`
- `begin; alter table m set maintained as select id, v from good; alter table m drop maintained; rollback`. Here `m` ends as an ordinary table, so no refresh repairs it.

Detaching after any of the first three also gives an ordinary table that trusts the column permanently, because `notNullsInDoubtAfterDetach` scans only the listed columns.

## Expected

After an attach or refresh is undone, every column that could hold a NULL before it is unverified again, whether the table is still maintained or has been detached since. This includes a `rollback to savepoint`, a rename in the same transaction, and a re-attach that moved the column to another position. A committed attach or refresh to a verifying body should still end with the column verified.

## Class

The rule to establish: verification gained inside a transaction does not outlive that transaction's undo. A detach already follows it, by marking without a scan inside an explicit transaction. The column mark (`ColumnSchema.notNullUnverified`) survives a detach and a reshape, and the store saves it.
