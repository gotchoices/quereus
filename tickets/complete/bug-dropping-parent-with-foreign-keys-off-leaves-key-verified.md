description: Dropping a table that other tables' rows still point at, and then creating it again, left those foreign keys marked as holding, so queries could silently leave out the rows that lost their parent. The drop now marks those keys as not known to hold.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/manager.ts (`markForeignKeysOrphanedByDrop`, called from `dropTable`)
  - packages/quereus/src/core/database.ts (`_transactionWroteTable`)
  - packages/quereus/test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic
  - packages/quereus/test/alter-table-conformance.spec.ts
  - docs/module-capabilities.md (§ Constraint verification state, "What schema changes mark")
  - docs/schema.md, docs/sql-constraints.md, docs/mv-backing-host.md
----
# DROP TABLE marks the foreign keys it can orphan

The engine records, per foreign key, whether every stored child row is known to have a parent ("verified"), and the optimizer draws conclusions only from verified keys. `DROP TABLE` of a parent did not touch that record, so once a table of the same name existed again the optimizer trusted a key whose rows had no parent.

`SchemaManager.dropTable` now marks other tables' foreign keys that reference the dropped table, before the module destroys it:

- with `foreign_keys` off, all of them, because nothing looked at the child rows;
- with it on, those whose child table the open transaction wrote, because a rollback can bring back rows the drop's check did not see, while the drop itself stays;
- none when the drop guards are waived (`Database._areDropReferenceGuardsWaived()`).

`Database._transactionWroteTable` also counts writes logged before the transaction renamed the table.

## Review findings

**Code: no defect found, no source change made.** Read `markForeignKeysOrphanedByDrop`, its place in `dropTable`, the shared marking helper, the change-log lookup, and the four older callers of `_transactionWroteTable` (all treat true as "do not adopt", so the wider answer only makes them more cautious). The new method reuses the existing reverse foreign-key index and marking helper, and adds no scan.

**Behaviour probed with throwaway scripts on the memory module, all correct** (key unverified, orphan counted): child rows removed by `on delete cascade`, nulled by `on delete set null`, nulled by `insert or replace`, nulled by an UPDATE; the parent recreated inside the same transaction; the delete before a savepoint and the drop after it; the child renamed and a new table created under its old name; names in mixed case. With two foreign keys on one child, only the one to the dropped table is marked. A self-referencing table drops cleanly. Adding a foreign key over uncommitted rows, which could have had the same rollback problem, is already refused.

**Tests: kept as they are, none added.** Each new case pins a separate branch of the rule. The probes above reach the same branches, so they would not earn a permanent test.

**Docs: accurate.** Read the four changed passages against the code, and searched the other docs for statements about `DROP TABLE` and `_transactionWroteTable`; none contradicts the change. `docs:check` passes.

**Found, major, already owned by an open ticket.** The handoff's unconfirmed "unfinished catalog import" limit is real and wider than described: a store-held child whose parent is not there after a reopen (for example, a parent in the memory module) keeps a verified key, and queries go wrong once a table of that name exists. No failed import is needed. Reproduced and added as an arm of `bug-reopened-store-forgets-which-rules-are-unverified` (`plan/`). This change does not cause it.

**Noted, not filed.**

- The mark is more cautious than needed in some cases (an empty child with checking off, a committed transaction, a drop the module then refuses). Answers stay correct. Already recorded in `docs/module-capabilities.md`; no further tripwire needed.
- Deleting a freshly inserted child row, dropping its parent, then `rollback to` a savepoint before the delete makes `commit` fail. Refusing is right, because the restored row has no parent, but the message names a failed memory-table connection and not the foreign key. Only the wording is wrong, in an unusual sequence, so it is below the filing bar.
- External writes reported with `captureChanges: false` stay invisible to the transaction condition. Owned by `feat-ingestion-seam-marks-broken-constraints` (`backlog/`).

**Validation.** No failures anywhere.

- `packages/quereus`, memory: every spec file, in parallel shards, with `performance-sentinels.spec.ts` run alone afterwards.
- `packages/quereus`, store mode: the whole logic suite (413 passing, 7 pending), which the implement stage had run only in part. Other store-mode spec files were not run.
- `@quereus/store` and `@quereus/isolation`: full suites.
- Lint for `packages/quereus`, including the type check of its test files.
- Not run: the test suites of the other packages, and `apply schema` over a dropped parent, which issues an ordinary `DROP TABLE`.
