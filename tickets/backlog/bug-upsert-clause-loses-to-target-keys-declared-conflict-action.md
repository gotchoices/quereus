description: An insert with an "on conflict … do nothing" or "do update" clause ignores that clause when the key it targets was declared with its own conflict rule ("primary key on conflict replace" or "on conflict ignore"): the declared rule runs instead, so "do nothing" overwrites the existing row and "do update" leaves it unchanged, without an error.
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts            # `processInsertRow` (l.1394): passes `onConflict: plan.onConflict` (undefined for an upsert) to the module at l.1423 and matches upsert clauses only when the module reports a violation (l.1437-1440)
  - packages/quereus/src/vtab/memory/layer/manager.ts            # the memory module resolves a key conflict as statement action, else the constraint's declared action, else abort — a declared replace or ignore is applied before the executor sees a violation
  - packages/quereus/src/planner/building/insert.ts              # `buildInsertStmt` (l.712): where an upsert statement's effective action for its target could be decided
  - packages/quereus-store/src/common/store-table.ts             # same resolution order in the store module (read, not run)
  - docs/sql-dml.md                                              # § Conflict Resolution (OR clause) and the upsert section
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Declaring a conflict rule on a key and also writing upserts against that key is uncommon, and removing the declared rule is a complete workaround; the fix changes which of two user-written rules wins, so it needs a decision that the statement's clause takes precedence (as it does in SQLite).
----

# An upsert clause loses to the target key's own declared conflict action

Found while researching `bug-decomposition-conflict-clause-orphans-member-rows`. That ticket avoids the problem for writes through a decomposition by issuing every member write with an explicit abort; this ticket is the same defect on an ordinary table, where nothing avoids it.

## What goes wrong

A key constraint can declare what happens on a conflict (`primary key on conflict replace`, `unique on conflict ignore`). An insert can also carry an upsert clause naming that key (`on conflict (id) do nothing`, `on conflict (id) do update set …`). When both are present for the same key, the declared action is applied and the upsert clause never runs:

- with `on conflict replace` declared, `do nothing` replaces the existing row (columns the insert did not supply are lost);
- with `on conflict ignore` declared, `do update` skips the row and updates nothing.

Neither case raises an error.

## Reproduction (memory module, run 2026-12-09 on `main` at 18e23e4c9)

Baseline, no declared action — correct:

```sql
create table m (id integer primary key, c1 integer null, c2 integer null);
insert into m values (1, 100, 1000);
insert into m (id, c1) values (1, 7), (2, 7) on conflict (id) do nothing;
select * from m order by id;
-- observed: [{"id":1,"c1":100,"c2":1000},{"id":2,"c1":7,"c2":null}]
insert into m (id, c1) values (1, 8), (3, 8) on conflict (id) do update set c1 = excluded.c1;
select * from m order by id;
-- observed: [{"id":1,"c1":8,"c2":1000},{"id":2,"c1":7,"c2":null},{"id":3,"c1":8,"c2":null}]
```

Key declared `on conflict replace`:

```sql
create table m (id integer primary key on conflict replace, c1 integer null, c2 integer null);
insert into m values (1, 100, 1000);
insert into m (id, c1) values (1, 7), (2, 7) on conflict (id) do nothing;
select * from m order by id;
-- observed: [{"id":1,"c1":7,"c2":null},{"id":2,"c1":7,"c2":null}]
-- expected: [{"id":1,"c1":100,"c2":1000},{"id":2,"c1":7,"c2":null}]
insert into m (id, c1) values (1, 8), (3, 8) on conflict (id) do update set c1 = excluded.c1;
select * from m order by id;
-- observed: [{"id":1,"c1":8,"c2":null},{"id":2,"c1":7,"c2":null},{"id":3,"c1":8,"c2":null}]
-- (c2 of row 1 is already lost; whether this statement ran the update arm or replaced the row cannot be told from the result)
```

Key declared `on conflict ignore`:

```sql
create table m (id integer primary key on conflict ignore, c1 integer null, c2 integer null);
insert into m values (1, 100, 1000);
insert into m (id, c1) values (1, 7), (2, 7) on conflict (id) do nothing;
select * from m order by id;
-- observed: [{"id":1,"c1":100,"c2":1000},{"id":2,"c1":7,"c2":null}]     (same outcome as the clause, by coincidence)
insert into m (id, c1) values (1, 8), (3, 8) on conflict (id) do update set c1 = excluded.c1;
select * from m order by id;
-- observed: [{"id":1,"c1":100,"c2":1000},{"id":2,"c1":7,"c2":null},{"id":3,"c1":8,"c2":null}]
-- expected: row 1 has c1 = 8
```

The same defect reached through a lens, before the decomposition ticket lands: a logical table stored as `T_core(id, a)` plus an optional member `T_opt(id primary key on conflict replace, c1, c2)` holding `(1, 100, 1000)`; `update x.T set c1 = 7` is planned as a member insert with `on conflict (id) do nothing` beside a member update, and leaves `T_opt` row 1 as `{"c1":7,"c2":null}`.

Evidence that the statement's choice can win: the same statements were run with the parsed insert amended, from outside the tree, to carry an explicit abort as its statement action next to the upsert clause. All three table declarations then gave the baseline results above, and an insert that conflicted on a different constraint (`v integer unique on conflict replace`, upsert targeting `id`) raised `UNIQUE constraint failed: m (v)` instead of evicting a row.

## Expected

An upsert clause that matches the conflicting constraint decides the outcome for that conflict, whatever action the constraint declares: `do nothing` leaves the existing row untouched and `do update` updates it. This is what SQLite does. The declared action continues to apply to inserts with no upsert clause, and to conflicts on constraints the upsert clause does not target (decide and document whether those keep their declared action or raise).

## Notes

- Not run: the store and isolation modules. Both resolve a conflict in the same order (statement action, declared action, abort), so the same result is expected.
- Not run: a declared action on a non-primary `unique` that is the upsert target; `on conflict fail` / `rollback` declared on the target key.
