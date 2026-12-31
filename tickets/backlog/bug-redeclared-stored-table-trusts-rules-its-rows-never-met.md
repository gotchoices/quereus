description: If an app declares a saved table again with an added rule instead of loading the saved definition, the old rows are never checked against the new rule, yet queries assume they obey it and can leave rows out.
prereq: bug-reopened-store-forgets-which-rules-are-unverified
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/store-module.ts            # create; holdsTableDefinition is asked there already
  - packages/quereus-store/src/common/store-module-catalog.ts    # holdsTableDefinition
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a host that skips rehydrateCatalog and changes the definition by hand; loading the catalog and then altering the table checks the rows as it should.
----
# `create table` over stored rows trusts constraints that were never checked

A session that does not call `rehydrateCatalog` can declare a stored table again, and `StoreModule.create` opens the stored rows ("Declaring a stored table again opens its rows"). The new declaration need not be the saved one. Constraints it adds have never been checked against the rows, and they are registered as verified.

Run on 2026-12-31, `StoreModule` over an in-memory provider:

```sql
create table t (id integer primary key, v integer) using store;
insert into t values (1, -5);
-- closed; new Database and StoreModule, rehydrateCatalog NOT called
create table t (id integer primary key, v integer check (v > 0)) using store;
select count(*) as n from t where v < 0;   -- 0, expected 1
select id, v from t;                       -- 1, -5
```

The same must be expected of an added foreign key and an added NOT NULL (read from the code, not run).

A second arm, also read from the code: the child is declared again unchanged, and its parent is a new, empty table of the same name in memory. For a loaded catalog that case is `loaded-foreign-key-without-its-parent-is-unverified`; that ticket's rule does not reach a session that never loads.

## Expected

When the table already holds rows, a CHECK, foreign key or NOT NULL that the saved definition does not contain is unverified after the create. No scan is needed. With no stored rows, or with the saved definition, nothing changes.
