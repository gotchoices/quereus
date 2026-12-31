description: After rows are saved with foreign-key checking switched off, queries are correct until the database is closed and opened again. From then on they can silently leave out the rows that have no parent.
prereq: constraint-trust-marks-unchecked-dml-writes, constraint-trust-marks-unchecked-maintenance-writes, constraint-trust-alter-carries-and-marks-state
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/store-module-catalog.ts        # saveTableDDL, compare-write on table_modified
  - packages/quereus-store/src/common/key-builder.ts                 # the \x00meta\x00 entries (clean_shutdown, stale_mvs)
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # rehydrateCatalog
  - packages/quereus/src/schema/manager.ts                           # setConstraintVerification
  - tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md   # the mechanism, and the question that stays open
difficulty: hard
repro: verified
severity: wrong-result
likelihood: unusual
----
# The store does not save which constraints are unverified

The engine marks a foreign key or CHECK unverified when unchecked rows are stored, and then draws no conclusions from it. The mark lives only in memory. The store saves a table as `create table` text, which has no place for it, so a reopened database trusts every constraint again.

## Reproduction (run on 2026-12-30 at v6.5.0, `StoreModule` over the in-memory provider)

```sql
create table p (id integer primary key) using store;
create table c (id integer primary key, pid integer not null references p(id)) using store;
insert into p values (1);
insert into c values (1, 1);
pragma foreign_keys = false;
insert into c values (2, 99);
pragma foreign_keys = true;
select count(*) as n from c where not exists (select 1 from p where p.id = c.pid);   -- 1, correct
-- new Database and StoreModule over the same provider, rehydrateCatalog reports no errors
-- the same query                                                                     -- 0, wrong
```

## What to build

The blocked ticket named above holds a mechanism that does not depend on its open question: one store-wide record beside the catalog, naming each table's unverified CHECKs, foreign keys and NOT NULL columns, written before or together with the rows that caused the change, and applied at catalog load before any statement runs. Plan and build that.

**The open question is not decided here.** When a database has no such record at all (written by an older version), keep today's behaviour: treat its constraints as verified, and scan nothing. That case must be one branch, so that the maintainer's later answer changes only it.

Expected: the reproduction returns 1 after the reopen, also after a stop without a clean close. Consider renames and drops of tables, columns and constraints, a transaction that rolls back, the isolation wrapper around the store, a record naming something that no longer exists, and an older version opening a database that has the record. The detach arm at the end of the blocked ticket can be split off.
