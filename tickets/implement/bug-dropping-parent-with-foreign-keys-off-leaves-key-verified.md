description: Dropping a table that other tables' rows still point at, and then creating it again, leaves those foreign keys marked as holding, so queries can silently leave out the rows that lost their parent. It happens with foreign-key checking switched off, and also with it on when the drop runs inside a transaction that is rolled back.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/manager.ts (`dropTable` ~:1958, its guard call ~:1986; `findChildBlockingDrop` ~:1918; `_markForeignKeysUnverified` ~:1277; `getReferencingForeignKeys`)
  - packages/quereus/src/core/database.ts (`_transactionWroteTable` :376; `_areDropReferenceGuardsWaived` ~:3421)
  - packages/quereus/src/core/database-transaction.ts (`hasChangeLogEntry` :1139, `changeLogKeysOf` :1227 — read only)
  - packages/quereus/test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic (where the regression cases go)
  - docs/module-capabilities.md (§ Constraint verification state, "What schema changes mark")
  - docs/schema.md (:243, the drop guard)
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# A dropped parent leaves the foreign keys that reference it verified

The engine records, per foreign key, whether every stored child row is known to have a parent ("verified"). The optimizer draws conclusions only from verified keys. Nothing touches that record when the parent table is dropped, so once a table of the same name exists again the optimizer trusts a key whose rows were orphaned.

## Reproductions (all run on the memory module, 2026-12-31)

Setup for each: `create table p (id integer primary key); create table c (id integer primary key, pid integer references p(id)); insert into p values (1); insert into c values (1, 1);`. Afterwards `select count(*) as n from c where not exists (select 1 from p where p.id = c.pid)` returns 0 and should return 1, and `foreign_key_info('c').verified` is 1.

1. **Checking off.** `pragma foreign_keys = false; drop table p; create table p (id integer primary key); pragma foreign_keys = true;`
2. **Checking off, through `apply schema`.** A declaration that keeps `c` and omits `p`, applied with checking off, then `create table p`. Same result: the step runs an ordinary `DROP TABLE`, so it reaches the same function.
3. **Checking off, new parent arrives by rename.** `drop table p; alter table q rename to p;`. Same result.
4. **Checking off, the parent is a maintained table.** Same result (`dropMaintainedTable` also calls `SchemaManager.dropTable`).
5. **Checking on, rolled back.** `begin; delete from c; drop table p; rollback; create table p (id integer primary key);`. The guard finds no referencing row because the transaction deleted them, the drop goes ahead, and the rollback restores the child rows but not the parent, since DDL survives a rollback on the bundled modules. The same happens with `savepoint a` … `rollback to a`.
6. **As 5, with the child renamed after its delete** (`delete from c; alter table c rename to c9; drop table p; rollback;`). The transaction's change log still files those deletes under the old name.

## Cause and correction

One site: `SchemaManager.dropTable`. Every drop of a table goes through it, `apply schema` included, so nothing is needed in `schema-declarative.ts`.

After the guard (`assertNoReferencingChildrenForDrop`) passes and **before** `module.destroy`, mark unverified each foreign key in `getReferencingForeignKeys(schema, table)`, leaving out the dropped table's own self-references, when either holds:

- `foreign_keys` is off: nothing looked at the child rows; or
- the open transaction wrote the child table: what the guard saw may be undone.

Mark nothing when `Database._areDropReferenceGuardsWaived()` is true (the ALTER PRIMARY KEY rebuild's internal drop, whose rows come straight back; a failed apply's unwind; an unfinished catalog import). With checking on and a child table the transaction has not written, the guard's answer stands and the key stays verified.

`_markForeignKeysUnverified` already takes the `{ childTable, fk }` pairs and an `include` filter. That filter receives only the `fk`, so filter the pairs by child table before passing them, as `markForeignKeysReferencingColumn` in `alter-table.ts` does.

For the second condition use `Database._transactionWroteTable`, changed to follow renames made in the transaction: true when `hasChangeLogEntry` holds for any key in `changeLogKeysOf('schema.table')`. Its four existing callers (`materialized-view-helpers.ts` :882 and :889, `manager.ts` :4183 and :4192) all treat true as "do not rely on the stored rows", so following renames can only make them more cautious.

A prototype of exactly this rule, patched onto `dropTable` from a script, gave the right answer in all six cases. The primary-key rebuild with checking off, a self-reference, a drop of both tables followed by recreating both, and an autocommitted `delete from c; drop table p` all stayed verified. The test suites were not run against it.

## Choices made

- **Mark before `destroy`, not after.** The rule elsewhere is to mark before the storage change, and `tickets/plan/1-bug-reopened-store-forgets-which-rules-are-unverified.md` will persist the mark on that assumption. If the module then vetoes the drop, the key stays unverified although nothing was orphaned: correct answers, one lost optimization.
- **With checking off, no probe for referencing rows.** Dropping a parent whose child is empty also marks the key, as `delete from p` with checking off does. A probe would be exact but scans the child, and a failing probe would refuse a drop that checking-off allows.
- **Case 5 marks rather than refuses.** `ADD CONSTRAINT` in the same position refuses with `BUSY`, "commit the pending writes first" (`vtab/rollback-states.ts`). Refusing here would break `begin; delete from c; drop table p; commit`, which works today and ends consistent. The cost is that the key stays unverified after such a commit.
- **Marking at the drop, not at the re-create.** A child created before its parent does not need covering: with checking on, inserting a non-NULL reference to a missing parent is refused, and with it off the insert already marks the key (both run and confirmed).

## TODO

- Make `Database._transactionWroteTable` follow renames made in the open transaction, and update its comment.
- Add a small private method on `SchemaManager` that does the marking, and call it from `dropTable` between the guard and `destroy`. Its comment states the two conditions, and why waived drops are left out.
- Extend `41.20-fk-written-unchecked-is-unverified.sqllogic` with case 1, case 5 and case 6, each asserting both `verified` and the anti-join count. Add one check that `alter table … alter primary key` of a parent with checking off leaves the inbound key verified, if no existing test covers it. The file also runs under `--store`; if a case behaves differently there, find out why before restricting it.
- Update the file's header comment, which speaks only of writes.
- `docs/module-capabilities.md`: add a `DROP TABLE` bullet to "What schema changes mark" (that list's lead-in says "The ALTERs", so widen it), including the transaction condition and that the mark is not transactional.
- `docs/schema.md` :243: one sentence on what happens when the scan is skipped or its rows can be rolled back, linking to that section.
- Run `yarn workspace @quereus/quereus run test` and `run lint`, and the 41.20 file under `--store` (rebuild `@quereus/store` first if its `src` changed). Expect that an existing test which drops a parent with checking off may now report `verified: 0`; check each one is a real drop of a referenced table before changing its expectation.
