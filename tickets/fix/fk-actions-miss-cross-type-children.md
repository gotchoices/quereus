description: When a child column's type differs from the parent column it references (a text child pointing at an integer parent key), deleting or re-keying the parent with a cascade leaves the child behind, pointing at a parent that no longer exists, even though the same child is found when inserting and when a RESTRICT check runs.
architecture: docs/sql-constraints.md#76-foreign-key-constraint
repro: verified
files:
  - packages/quereus/src/core/internal-statement-cache.ts (`prepareInternal` prepares with an empty parameter-type map — "affinity-neutral")
  - packages/quereus/src/runtime/foreign-key-actions.ts (`executeSingleFKAction`, `fkChildWriteHead`, `fkCascadeUpdateHead`)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`flushFkActionBatch`, `flushCascadeUpdate` run through the internal cache; `flushParentRestrictBatch` uses `db.prepare(sql)` and matches)
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch`, the shared child operand)
----
# Parent-side FK actions miss children whose column type differs from the parent's

## Observed

On the memory module, `foreign_keys` on:

```sql
create table p (id integer primary key);
create table c (id integer primary key, x text references p(id) on delete cascade);
insert into p values (1), (2);
insert into c values (1, '1'), (2, '2');   -- admitted: the child-side check finds parent 1 for '1'
delete from p;                              -- succeeds
select * from c;                            -- both children remain, referencing deleted parents
```

The same with `on update cascade` and `update p set id = id + 100`: the children keep `'1'`, `'2'`, now orphaned. This happens on the batched path and on the per-row path (forced with an `on conflict replace` column on the parent), so it predates the per-statement batching.

With the default RESTRICT action instead, `delete from p where id = 1` is rejected: the RESTRICT probe *does* find the `'1'` child.

## Where the two disagree

- RESTRICT probes (`flushParentRestrictBatch`, and the per-row pre-check) prepare with `db.prepare(sql)`, whose parameters take their type from the bound value, so `x in (?)` with an integer `1` routes the comparison the way `x = 1` does and matches `'1'`.
- The propagating actions run through `db._internalStatementCache.run`, which prepares with an empty explicit parameter-type map (deliberately, so one cached plan accepts differently-typed bindings across calls). There, `x in (?)` / `x = ?` with integer `1` does not match text `'1'`. Running `update c set x = 'v' where x in (?)` through the internal cache with `[2]` changes nothing; the same SQL through `db.exec(sql, [1])` matches.

## Expected

Every parent-side site — RESTRICT, CASCADE, SET NULL, SET DEFAULT, per row and batched — matches exactly the child rows the child-side existence check admitted for that parent key. A child admitted against a parent row must be deleted, nulled, defaulted or moved when that parent row goes away or is re-keyed.

The class: any FK whose child and parent columns have different declared types that the comparison routes across (text/integer, and likely others such as real/integer or text/date). One general test over child/parent type pairs (admit a child, then check RESTRICT finds it and each action reaches it) would pin the whole class rather than this instance.
