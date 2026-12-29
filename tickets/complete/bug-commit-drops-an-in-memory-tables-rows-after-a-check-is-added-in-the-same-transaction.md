---
description: Adding a CHECK or a foreign key to an in-memory table in the middle of a transaction no longer makes the commit lose that table's rows, and a commit that cannot keep rows now fails instead of reporting success.
architecture: docs/memory-table.md
files:
  - packages/quereus/src/vtab/memory/layer/manager.ts   # commitTransaction, assertCurrentSchemaAtCommit, addConstraint, destroy
  - packages/quereus/test/logic/41.8-alter-savepoint-staged-rows.sqllogic
  - packages/quereus/test/ddl-in-transaction-validation.spec.ts
  - packages/quereus/test/vtab/coordinated-commit-sibling.spec.ts
  - docs/memory-table.md
repro: verified
---

# What changed

- `addConstraint` hands the new schema to the open transaction layers once, after whichever kind of constraint ran, so no kind can miss it.
- `commitTransaction` raises `INTERNAL` when the layer it is about to publish holds a schema object other than the table's, and rolls the connection back.
- A savepoint snapshot holding uncommitted rows is always wrapped in a pending layer and committed by the ordinary path, so its rows also survive another connection having committed first.
- `destroy` (drop table) rolls back every connection with open work, including work held only in a savepoint snapshot.
- Added in review: the two `BUSY` refusals in `commitTransaction` now roll the connection back fully (see below).

# Review findings

**Checked:** the `ticket(implement): bug-commit-drops-an-in-memory-tables-rows-after-a-check-is-added-in-the-same-transaction` diff; the surrounding commit, rebase, schema-change, rename and destroy code; connection savepoint state; how the database handles a failed commit; the documentation and comments that describe the check.

**Departure from the ticket (snapshot with another connection's commit ahead of it is rebased, not refused): accepted.** It is what already happens to a pending layer in the same position, and it keeps the rows. By reading, I also found no SQL route from such a snapshot to the "publish wholesale" fallback.

**Fixed in this pass (minor):**
- Both `BUSY` refusals cleared the pending layer but left the connection reading the discarded savepoint snapshot, while no longer counting it as open work. The change made this reachable for bare snapshots. A database-level commit hid it, because it rolls every open connection back afterwards; a caller committing a connection directly would have kept seeing the refused rows. Both now call `connection.rollback()`, as the new `INTERNAL` check does. One test was added, in `coordinated-commit-sibling.spec.ts`; these branches had none.
- Comments in the 41.8 and 41.8.1 logic files still described the old silent drop or the removed snapshot check; corrected.

**Could the new error reject a commit that used to work?** I looked for schema changes that leave a layer behind. All but `rename to` first merge committed layers into the base. Rename updates only the first registered connection's layers; from SQL a table has one registered connection, and the existing `NOTE:` in the sibling-rebase branch already covers what changes if that stops being true. Throwaway probes all committed the expected rows: rename in autocommit, in a transaction, and before `rollback to`; drop table after a savepoint; several constraint and index changes in one transaction; five refused schema changes followed by a commit.

**Major findings / new tickets:** none; nothing found was beyond an inline fix.

**New tripwires:** none; the one conditional concern (rename with several registered connections) already has its `NOTE:`.

**Tests:** the implementer's tests were kept; each `.sqllogic` case is a distinct route to the lost rows. The `destroy` change still has no test: no SQL sequence was found that behaves differently without it.

**Validation:** engine suite 11,536 passing; full store-mode suite 11,529 passing (the implementer had run only three files); isolation 491, store 2,181 and sync 879 passing; engine lint and test type check clean.
