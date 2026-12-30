---
description: When a view or a database-wide rule is created inside a logical schema (a schema that only maps onto stored tables), the database saves it. After a reopen, that logical schema can no longer be deployed.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/schema/manager.ts   # `importView`, `importAssertion`: `getOrCreateSchema` creates a missing schema as a physical one
  - packages/quereus/src/runtime/emit/schema-declarative.ts   # `emitApplySchema`: refuses a logical deploy over a physical schema
  - packages/quereus/src/schema/lens-compiler.ts   # `deployLogicalSchema`: removes every view of the schema at each deploy
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `view_added` / `assertion_added`: save whatever schema the object is in
  - docs/view-persistence.md   # § Assertions at a reopen, "Logical schemas"
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: It needs a view or assertion created by hand inside a logical schema, and dropping that object and opening the database again is enough to recover, so documenting it (as now) may do.
----

# What happens

```sql
-- first session, with the store module registered
create table t (id integer primary key, x integer) using store;
declare logical schema app { table t (id integer primary key, x integer) }
declare lens for app over main { }
apply schema app;
create assertion app.a check (not exists (select 1 from main.t where x < 0));

-- close, open, rehydrateCatalog, then declare the schema and the lens as before
apply schema app;
-- lens: schema 'app' already exists as a physical schema; cannot re-deploy it as logical
```

`create view app.v as select id from main.t` in place of the assertion gives the same error. Both were run on 2026-12-29.

Dropping the object in the second session is not enough, because the empty physical schema stays until the database is closed. After a drop and another reopen the deploy works.

A logical schema is not saved, so an application declares and deploys it at every open. The whole logical schema is therefore unusable in that session.

# Cause

The saved entry holds only a schema name. The import finds no schema of that name and creates one, which is always physical. The kind of the schema was known when the entry was written, and is lost.

Views have done this since they were first saved. Assertions do it since `bug-an-assertion-is-gone-after-a-reopen`; before that they were not saved, so the deploy worked and the assertion was missing.

# Expected

A logical schema can be deployed after a reopen, whatever was created in it, and an assertion in it is enforced or reported.

# To weigh

- A deploy removes every view of the logical schema, since it takes them all for its own. A plain view created there is thus lost at the next deploy in the same session too. Refusing `create view` in a logical schema would settle the view half.
- An assertion in a logical schema is not touched by a deploy. One that reads the schema's own tables cannot be imported before the deploy, and goes to `RehydrationResult.errors`. A fix that keeps the entries back until the schema is deployed would cover both forms.
- Letting a deploy take over a physical schema that holds no tables is the smallest change, but it also applies to a schema that the user declared as physical and left empty.
