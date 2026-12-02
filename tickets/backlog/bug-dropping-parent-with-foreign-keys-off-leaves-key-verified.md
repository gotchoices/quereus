description: With foreign-key checking switched off, dropping a table that other tables' rows still point at and then creating it again leaves those foreign keys marked as holding, so queries can silently leave out the rows that lost their parent.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/manager.ts (`dropTable` FK guard ~:1800; `findChildBlockingDrop` ~:1736, which returns at once when `foreign_keys` is off or the drop guards are waived; `_markForeignKeysUnverified`)
  - packages/quereus/src/runtime/emit/schema-declarative.ts (`apply schema` drop path ~:645, same guard)
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: The orphans exist only after a deliberate sequence (checking off, drop a referenced parent, recreate it), and the fix has to pick between marking at the drop or at the re-create, each of which can over-mark keys whose child tables hold no referencing rows.
----
Found in review of `constraint-trust-marks-unchecked-dml-writes` (2026-12-02). That ticket marks foreign keys unverified when an INSERT, UPDATE or DELETE writes with checking off; a DROP TABLE is schema, not a row write, and marks nothing.

## Reproduction (verified, memory module)

```sql
create table p (id integer primary key);
create table c (id integer primary key, pid integer references p(id));
insert into p values (1);
insert into c values (1, 1);
pragma foreign_keys = false;
drop table p;                                   -- allowed: the referencing-rows guard is skipped while checking is off
create table p (id integer primary key);        -- empty parent; c(1) now has no parent
pragma foreign_keys = true;
select verified from foreign_key_info('c');     -- 1
select count(*) as n from c where not exists (select 1 from p where p.id = c.pid);   -- 0, should be 1
```

The anti-join folds to empty through the key, which still reads as verified.

## Expected

Dropping a table while child rows may still reference it (checking off, so nothing looked) leaves each foreign key that references it, other than the dropped table's own self-references, unverified, so that once a table of that name exists again the optimizer does not treat those keys as holding. The same applies to the `apply schema` drop path. With checking on the drop is refused while referencing rows exist, so nothing needs marking there; the waived-guard drops (the ALTER PRIMARY KEY rebuild's internal drop, a failed apply's unwind) are listed in `findChildBlockingDrop`'s comment as orphaning nothing new.

Marking at the drop is the natural site (it is the moment the rows lose their parent, and the reverse index still lists the referencing keys); marking when a parent is created over existing referencing keys would also cover a child created before its parent, at the cost of a scan or an over-mark.
