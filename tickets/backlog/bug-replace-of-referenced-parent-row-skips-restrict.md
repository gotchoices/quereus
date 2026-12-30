description: With foreign-key checking on, an `insert or replace` that overwrites a parent row can change a value that child rows point at without the RESTRICT check running, leaving those child rows without a parent while the engine still treats the foreign key as holding. In a table with a foreign key to itself, the same overwrite can delete the row it has just written.
architecture: docs/runtime-dml.md
files:
  - packages/quereus/src/runtime/emit/dml-executor.ts (`processInsertRow` — the `result.replacedRow` arm ~:1490; `processUpdateRow` — the `result.replacedRow` arm ~:1720; `processEvictions` ~:1525 is the arm that does run RESTRICT)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertTransitiveRestrictsForParentMutation`, `executeForeignKeyActionsAndLens`)
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: Deciding whether a same-key replacement counts as a delete for RESTRICT (refusing whenever children point at the old row) or only as a change of the columns it rewrote needs a semantics call, and either choice can start refusing `insert or replace` statements that succeed today.
----
Found while implementing `constraint-trust-marks-unchecked-dml-writes` (2026-12-02); not caused by it.

## Reproduction (verified on the working tree, `foreign_keys` on, memory module)

```sql
create table p (id integer primary key, u text unique);
create table c (id integer primary key, pu text references p(u));   -- on delete restrict by default
insert into p values (1, 'old');
insert into c values (1, 'old');
insert or replace into p values (1, 'new');   -- succeeds
select count(*) from c where not exists (select 1 from p where p.u = c.pu);   -- 1: c(1) lost its parent
```

`foreign_key_info('c')` still reports `verified = 1`, so the optimizer may fold queries over this key as if every child had a parent.

## Where

When the module answers a write with `replacedRow` (the row at the same primary key that REPLACE overwrote), the executor runs the delete half of the parent-side pipeline for it — `executeForeignKeyActionsAndLens(…, 'delete', replacedRow …)` — but never `assertTransitiveRestrictsForParentMutation`. The internal-eviction arm (`processEvictions`, rows at other keys removed for a UNIQUE conflict) runs both. INSERT builds no plan-time parent-side checks at all, so nothing else catches it.

- **Arm 1 — INSERT** (`processInsertRow`, verified above).
- **Arm 2 — UPDATE moving a row onto an occupied key under a declared `on conflict replace`** (`processUpdateRow`, the same `replacedRow` arm): same shape, not run (`repro: static`; confirm with a table whose primary key declares `on conflict replace` and an UPDATE that moves one row onto another's key while a child references the displaced row through a unique column).

- **Arm 3 — INSERT, a row that is its own parent** (added 2026-12-30 while reviewing `bug-insert-or-ignore-leaves-out-valid-rows-of-a-tree`; the result below was run on that tree, and by reading the executor did the same before it). The delete actions run after the new row is stored, so the child lookup finds the new row itself. No error is raised.

```sql
create table t (id integer primary key, pid integer null references t(id) on delete cascade);
insert or replace into t values (1, 1);
insert or replace into t values (1, 1);
select * from t;   -- today: no rows; expected: (1, 1). With `on delete set null`: (1, null)
```

## Expected

The row being written is never treated as a child of the row it replaces (arm 3). A replaced parent row is enforced like any other row the statement removes or re-keys: a RESTRICT child pointing at a value that no longer exists after the write refuses the statement, the same way `processEvictions` does for a row at another key. Whether a child pointing at a value the replacing row keeps (the primary key itself) should also refuse is the semantics call named in `tradeoffs`; SQLite's documented REPLACE behaviour (the old row is deleted) is the reference to check before choosing.
