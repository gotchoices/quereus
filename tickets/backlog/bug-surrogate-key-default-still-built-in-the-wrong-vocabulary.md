description: A storage table whose non-null column gets its value from a formula written in the logical table's own column names still cannot be written by certain spellings of insert and update — they are refused while being planned, with a message about a column that does not exist.
architecture: docs/lens-default-mapper.md#insert
files:
  - packages/quereus/src/planner/building/constraint-builder.ts  # buildNotNullDefaults (~290) — registers `new.<col>` for the member base table's own columns only; the REPLACE gate at ~296 narrows the class but does not close it
  - packages/quereus/src/planner/building/insert.ts  # ~230 the row-expansion default build — the second path with the same base-table-only vocabulary
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildKeyDefault (~1536) builds the same column's default in the envelope's LOGICAL-name scope — the other vocabulary
  - packages/quereus/src/schema/table.ts  # ColumnSchema — nothing records which vocabulary a column's default was authored in
  - packages/quereus/test/lens-put-fanout.spec.ts  # ~1546 setupLogicalNameDefault — the fixture that reproduces it
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Hitting it needs someone to write directly to a storage member rather than through the logical table, and then to use `or replace` or to have declared `on conflict replace` on the hidden key column — so a maintainer could reasonably rule the remaining spellings too rare to pay for a schema-level fix, and settle for a clearer error message naming the logical table instead.
----

# A hidden-key default authored in logical column names is still built in base-table names

## What is wrong

A logical table can be stored split across several storage tables under a hidden key column whose value comes from that column's declared `default`. That default is evaluated once per row by the write fan-out, against a scope holding the **logical** table's columns — so it is necessarily written in logical column names (`new.<logicalColumn>`), and `docs/lens-default-mapper.md` § INSERT now says so explicitly.

Two other planner paths build that same column's default against the **storage** table's own columns instead: `buildNotNullDefaults` (`constraint-builder.ts`) and the INSERT row-expansion build (`insert.ts` ~230). When the default names a logical column the storage table does not carry, those builds fail at plan time with `new.<col> isn't a column` and take the whole statement with them.

`not-null-default-built-only-where-replace-can-substitute` (landed as `ticket(implement): not-null-default-built-only-where-replace-can-substitute`) narrowed this by building a non-null column's default only when the statement could actually substitute it. That removed the failure for the common spellings, but every spelling the gate still admits fails exactly as before.

## What still fails

Measured on the current tree with the fixture from `test/lens-put-fanout.spec.ts` (`setupLogicalNameDefault`): anchor `Profile_core(rid, uid)` plus optional `Profile_bio(prid, bio)` behind logical `Profile { userId, bio }`, where `rid`'s default is `(select h.rid from Users_core h where h.uid = new.userId)`.

With `rid` declared `not null primary key default (…)` — the shipped fixture:

| statement | result |
| --- | --- |
| `insert into x.Profile (userId, bio) values (1, 'a-bio')` | ok |
| `update x.Profile set userId = 2 where userId = 1` | ok |
| `update main.Profile_core set uid = 3 where uid = 2` | ok |
| `insert into main.Profile_core (rid, uid) values (903, 5)` | ok |
| `insert or replace into main.Profile_core (rid, uid) values (904, 6)` | **`new.userId isn't a column`** |

The failing statement supplies every column, so the default is not needed for it at all.

With the one-word change `rid integer not null on conflict replace primary key default (…)`, the gate admits every statement again and the storage table is unwritable by any direct write, which is the originally reported bug unfixed for that declaration:

| statement | result |
| --- | --- |
| `insert into x.Profile (userId, bio) values (1, 'a-bio')` | ok (the fan-out's envelope scope) |
| `update x.Profile set userId = 2 where userId = 1` | ok (the fan-out forces ABORT, so the gate skips) |
| `update main.Profile_core set uid = 3 where uid = 2` | **`new.userId isn't a column`** |
| `insert into main.Profile_core (rid, uid) values (903, 5)` | **`new.userId isn't a column`** |
| `insert or replace into main.Profile_core (rid, uid) values (904, 6)` | **`new.userId isn't a column`** |

A default with no column reference at all resolves in both vocabularies and is unaffected; the failure needs a column-referencing default.

## Expected behaviour

Two things, and the first matters more than the second.

**One vocabulary per default, decided once.** Nothing in the schema records which vocabulary a column's default was authored in, so each build path guesses from its own position and two of the three guess differently. Whatever shape the fix takes, the engine should know — from the declaration, not from where the build happens to be standing — that this column's default resolves against the logical row and nowhere else. Then every base-table build path skips it by rule rather than by a conflict-action coincidence, and the class is retired instead of narrowed. The same fact also decides the row-expansion case below.

**A statement that cannot evaluate it should say so plainly.** A direct write that genuinely needs the default's value (a direct INSERT omitting the hidden key column) still cannot produce one — only the fan-out can. Refusing it is correct; `new.userId isn't a column` is not an explanation. The message should name the column, the logical table whose vocabulary its default is written in, and that the value can only be produced by writing the logical table.

## Use case

A module advertising a storage decomposition for an extension table whose hidden key is looked up from a parent by one of the row's own columns (the shape in `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate`). Such a module, or anyone diagnosing one, writes to the storage tables directly — seeding fixtures, repairing data, or exercising the basis without the lens — and expects the ordinary refusals (duplicate key, not-null) rather than a planner message about a column that exists only in the logical table.
