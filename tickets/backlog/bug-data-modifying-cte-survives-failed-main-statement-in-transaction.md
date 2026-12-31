description: Inside an open transaction, a statement that fails can leave part of its changes in place, so a later commit stores half of it. It happens when a "with" clause writes and the main statement then fails, or when computing the rows a write returns fails. The statement should apply completely or not at all, as it does outside a transaction.
files:
  - packages/quereus/src/runtime/emit/sequence.ts            # `emitSequence`: runs each side-effect child to completion, then the main child, with no savepoint spanning them
  - packages/quereus/src/planner/nodes/sequence-node.ts      # `SequenceNode`: the plan shape for a `with` clause whose data-modifying member is not referenced
  - packages/quereus/src/runtime/emit/dml-executor.ts        # `runWithStatementSavepoints`: each executor's own statement savepoint, released when that executor finishes
  - packages/quereus/src/core/statement.ts, packages/quereus/src/core/database.ts   # the two statement runners, where `_openWorkLimitSavepoint` already spans a whole statement
  - docs/runtime-dml.md                                      # § Statement-Level Atomicity
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Writing an insert in a "with" clause and then not reading its result is rare, and outside a transaction the statement is already undone as a whole; a fix has to cover a main statement whose rows are pulled lazily after the node returns, so it is not a one-line savepoint.
----

# A data-modifying `with` member the main statement does not read is not undone when the main statement fails

Found while researching `bug-view-write-fan-out-is-not-atomic-inside-a-transaction`, which fixes the same symptom for writes through views. This is the other place where one SQL statement runs two independent write executors.

## What goes wrong

When a `with` clause contains a data-modifying member (`insert … returning`, and likewise update or delete) and the main statement never references it, the member still runs, before the main statement. If the main statement then fails, the member's rows stay written. In autocommit the failed statement's implicit transaction is rolled back, so nothing is visible. Inside `begin … commit` the member's rows stay in the transaction and the commit stores them, although the statement reported an error.

When the main statement does reference the member, the statement is undone as a whole.

## Reproduction (memory module, run 2026-12-09 on `main` at 18e23e4c9)

```sql
create table a (id integer primary key);
create table b (id integer primary key check (id < 2));
create table c (id integer primary key);
create table d (id integer primary key, cid integer references c(id));
insert into b values (1);
insert into c values (1);
insert into d values (1, 1);

begin;
insert into a values (100);
with m as (insert into a values (1), (2) returning id) insert into b values (5);
-- error: CHECK constraint failed: _check_id (id < 2)
commit;
select * from a order by id;
-- observed: [{"id":1},{"id":2},{"id":100}]
-- expected: [{"id":100}]
```

Same setup, same transaction shape, other main statements:

- `with m as (insert into a values (1), (2) returning id) update b set id = 9 where id = 1;` — error `CHECK constraint failed: _check_id (id < 2)`; after commit `a` holds 1, 2, 100.
- `with m as (insert into a values (1), (2) returning id) delete from c where id = 1;` — error `FOREIGN KEY constraint failed: DELETE on 'c' violates RESTRICT from 'd'`; after commit `a` holds 1, 2, 100.
- Control, member referenced: `with m as (insert into a values (1), (2) returning id) insert into b select id + 4 from m;` — same check error; after commit `a` holds only 100.
- Control, autocommit: the first statement without `begin` leaves `a` empty.

## Expected

A statement is atomic: when it raises, none of its writes remain, whether it runs in autocommit, inside an explicit transaction or inside a user savepoint. Earlier statements of the same transaction keep their work (row 100 above).

## Notes

- Each write executor opens and releases its own statement savepoint; the node that sequences the `with` member and the main statement opens none, so the member's savepoint is already released when the main statement starts. The referenced case is atomic because the member is then pulled from inside the main executor's savepoint.
- The sequencing node returns the main statement's result without draining it, so that a main `select` still streams. A savepoint around the node's `run` would be released before a lazily pulled main statement has done its writes. That is why the view-write ticket's wrapper does not carry over as is.
- Not checked: a `with` member that is an update or delete (only insert was run), more than one unreferenced member, and whether a main `select` that fails mid-stream leaves the member's rows.

## Second case: an error in `returning`

Found while reviewing `feat-work-limit-counts-engine-issued-statements`; run 2026-12-31 on the memory module. Same cause: the savepoint belongs to the write executor, not to the statement.

```sql
create table d (id integer primary key);
begin;
insert into d select value from generate_series(1, 20) returning boom(id);   -- boom: a registered function that throws for 5
-- error: Function boom failed
select count(*) from d;   -- observed: 5, expected: 0
```

The error is raised after the executor yielded the row, so the executor is closed with `return()`. It cannot tell that from a consumer that stopped reading, where keeping the rows is right (docs/runtime-dml.md § Statement-Level Atomicity), so it releases its savepoint. In autocommit the statement is undone. Only `insert` was run; `update` and `delete` share the code.

## A savepoint that spans the statement now exists

Under a work limit, both statement runners open one savepoint around a writing statement, lazily pulled rows included, and roll it back when the limit was passed (`Database._openWorkLimitSavepoint`). Sweeping every limit over both shapes above leaves no rows. A fix here could open that savepoint for every writing statement in an explicit transaction and also roll it back on any error except the one that `or fail` lets keep rows. What it costs per statement without a limit was not measured.
