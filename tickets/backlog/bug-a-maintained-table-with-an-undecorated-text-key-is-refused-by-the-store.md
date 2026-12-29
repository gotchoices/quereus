----
description: On the storage module, a table that is kept up to date from a query cannot be created when its text key does not say how letter case is compared, although the documentation says the storage module's own default then applies. The author has to spell out the comparison rule.
architecture: docs/materialized-views.md#create-table--maintained-as-declared-shape-form
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # createMaintainedTable, describeAttachShapeMismatch
  - packages/quereus/src/schema/create-normalization.ts   # normalizeColumnsForCreate: what the module would make of declared columns
  - packages/quereus-store/src/common/store-module.ts   # normalizeCreateSchema
repro: verified
severity: edge-case
likelihood: normal-use
difficulty: medium
tradeoffs: The refusal is loud, stores nothing wrong, and goes away when the key declares its collation, so a maintainer may prefer to correct the documentation instead.
----
# A maintained table with an undecorated text key is refused by the store

The store gives a text key column that declares no `collate` its table's key collation, `NOCASE` by default. `docs/materialized-views.md` ("Declared collation vs a backing module's own") says a maintained table takes that collation too when its own key declares none. It does not: the create fails, whichever collation the source key has.

Both reproduced on 2026-12-29 with `store` as the default module, bare and under the isolation layer, with `default_collation` at its default:

```sql
create table s (code text primary key, v text);
create table m (code text primary key, v text) maintained as select code, v from s;
-- cannot create maintained table 'main.m': column 'code': body derives collation NOCASE but the table declares BINARY
```

```sql
create table s (code text collate binary primary key, v text);
create table m (code text primary key, v text) maintained as select code, v from s;
-- cannot attach derivation to 'main.m': column 'code': body derives collation BINARY but the table declares NOCASE
```

With `code text collate nocase primary key` on `m`, the first one succeeds.

## Cause

`createMaintainedTable` compares the body's shape with the table as declared (`sm.buildDeclaredTableSchema`), where the undecorated key still reads `BINARY`. The module only changes it to `NOCASE` when it creates the table. The first case is refused before that, against a collation the table would never have had. The second passes that check, the table is created `NOCASE`, and the attach then compares again and refuses.

This is the same mistake as the one `apply schema` made with repeated applies: the engine compares a declaration with something the module has already been through. `normalizeColumnsForCreate` answers what the module would make of the declared columns.

## Expected

- The first case creates `m` keyed `NOCASE`.
- For the second, the module's `NOCASE` is a coarser key than the source's `BINARY`, so two source rows could meet in one. Either a refusal before anything is created, whose message says the collation is the module's default and how to declare another, or the behaviour the documentation gives a body that coarsens its key. The message must not say that the table "declares" a collation its author never wrote.
- An explicit `collate` on the maintained table's column decides as it does today.
