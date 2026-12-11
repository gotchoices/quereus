description: Inserting through a view built on a join with "or ignore" — or with no clause at all, when one of the underlying tables declares its own way of handling a conflict — can write one table's half of a row and drop the other half, leaving an orphaned row that the view no longer shows. A rejected row should be skipped as a whole.
architecture: docs/vu-operators.md
files: packages/quereus/src/planner/building/view-mutation-builder.ts, packages/quereus/src/planner/mutation/multi-source.ts, packages/quereus/src/runtime/emit/view-mutation.ts, docs/vu-operators.md, docs/lens-constraints.md
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: A plain `insert` (abort) is atomic already and is what most writers use; making each logical row all-or-nothing needs a per-row savepoint or a pre-check across sides, which costs per-row work on every conflict-clause insert through a join.
----

# Join-view insert with `or ignore` keeps half a row

## What goes wrong

An insert through a join view fans out into one insert per joined table, run one after another, each with the statement's conflict clause. Under `or ignore`, a row that one table rejects is skipped **on that table only**: the tables already inserted for that row keep their row. The basis row is left with no partner, so the logical row is half-written: an inner-join view does not show it at all, and an outer-join view shows it with the rejected side's columns as NULL.

`or fail` **no longer** has this gap: `bug-view-write-fan-out-is-not-atomic-inside-a-transaction` now runs a multi-base-op fan-out under one savepoint that rolls back on a FAIL conflict too, so `or fail` through a multi-side insert keeps no part of any of its rows. The `or ignore` arm is untouched by that fix — `or ignore` raises nothing, so there is no error for the savepoint to roll back on.

Observed (Quereus, 2026-11-16) with a plain view, no lens involved:

```sql
create table Core (id integer primary key, name text null);
create table Contact (id integer primary key references Core(id), mail text null check (mail like '%@%'));
create view V as select c.id, c.name, k.mail as email from Core c join Contact k on c.id = k.id;

insert or ignore into V values (1, 'a', 'nope'), (2, 'b', 'b@c');
select * from V;     -- [(2, 'b', 'b@c')]
select * from Core;  -- [(1, 'a'), (2, 'b')]   ← row 1 is orphaned

insert or fail into V values (3, 'a', 'nope');  -- fails, as it should
select * from Core;  -- held (3, 'a') when this was observed; the fan-out savepoint now leaves nothing
```

The same thing happens through a join-backed logical table (an application-schema table declared with `declare lens … as select … from y.Core c join y.Contact k …`), now that its insert enforces the table's rules on each side (`bug-join-backed-logical-table-enforces-no-rules-on-insert`): a `check (email like '%@%')` that rejects the Contact half under `or ignore` leaves the Core half behind. Under a left join the row stays visible with `email` NULL, so the supplied value is silently dropped instead of the row being skipped.

## Expected

A conflict clause applies to the **logical row**: `or ignore` skips every table's part of a rejected row. `insert` / `or abort` / `or fail` / `or rollback` are already whole-statement atomic, in autocommit and inside an open transaction alike (the fan-out savepoint), so only `or ignore` — which skips rather than raises — is still per-side.

## Notes for whoever picks this up

- The fan-out is `buildMultiSourceInsert` in `view-mutation-builder.ts` (each side built through the ordinary base-table insert builder with the statement's `onConflict`), driven side by side by the view-mutation emitter.
- Envelope row checks (`MutationEnvelope.rowChecks`, evaluated in `runtime/emit/view-mutation.ts` before any side insert) already skip a whole logical row under `or ignore`; they cover only checks the envelope can evaluate, not a side's unique / primary-key / foreign-key conflicts, so they are not the general answer.
- Not checked: whether the decomposition insert fan-out (`buildDecompositionInsert`) has the same gap for a basis-level conflict on a member. It also fans out one insert per member under the statement's clause, so it likely does; check it with the same scenario against a decomposition-backed table.

## Second arm: a conflict action declared on a side table does the same with no clause on the statement

Appended 2026-12-09 from the research for `bug-decomposition-conflict-clause-orphans-member-rows`, which closes this arm for decomposition-backed logical tables only (every member write there is issued with an explicit abort). Join views are not covered by that ticket.

A constraint can declare its own conflict action (`unique on conflict ignore`, `unique on conflict replace`). Each side's insert of the fan-out is planned with the statement's clause, and a plain `insert` has none, so each side table falls back to its own declared action and applies it to its own row. The other side's part of the same view row is written regardless. No `or` clause is spelled and no error is raised.

Observed (memory module, `main` at 18e23e4c9), plain view, no lens. For each case the tables are created fresh and these two statements run:

```sql
create view V as select c.id, c.name, k.mail as email from Core c join Contact k on c.id = k.id;
insert into V values (1, 'a', 'a@b');
insert into V values (2, 'a', 'a@b');
```

| side declarations | `Core` after | `Contact` after | `select * from V` |
| --- | --- | --- | --- |
| `Core (id integer primary key, name text null)`, `Contact (id integer primary key, mail text null unique on conflict ignore)` | `(1,'a')`, `(2,'a')` | `(1,'a@b')` | `(1,'a','a@b')` — Core row 2 is orphaned |
| same `Core`, `Contact (… mail text null unique on conflict replace)` | `(1,'a')`, `(2,'a')` | `(2,'a@b')` | `(2,'a','a@b')` — view row 1 has disappeared, its Core half is orphaned |
| `Core (… name text null unique on conflict ignore)`, `Contact (id integer primary key, mail text null)` | `(1,'a')` | `(1,'a@b')`, `(2,'a@b')` | `(1,'a','a@b')` — Contact row 2 is orphaned |
| `Core (… name text null unique on conflict replace)`, same `Contact` | `(2,'a')` | `(1,'a@b')`, `(2,'a@b')` | `(2,'a','a@b')` — view row 1 has disappeared, its Contact half is orphaned |

Both inserts report success in all four cases.

Expected: as for the statement clause. Either the declared action is resolved for the whole view row, or a side insert of a multi-side fan-out is issued so that a declared action cannot act on one side alone (an explicit abort, as the decomposition fan-out does), and the conflict raises and undoes the statement.

