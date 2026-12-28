description: If saving rows from another device is interrupted partway, the automatic retry sees the rows already there and skips the rest of the work, so materialized views and indexes stay wrong while sync reports success.
architecture: docs/mv-ingestion.md
files:
  - packages/quereus-store/src/common/store-table.ts              # applyExternalRowChanges: separate writes, and the identical-row skip
  - packages/quereus/src/core/database-external-changes.ts        # ingestExternalRowWriteBatch: rows first, derived effects after
  - packages/quereus-sync/src/sync/store-adapter.ts               # writeTableRows
  - docs/mv-ingestion.md
  - docs/sync-transactions.md                                     # says re-applying after a crash is safe
difficulty: hard
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: The case that needs no crash requires a CHECK on a maintained table that incoming rows can break, and naming views before every incoming batch adds a synced catalog write to the sync path.
----
# Rows that arrive by sync are durable before the indexes and views derived from them

`StoreTable.applyExternalRowChanges` writes an incoming row straight to storage, then its index entries as separate writes, even when the provider can batch them. View maintenance runs afterwards in its own transaction. If anything stops between those steps, the sync position correctly stays where it was and the batch is sent again. But `applyExternalRowChanges` treats a row identical to the stored one as nothing to do: it touches no index and reports no change, so views are not maintained either. The retry reports success, and the gap is permanent.

## Reproductions (2026-12-24, in-memory providers, commits 0bf6ea84c and d6b5a3aa7, and tag v6.4.0)

**A view rejects a row; no crash involved.** On device B, a maintained table over synced table `t` has `check (v < 100)`. Device A inserts a row with 300 and B pulls.

- The first pull fails with "CHECK constraint failed". Nothing retries on a timer; the next reconnect pulls again and reports success.
- Storage has the row, but every view effect of that batch is lost, including valid rows and views unrelated to the CHECK.
- The views are not marked stale. Queries on `t` that the optimizer answers from a view miss the rows too. It lasts across a clean close and reopen, until each view is refreshed.

**A crash before the views commit.** On an atomic provider (LevelDB, IndexedDB), the reopened store trusts the view's stored rows, and the retry changes nothing. A non-atomic provider recomputes views after a crash and is correct.

**A crash between a row and its index entry.** On both kinds of provider, a lookup through the index misses the row for good. If the index enforces a UNIQUE, a second row with the same value is then accepted. A crash while a new device downloads its first copy leaves the same gap after the download resumes and completes.

`docs/sync-transactions.md` calls a re-applied batch safe because the operations are idempotent. That holds for the rows, not for what is derived from them. `docs/mv-ingestion.md` describes the lost derived effects, but only guards failed database-wide assertions against it.

## Expected

After a retry reports success, every index and view agrees with the table.

Two parts are needed:

- **Indexes:** write a row and its index entries in one batch. An atomic provider then cannot separate them. On the others, a retry has to check the index entries of a row it finds already stored.
- **Views:** before the first incoming row is written, durably record that the views reading that table may be behind, and clear it when their maintenance commits. The store already has such a record for stale views, so a failed or interrupted batch would leave its views to be recomputed. A retry that repeats the view work for identical rows is not enough on its own, because a CHECK that failed once fails again.

## Related

`feat-ingestion-seam-marks-broken-constraints` is about incoming rows that break the source table's own rules. This ticket is about work lost after the rows are saved.
