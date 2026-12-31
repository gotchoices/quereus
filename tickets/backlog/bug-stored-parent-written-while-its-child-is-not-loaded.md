description: If rows are deleted from a saved table while another saved table that points to them is not open, the database later still assumes every pointing row has its partner, so queries can leave rows out.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # nameUnloadedReaders and nameReadersOfPendingWrites do the same for stored views
  - packages/quereus-store/src/common/stored-view-reads.ts           # what unloaded definitions read, taken from the catalog text
  - packages/quereus-store/src/common/constraint-verification-record.ts   # add
  - packages/quereus-store/test/constraint-verification-persistence.spec.ts
  - docs/store-catalog-persistence.md                                # § Unverified constraints
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a session in which the child is not loaded but the parent is written, and the fix adds a catalog lookup to commits in such sessions; until a constraint can be verified again, a doubted key also stays slow for good.
----
# A stored parent can lose rows while the engine does not know its child

The engine enforces a foreign key, or marks it unverified, when the parent changes. Both need the child to be registered. If the child is in the store but not in the session, a parent row can go and nothing records it. A later session that loads both tables takes the key as verified, because `markKeysWithoutTheirParent` sees that both came back.

Both ways to get there were run on 2026-12-31, `StoreModule` over an in-memory provider, with `foreign_keys` on throughout.

**The child failed to load.** `p` is a stored table with the row 1. `c` is a stored table whose key column uses a collation of the host, with one row that references 1. The second session does not register the collation, so `rehydrateCatalog` reports an error for `c` and loads `p`. Then `delete from p` succeeds. The third session registers the collation and loads both without an error:

```sql
select verified from foreign_key_info('c');                                        -- 1, expected 0
select id from c where not exists (select 1 from p where p.id = c.pid);            -- no row, expected the row of c
```

It was the same on a provider with and without an atomic commit.

**The session never loaded the catalog.** The second session only runs `create table p (id integer primary key) using store; delete from p`. The third calls `rehydrateCatalog`, with the same two wrong answers.

## Expected

Before a write to a stored table becomes durable, every foreign key of a stored child that is not loaded and references that table is saved as unverified. An insert into the parent cannot orphan anything and need not count. A key whose parent was not written keeps its state.

The store already does this for materialized views: `nameUnloadedReaders` puts a view on the record of stale views before a commit, an `alter`, a rename, a create or a drop changes something the view reads while it is not loaded. The same places need to be covered for foreign keys. A schema that was detached leaves its tables unloaded too (read from the code, not run).

## Related

- `bug-redeclared-stored-table-trusts-rules-its-rows-never-met`: also a session without `rehydrateCatalog`, but about the table that is declared again, at `create`.
- `bug-wrapped-store-writes-a-table-that-failed-to-load`: writes to the table that failed to load, not to its parent.
- `loaded-foreign-key-without-its-parent-is-unverified` covered the opposite case, where the child came back and the parent did not.
