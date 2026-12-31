description: If the program stops, or a disk write fails, partway through a schema change on stored tables, the next session trusts the half-finished result and can return wrong rows, accept duplicates or lose sight of a table's rows.
prereq: bug-drop-column-run-again-after-a-crash-destroys-another-column
architecture: docs/store-catalog-persistence.md
files:
  - packages/quereus-store/src/common/store-module-base.ts           # enqueuePersist, runOnPersistQueue
  - packages/quereus-store/src/common/store-module-alter.ts          # add column, primary key; the accepted-tradeoff NOTE in alterAddColumn
  - packages/quereus-store/src/common/dropped-column-note.ts         # the note DROP COLUMN stores and its recovery, to generalise
  - packages/quereus-store/src/common/store-module-alter-column.ts   # type, collation, NOT NULL
  - packages/quereus-store/src/common/store-module-index.ts          # createIndex, reconcileImplicitUniqueIndexStores, rebuildSecondaryIndexes
  - packages/quereus-store/src/common/store-module-rename.ts
  - packages/quereus-store/src/common/store-module.ts                # tearDownTableStorage, closeAll
  - packages/quereus-store/src/common/store-module-schema-sync.ts    # the record of stale views, rehydrateCatalog
  - packages/quereus-store/src/common/transaction.ts                 # a commit that fails between stores
  - packages/quereus-store/README.md
  - docs/mv-backing-host.md
  - docs/store-catalog-persistence.md
difficulty: hard
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: Every case needs a crash or a failed write inside a short window, the remedy touches every schema-change path in the store and adds synced writes to each, and the project has already accepted one part of this on purpose.
----
# A store schema change is several separate writes, and nothing records that it is unfinished

A schema change on a stored table writes rows, index stores, the table's catalog entry, the view's catalog entry and the record of stale views, each separately. `rehydrateCatalog` trusts what it finds unless something durable says otherwise. In most of these paths the doubt is recorded last, or only in memory, or not at all. So a stop between two writes leaves a state the next open accepts without an error.

This is one ticket because one mechanism can cover the class. The instances below are evidence and test cases.

## Instances (2026-12-24)

Reproduced on commits 0bf6ea84c and f3ed2e78f and on tag v6.4.0, by replaying every prefix of the durable writes and reopening. "LevelDB" means also reproduced with the real plugin and a killed process. All reopen without an error.

| Interrupted change | State after reopening | LevelDB |
| --- | --- | --- |
| `alter table t drop column a` (rows rewritten, catalog entry not) | Values appear under the wrong columns. **Running the statement again, or `apply schema`, succeeds and destroys another column:** `b, c` becomes `"c1", null`. Fixed by `bug-drop-column-run-again-after-a-crash-destroys-another-column` | yes |
| `alter primary key`, `set collate` | Lookups by key miss rows and duplicate keys are accepted. A `set collate` on an indexed column can also leave an unrelated index empty and an unrelated UNIQUE unenforced. Running the statement again repairs it; that was not tried after a duplicate got in | no |
| `set data type` | Values have the new type under the old declaration, so a comparison with the old type misses them. Running it again repairs it | no |
| `add constraint … unique`, or `add column … unique` | The constraint is listed but not enforced against existing rows, permanently. Running it again is refused, and reopening does not rebuild the index | yes |
| `create index` or `drop index`, then `create index` with the same name | The new index is built over the old entries, so a range query returns a row twice and `count` and `sum` are too high | yes |
| `alter table t rename to u` | `t` is empty, the rows are unreachable, and running it again fails because the destination exists. `create table u` then opens the old rows, with columns matched by position | yes |
| `drop materialized view`, or renaming one | The view is live and empty, and queries on its source that are answered from it return nothing. At one point of a rename both names become plain tables that stop following the source | yes |
| `alter table m set maintained as` with a new column type or collation | The view serves the new body's rows under the old definition | yes |
| `alter column` on a view's source | The view keeps its old rows, because the source's entry is written before the view is named stale | yes |

Failed writes without a crash end the same way, because the failure is only logged:

- A failed catalog write (`enqueuePersist`) raises no error in the statement. After a clean close the old entry is trusted over the new rows. A failed write of the stale-view record is not tried again.
- On a provider without `beginAtomicBatch`, a commit that fails between two stores leaves source and view different. The session continues, and a clean close then writes the marker that vouches for them. A crash instead would have been safe.
- The same kind of torn commit, by a failed write or by a crash, can separate a child from its parent, and here a crash is not safe either: no foreign key is put in doubt. Run on 2026-12-31 on an in-memory provider without `beginAtomicBatch`, stopping after the first durable write of the commit. `delete from p` with `on delete cascade` left the child row without its parent. So did a transaction that deleted one child, then inserted a new parent and its child. After reopening, `foreign_key_info('c')` says `verified = 1`, and `select id from c where not exists (select 1 from p where p.id = c.pid)` returns nothing instead of the orphan. The missing clean-shutdown marker already puts every view in doubt after such a crash, and could do the same for foreign keys between stored tables.
- After `StoreModule.closeAll()`, a module that is used again keeps the clean-shutdown marker it just wrote, so a later crash is trusted. This needed a non-atomic provider.
- If the same files are opened by an atomic provider, then a non-atomic one, then an atomic one, the old durable list outranks the newer marker. `docs/mv-backing-host.md` § Rejected alternatives says this cannot happen.

## The accepted tradeoff no longer holds

The `NOTE:` at the end of `alterAddColumn` and the store README accept the window in row-rewriting changes on the grounds that rows and catalog differ only "until the statement is re-run". For `drop column` running it again was what destroyed the data, and that statement now has a note. For the others the table above shows wrong results until somebody runs the statement again, and nothing tells the user to. The NOTE names the remedy proposed here, a durable note covering the whole rewrite.

## Proposed change

Before its first write, a multi-write change durably records what it is about to make doubtful. It clears the record after its last write succeeds. A failure or a stop leaves the record in place, and both `rehydrateCatalog` and `closeAll` respect it.

- **Views** named in the record are recomputed at the next open. The engine's `beforeRefill` import option already does this for one case.
- **Indexes**, including the hidden ones behind UNIQUE, are cleared and rebuilt. A build never assumes that the store it opens is empty.
- **Row rewrites** cannot be undone by a flag alone, because the reader has to know which layout the rows have. On an atomic provider the rows, index entries and catalog entry can go in one atomic batch, which removes the window. On the others, the record has to say which side of the rewrite the rows are on, and how to do that is the main open question.
- **A table rename** records both names, so that a reopen can finish the move or undo it.
- **`closeAll`** does not vouch for anything still in the record, nor after a commit that failed partway.

One atomic batch for every change was considered as the whole answer. It does not cover providers without atomic batches, index builds too large to hold in memory, or renames that move directories.

## The test that defines done

A table-driven test that runs each kind of schema change against an in-memory provider, logs every durable write, reopens from every prefix and compares each view, index and constraint with a fresh computation. It should also fail each write once and continue. `mv-rehydrate-adopt.spec.ts` already does this for the writes of a rehydrate (`a crash after any write of a rehydrate …`), and that test can be generalized. A throwaway version with 69 scenarios on four configurations (atomic or not, wrapped or not) was 464 lines and ran in about 30 seconds. The provider must refuse writes after close and refuse a rename onto a store that is not empty, as LevelDB does.

## Cost

- **At run time:** one or two extra synced catalog writes per schema change. Ordinary inserts, updates and deletes are unaffected.
- **In code:** every path in the file list changes, so the plan should split it. `drop column`, the case that destroyed data, was split off and is done. The hidden UNIQUE indexes could follow.
- **For users:** an interrupted change makes the next open slower, because views and indexes are rebuilt.

## Documentation to correct with it

- `packages/quereus-store/README.md`: the "until the statement is re-run" tradeoff, and the claim that a stale index entry "can never manufacture a result".
- `docs/store-catalog-persistence.md`: the leftover of an interrupted rename is called "visible, droppable". It is a live empty view, or an empty table whose rows are unreachable.
- `docs/mv-backing-host.md`: a crash during a source change is said to lose both writes, but the source's entry can already be on disk.

## Related

- `bug-drop-column-run-again-after-a-crash-destroys-another-column` fixed one row of the table above. Build on what it does for row rewrites: `dropped-column-note.ts`, and § Dropping a column in `docs/store-catalog-persistence.md`. It left three things for this ticket. A session that declares the table again with `create table if not exists`, instead of loading the catalog, can `create index` over the old entries of a narrowed index. The stores of the indexes a drop removes stay behind if it is interrupted, on every provider, and a later `create index` with one of those names keeps their old entries beside its own, as in the `create index` row of the table above (measured: 4 entries for 2 rows). And after `alter table m set maintained as` with fewer columns, a stop between the last write of the column drop and the view's own entry leaves the view unable to load ("output shape changed incompatibly"); it stays as a plain table.
- `bug-uncommitted-attach-is-adopted-with-old-rows` and `bug-source-written-while-its-view-is-not-loaded` are about the same record of stale views. The first has landed. It added `TransactionCallbacks.beforeWrite`, which lets a commit wait until a doubt is durable, and uses it for attaches. The attach that changes a column's type or collation, listed above, is still open: it commits its rows early, before the view is on the record.
- `debt-store-atomic-batch-bounded-memory` limits how large one atomic row rewrite may grow.
- `bug-schema-change-lost-when-app-closes-without-closing-the-store` is about writes still queued at an ordinary exit.
- `store-saves-doubt-before-a-schema-change-writes` covers one more thing a stop in these windows loses: that a CHECK, foreign key or NOT NULL was not checked against the rows. It saves the names before the change writes, and drops them at the end of the next statement that changes the schema, or at a clean close. So they protect against a stop, not against a failed write. After `set data type` has converted the rows and the write of the catalog entry fails, the session continues, the names are dropped, and the next session trusts a CHECK over the converted rows (run on an in-memory provider, 2026-12-31). The same follows for an unverified NOT NULL when `rename column` has written the entry and the write of the statistics fails (read from the code, not run). If this ticket's durable record of a running change is built, those names could move into it.
