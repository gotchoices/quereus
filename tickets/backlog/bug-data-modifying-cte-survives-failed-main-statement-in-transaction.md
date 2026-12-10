description: A statement whose "with" clause contains an insert, update or delete that the main statement does not read from can fail in its main part inside an open transaction and still leave the "with" clause's changes in place, so a later commit stores half of the statement; the statement should apply completely or not at all, as it does outside a transaction.
files:
  - packages/quereus/src/runtime/emit/sequence.ts            # `emitSequence`: runs each side-effect child to completion, then the main child, with no savepoint spanning them
  - packages/quereus/src/planner/nodes/sequence-node.ts      # `SequenceNode`: the plan shape for a `with` clause whose data-modifying member is not referenced
  - packages/quereus/src/runtime/emit/dml-executor.ts        # `runWithStatementSavepoints`: each executor's own statement savepoint, released when that executor finishes
  - docs/runtime-dml.md                                      # § Statement-Level Atomicity
repro: verified
severity: wrong-result
likelihood: contrived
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
