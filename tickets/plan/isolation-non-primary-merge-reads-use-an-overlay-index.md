----
description: Under the isolation layer, two common operations re-read every row the current transaction has already changed in a table: any read by a non-primary column, and any insert or first update on a table with a uniqueness rule. Work inside one large transaction therefore grows with the square of its size; a consumer measured 22 seconds of a 5,000-row delete in the first of these alone.
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/isolated-table.ts (`collectOverlayDelta` and its `NOTE:` proposing this change, called from `mergedSecondaryIndexQuery` and `mergedUnorderedQuery`; `findOverlayUniqueConflict`; `findUnderlyingUniqueConflict` for the existing point-probe pattern)
  - packages/quereus-isolation/src/isolation-module.ts (`createOverlaySchema`: the overlay copies the table's indexes and uniqueness rules, each narrowed to rows that are not deletion markers)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter`: the existing hand-built index seek)
  - packages/quereus-isolation/src/overlay-rows.ts (`makePkKeySerializer`: the one recipe for "same row?")
  - docs/design-isolation-layer.md (§ Index Scan Merge; § Non-PK UNIQUE Conflict; § Trade-offs, which records both scans as accepted while the overlay is small)
----

# Isolation: no full scan of the transaction's staged rows per read or write

Reported by SiteCAD (its ticket `quereus-cascade-actions-make-a-large-delete-quadratic`), measured there against quereus 5.5.0 and `@quereus/isolation` 5.6.1; the cited code is unchanged at 5.7.1 and the measurements were reproduced at 5.7.1 (below). Siblings from the same report: `fk-cascade-actions-batch-per-statement` and `isolation-declared-unique-check-scans-committed-table`. The first of those removes the reads that made the reported delete slow; this ticket removes the cost of each such read, for every workload.

## Terms

The *overlay* is the in-memory table the isolation layer keeps per connection per table, holding the rows the current transaction has inserted, updated or deleted. A deleted row is kept there as a *tombstone*: a row carrying the primary key and a marker. A *merged read* combines the overlay with the committed table: committed rows whose primary key appears in the overlay are hidden (*shadowed*), and the overlay's live rows are added.

## What happens

Two sites read the whole overlay on every call. Both were accepted on the premise that an overlay is small: the code `NOTE:` at the first says so, and docs/design-isolation-layer.md § Trade-offs says of the second "Phase 1 always scans the (small) overlay in full". An overlay is not small in a bulk load or a bulk delete done in one transaction.

**Reads: `collectOverlayDelta`.** It runs on every merged read that is not driven by the primary key (a secondary-index read, or a read with no describable order). It reads every overlay row to build two things: the set of all modified primary keys, used to shadow committed rows, and the list of live overlay rows that fall inside the read's constraints. The site's own `NOTE:` foresees the problem and proposes the fix: "if isolation-write volume ever makes overlays large and this shows up hot, retarget to an overlay index with the same key columns when one exists, keeping this full scan as the fallback for underlying-minted index names no overlay index matches."

**Writes: `findOverlayUniqueConflict`.** It runs for each uniqueness rule on every insert and on the first update of each row in the transaction (a later same-key update is skipped unless a constrained column changed). It reads every overlay row looking for a live row with the same values in the constrained columns.

In both cases one operation costs time proportional to the number of rows already staged, so N operations cost N²/2.

## Measurements

**Consumer's.** A table `Entity` with a self-referencing `component_id references Entity(id) on delete cascade` and five other child tables cascading from it, each referencing column indexed. One transaction deletes N rows; each delete causes reads of `Entity` by `component_id`. Isolation over memory, per deleted row: 0.67 ms at N = 1,000, 0.96 ms at 2,000, 1.73 ms at 4,000 (6.9 s total); without isolation 0.17–0.25 ms, flat. In the full application (10,000 rows), `collectOverlayDelta` took 22.0 s of 74.3 s of statement time, and garbage collection another 13 s, some of which is likely this scan's allocation (not measured separately).

**Reproduced at 5.7.1** (single runs, wall-clock):

- Same schema, `component_id` null in every row: 0.59 / 1.00 / 1.75 ms per deleted row at N = 1,000 / 2,000 / 4,000. Each deleted row causes **two** overlay scans, not one: the cascade's `delete from Entity where component_id = ?`, and an earlier `select * from Entity where component_id = ?` that the executor runs to look for a blocking `restrict` key. At N = 4,000 the two scans are 1.47 ms of the 1.75 ms.
- A table `T (id integer primary key, g integer, u integer, v text)` with an index on `g`, 2,000 committed rows left untouched, S rows inserted earlier in the same transaction. ms per operation:

| Operation | S = 500 | 1,000 | 2,000 | 4,000 |
|---|---|---|---|---|
| `select id from T where g = ?` | 0.49 | 1.09 | 2.15 | 4.18 |
| `insert` with `create unique index` on `u` | 0.63 | 1.17 | 2.08 | 3.71 |
| `update … where id = ?` of an untouched row, unique index on `u` | 0.82 | 1.26 | 2.24 | 4.15 |

- The same `insert` with no uniqueness rule on the table: 0.03–0.05 ms, flat (measured at S = 250 to 2,000).
- Flat in S, so not part of this ticket: primary-key point selects, primary-key ranges, `order by id limit 1`, deletes by primary key, and commit time per staged row.
- Prototype of the read fix, as a runtime patch: keep the set of modified primary keys in memory, add to it on each overlay write, and answer shadowing from it. On the delete workload at N = 4,000 this took isolation over memory from 1.79 to 0.17 ms per row (memory without isolation: 0.155) and isolation over LevelDB from 2.59 to 0.72. The patch only handled an overlay holding tombstones; live staged rows fell back to the scan.

To reproduce the delete case: create the six tables in one schema under the isolation module over memory, index each foreign-key column, insert N `Entity` rows with `component_id` null, then in one transaction run `delete from Entity where id = ?` N times and commit. Compare per-row time across N, then with the isolation layer removed.

## The change

**Shadowing without a scan.** A merged read needs to know, for each committed row it streams, whether the overlay holds that primary key in any state. The scan collects *every* modified key rather than only those inside the read's constraints, because a row updated out of the constraint range, or deleted, must still hide its committed copy. An index seek over the overlay cannot find those rows: an updated row is indexed under its new values, and tombstones are in no overlay index at all (every copied index is narrowed to live rows; docs/design-isolation-layer.md § Overlay Table Schema). Three ways to learn the keys without a scan:

- *Keep the key set in memory* per overlay: add a key on each overlay write, rebuild by one scan after anything that removes overlay rows. Shadowing stays a set lookup at any read size. This is what the prototype measured. It relies on keys leaving an overlay only by rollback to a savepoint, by the overlay being cleared at commit or rollback, or by the overlay being rebuilt for a mid-transaction `alter table`; reading the write paths, a delete always leaves a tombstone and a key-changing update tombstones the old key, but confirm it. Costs: a second structure that every overlay write path must keep in step, and memory proportional to the overlay (the scan already allocates this set on every read).
- *Probe the overlay by primary key for each committed row* as it streams by. `findUnderlyingUniqueConflict` already does this for its candidates. No second structure, but it replaces a set lookup with an overlay query per committed row, which is slower than today for a read that returns many rows over a small overlay — the common case. It would need a switch on overlay size.
- *Index tombstones and pre-update values under their old keys.* This changes what an overlay row is and what the copied indexes cover, which the uniqueness handling depends on. Not recommended.

Recommended: the in-memory key set. Record the choice and its cost in the design document.

**Live staged rows inside the read's constraints.** When the read is driven by a secondary index and the overlay has an index on the same key columns, seek that index instead of scanning. Keep the scan as the fallback when no overlay index matches (the `NOTE:`'s case of an index name the underlying module invented for one plan), and for a read with no describable order.

**The uniqueness check on staged rows.** The overlay carries its own copy of each uniqueness rule's backing structure. Seek it for the new row's values instead of scanning, and keep the existing per-row match on whatever comes back. Not prototyped; the sibling `isolation-declared-unique-check-scans-committed-table` found that a memory table answers such a seek for a rule written in the table definition when asked by the structure's name, which is the same question on the committed side.

The read change and the write change touch different functions and can be separate implement tickets.

## Edge cases & interactions

- A row updated out of the read's constraint range, a row updated into it, and a deleted row. Each needs a test: these are the wrong results a faster path would introduce.
- The key set after a rollback to a savepoint, after a failed statement (which rolls back a statement savepoint), after commit and after rollback, and after a mid-transaction `alter table` or index change rebuilds the overlay. An overlay marked unusable by another connection's schema change must still raise before the set is consulted.
- The key set must use `makePkKeySerializer`, the one recipe for row identity (collation, NULL components of a key, types that compare by meaning rather than by stored text). A local copy drifting from it is how an earlier shadowing bug got in.
- A seek sent to the overlay is a request, not a contract: the overlay did not negotiate the read's constraints, so the constraint matcher must still run over what the seek returns (docs/design-isolation-layer.md § Which index is being scanned). This covers columns whose type compares by meaning (durations, JSON), which the memory module cannot seek, and a scan-only overlay module supplied by the host (`IsolationConfig.overlay`), which may answer any seek with the whole overlay.
- Matching an overlay index to the read's index: same key columns in the same order, same per-column collation and direction (`NOTE:` near line 1165 on a key column with no collation in the index description).
- Kinds of constraint beyond a single equality: a prefix of a multi-column index, ranges, a list of keys (`in (…)`, which the sibling's batched cascades would produce), and a module-specific seek the overlay cannot interpret. Each either maps onto an overlay seek or falls back to the scan; say which.
- The overlay rows must still come out in the order the merge expects (it sorts them today; a seek's order is the overlay's, not the underlying's).
- For the uniqueness check: a uniqueness rule limited by a `where` condition, the collation the rule is enforced under versus the collation the overlay's structure is keyed under (the same question `canSeekForConstraint` answers for the committed side), NULL in a constrained column, and the writer's own row being excluded.
- Reads of committed data only, and transactions with no writes, do not take these paths; confirm they are unaffected.

## TODO

- Reproduce the two tables above and record the baseline; add them to the benchmark suite if one covers isolation by then (`feat-bench-isolation-and-sync-suites` is in backlog).
- Confirm the key-set premise (when keys leave an overlay) and settle the shadowing approach; write the implement ticket(s) with the tests above.
- Target: per-operation time flat in the number of staged rows for an indexed read and for an insert under a uniqueness rule, as it already is for primary-key reads.
- Update the `NOTE:` at `collectOverlayDelta` and docs/design-isolation-layer.md (§ Index Scan Merge, § Non-PK UNIQUE Conflict, § Trade-offs) to describe the new paths.
