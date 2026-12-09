---
description: Behind the transaction-isolation wrapper, `create index` on a table whose storage backend has no index support reports success instead of failing, so a `create unique index` is listed in the catalog but never enforced and duplicate rows are accepted.
files:
  - packages/quereus-isolation/src/isolation-module.ts   # createIndex (~1312): the `else { return; }` arm when neither the stored table nor the underlying module has createIndex
  - packages/quereus/src/schema/manager.ts               # createIndex (~2581): the refusal a bare backend gets ("does not support CREATE INDEX")
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: Only a third-party backend without `createIndex` reaches it (memory and store both implement it), and the fix changes a statement that silently succeeded today into an error, which a host may have been relying on without knowing.
---

Filed from the lamina board (review of `wire-engine-tag-verbs-into-lamina-alter-table`).

# What is wrong

When a table's backend does not implement `createIndex`, the engine refuses `create index` on it: `SchemaManager.createIndex` throws `Virtual table module '<name>' for table '<t>' does not support CREATE INDEX.` That is the right answer — the backend cannot build or enforce the index.

`@quereus/isolation` always defines `createIndex`, so the engine's check passes for any wrapped backend. The wrapper then forwards only if the wrapped table or module has the hook; otherwise it hits `return; // underlying does not support indexes; nothing was created, nothing to forward`. The statement succeeds, the engine adds the index to its catalog, and nothing builds or enforces it.

For a UNIQUE index this is a wrong result: the catalog reports a unique index and the table accepts duplicates.

# Reproduction (verified)

Lamina's `LaminaModule` has no `createIndex` (it refuses `create unique index` when registered bare). Behind `IsolationModule`, its production composition:

```sql
create table t (id integer primary key, c text);
create unique index ix on t(c);       -- succeeds, no error
insert into t values (1, 'a');
insert into t values (2, 'a');        -- succeeds
select * from t;                      -- (1,'a'), (2,'a')
```

Bare `LaminaModule`: the `create unique index` fails with the engine's "does not support CREATE INDEX" error. Lamina also sees a later symptom: its next ALTER on the table returns a schema without the phantom index, so `unique_constraint_info` loses it.

# Expected behavior

A wrapped backend without index support gets the same refusal as the bare backend, with the same message naming the module and table. The catalog is unchanged.

# Related

`debt-alter-pk-guard-blind-to-wrapper-modules` describes the same class: the wrapper always defines an optional hook and forwards only when the wrapped backend has it, so a method-presence check upstream reads the wrapper as capable. That ticket's sites (`alterTable`, `renameTable`) are unreachable with the built-in backends. This one is reachable today with lamina. A fix for the class (a declared capability rather than method presence, or the wrapper refusing in place of a silent no-op) covers both.
