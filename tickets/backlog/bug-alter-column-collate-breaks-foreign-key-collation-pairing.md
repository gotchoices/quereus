----
description: Changing a column's collation can leave a foreign key whose two sides compare under conflicting collations, after which every insert or update of the child table fails. Creating the same foreign key directly is refused, so the column change should be refused too.
architecture: docs/sql-alter.md
files:
  - packages/quereus/src/runtime/emit/alter-table.ts (runAlterColumn — the pre-dispatch checks for SET COLLATE / SET DATA TYPE)
  - packages/quereus/src/schema/constraint-builder.ts (validateForeignKeyCollations ~:934 — the declaration-time check CREATE TABLE and ADD CONSTRAINT run)
  - packages/quereus/test/logic/41.1-fk-collation-conflict.sqllogic (declaration-time cases; no ALTER COLUMN case)
difficulty: easy
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Only reachable when both sides of a foreign key declare an explicit, different collation and someone then recollates one side; a maintainer might defer it because the failure is loud (writes error) rather than silent.
----
# A recollated column can break the foreign key that pairs with it

`CREATE TABLE`, `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY` and `ADD COLUMN … REFERENCES` refuse a foreign key whose child column and referenced column declare conflicting collations at the same rank (`validateForeignKeyCollations`, test/logic/41.1-fk-collation-conflict.sqllogic). `ALTER COLUMN … SET COLLATE` does not run that check, so it can create the same conflict after the fact. From then on the enforcement comparison (`parent.k = new.k`) cannot be planned, and every write to the child fails.

Reproduced on the memory and store modules (2026-12-02):

```sql
create table p_ck (id integer primary key, k text collate nocase unique);
create table c_ck (id integer primary key, k text collate nocase references p_ck(k));
insert into p_ck values (1, 'a');
insert into c_ck values (1, 'A');
alter table p_ck alter column k set collate binary;   -- accepted
insert into c_ck values (2, 'a');
-- error: ambiguous collation for comparison: column collations BINARY vs NOCASE differ
```

Expected: the `alter column` is refused with the same `conflicting collations` error the declaration sites give, before the module is called, leaving the table unchanged. `docs/sql-alter.md` already states the rule for the column's own type ("the ALTER mints a column shape CREATE TABLE would refuse" is refused); this extends it to the foreign keys the column takes part in.

Arms to cover:

- the recollated column is a referenced (parent) column of a foreign key on another table, or on the same table (`getReferencingForeignKeys`, including a key declared without parent columns, which references the primary key);
- the recollated column is a child column of one of the table's own foreign keys;
- `SET DATA TYPE`, if a retype can change a column's effective comparison collation (check whether it can; it keeps the declared collation).

Found while implementing `constraint-trust-alter-carries-and-marks-state`, which marks such foreign keys unverified after a recollate but does not touch the collation pairing. The sibling backlog ticket `bug-column-type-change-keeps-old-value-range` names the same function for an unrelated reason (statistics).
