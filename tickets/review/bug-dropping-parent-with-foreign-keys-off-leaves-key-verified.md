description: Dropping a table that other tables' rows still point at, and then creating it again, left those foreign keys marked as holding, so queries could silently leave out the rows that lost their parent. The drop now marks those keys as not known to hold.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/manager.ts (`markForeignKeysOrphanedByDrop`, called from `dropTable`)
  - packages/quereus/src/core/database.ts (`_transactionWroteTable`)
  - packages/quereus/test/logic/41.20-fk-written-unchecked-is-unverified.sqllogic
  - packages/quereus/test/alter-table-conformance.spec.ts
  - docs/module-capabilities.md (§ Constraint verification state, "What schema changes mark")
  - docs/schema.md, docs/sql-constraints.md, docs/mv-backing-host.md (one sentence or clause each)
difficulty: medium
repro: verified
severity: wrong-result
likelihood: unusual
----
# DROP TABLE marks the foreign keys it can orphan

The engine records, per foreign key, whether every stored child row is known to have a parent ("verified"), and the optimizer draws conclusions only from verified keys. `DROP TABLE` of a parent did not touch that record. Once a table of the same name existed again, the optimizer trusted a key whose rows had no parent.

## What changed

`SchemaManager.dropTable` calls a new private method, `markForeignKeysOrphanedByDrop`, after the guard that refuses a drop while child rows reference the table, and before `module.destroy`. It marks other tables' foreign keys that reference the dropped table:

- with `foreign_keys` off, all of them, because nothing looked at the child rows;
- with it on, those whose child table the open transaction wrote, because a rollback can bring back rows the guard did not see while the drop stays;
- none when `Database._areDropReferenceGuardsWaived()` is true (the primary-key rebuild's internal drop, a failed `apply schema`'s unwind, an unfinished catalog import).

`Database._transactionWroteTable` now also answers true for writes logged before the transaction renamed the table. Its four older callers decide whether a stored materialized view can be adopted without a refill, and all treat true as "do not", so they can only become more cautious.

## Tests added

In `41.20-fk-written-unchecked-is-unverified.sqllogic` (runs on memory and, with `--store`, on the store):

- `p5`/`c5`: parent dropped with checking off, then recreated. The key reads unverified and the anti-join counts the orphan.
- `p6`/`c6`: checking on, child rows deleted and parent dropped in one transaction, rolled back. Same two assertions.
- `p7`/`c7`: as `p6`, with the child renamed after its delete. Covers the `_transactionWroteTable` change.
- `p8`/`c8`: checking on, the child's delete already committed. The key stays verified; pins that the rule does not mark every drop.

In `alter-table-conformance.spec.ts`:

- `leaves a FOREIGN KEY into the rebuilt table verified, with checking off`: the primary-key rebuild's internal drop marks nothing. It is here and not in the sqllogic file because memory and the store re-key in place and never reach that drop; only a module without `alterTable` does. With the waiver patched out in a script, the same statements leave the key unverified.

## Validation run

- `packages/quereus`: every spec file, run in parallel shards instead of through `yarn test` (same files, without `--bail`), with `performance-sentinels.spec.ts` alone afterwards. No failures, and no existing expectation changed. `run lint` passes.
- `docs:check` passes.
- Store mode: 41.20, plus the logic files whose names start with 10.1, 41, 50 or 51. No failures. The rest of the store-mode logic suite was **not** run.
- `@quereus/store` and `@quereus/isolation` own suites, after rebuilding the engine's `dist`. No failures. Other packages' suites were **not** run.
- A throwaway script on memory also gave the right answer for: a new parent arriving by rename, a savepoint rolled back, a savepoint released and then the transaction rolled back, a child renamed twice, a parent renamed before its drop, a maintained table as the parent, and a maintained table as the child. A self-reference, an unrelated drop and a delete undone by `rollback to` marked nothing. None of these has a permanent test. The `apply schema` path (case 2 of the original ticket) was not re-run after the change; it issues an ordinary `DROP TABLE`.

## Known limits, for the reviewer to weigh

- **The mark can be more cautious than needed.** With checking off, dropping a parent whose child is empty still marks the key. A commit of `begin; delete from c; drop table p; commit` leaves it unverified, as does a module refusing the drop after the mark. Answers stay correct; an optimization is lost.
- **A renamed table's old name.** If a new table takes the name a renamed table had, the change log cannot tell their writes apart, so `_transactionWroteTable` answers true for both. The comment on it says so.
- **Unfinished catalog import, read from the code and not run.** When a materialized view fails to import, its half-built table is dropped with the guards waived, so nothing is marked. A child table loaded from storage then keeps a verified key to a table that does not exist, and creating a table of that name would let the optimizer trust it. The drop does not cause this: the same holds whenever a parent fails to load. It belongs with `bug-reopened-store-forgets-which-rules-are-unverified` (in `plan/`), if it is confirmed. To confirm: reopen a store holding a child that references a materialized view whose import fails, create a plain table under the view's name, and run the anti-join.
- **External writes reported with `captureChanges: false`** are not in the change log, so the transaction condition does not see them. The ingestion seam's marks are the subject of `feat-ingestion-seam-marks-broken-constraints` (backlog).
