description: Under the isolation layer, a read by an indexed non-primary column now looks up the transaction's staged rows in the staged-row table's own copy of that index instead of scanning every staged row, so such a read costs the same however much the transaction has already written.
prereq: isolation-overlay-modified-key-set
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/overlay-seek.ts (`planOverlayIndexSeeks`, `keyHonorsCollation`)
  - packages/quereus-isolation/src/isolated-table.ts (`collectOverlayDelta`, `overlayCandidates`, `enforcementCollationsAreSeekable`)
  - packages/quereus-isolation/src/overlay-key-index.ts (`OverlayKeyIndex.size`, added in review)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter(index, prefix)`, `indexKeyOf`)
  - docs/design-isolation-layer.md (§ Read Operations, § Index Scan Merge, § Trade-offs)
  - packages/quereus-isolation/test/secondary-read-overlay-seek.spec.ts, packages/quereus-isolation/test/pk-probe-unfiltered.spec.ts
----
# Complete: a merged secondary-index read seeks the overlay's matching index

## What shipped

The overlay is the per-connection memory table holding a transaction's staged rows; its schema copies every secondary index under the same name and key columns, narrowed to live rows. A merged read through a secondary index (`IsolatedTable.collectOverlayDelta`) used to full-scan the overlay to find the staged rows inside the read's window. It now takes its candidate rows from `overlayCandidates`, which runs the equality seeks `planOverlayIndexSeeks` (overlay-seek.ts) returns against the overlay's same-named index, and full-scans only when no seek plan exists. Every candidate still passes the tombstone skip and the window matcher (`buildConstraintMatcher`), so the seeks only need to return a superset of the window's rows.

A seek plan exists for a secondary `index` path walked by `eqSeek` or `multiSeek`, when the overlay declares an index of exactly that name and key, over the leading key columns bound by EQ whose seek compares the same way the window does (no semantic-ordering type, no collation mismatch between descriptor and window, no collation-blind type under a non-BINARY collation). One seek binds the whole prefix when each column has one value; an `in (…)` list seeks once per distinct leading-column value, with rows deduplicated by primary key. NULL values are never seeked. `enforcementCollationsAreSeekable` (the UNIQUE check) now shares `keyHonorsCollation` with the read path.

Measured by the implementer: with 4,000 staged rows, `select id from T where g = ?` went from 5.81 ms to 0.15 ms; a cascading delete per entity from 5.14 ms to 0.42 ms.

Review addition: `overlayCandidates` also full-scans when the plan has more seeks than the overlay has rows (`OverlayKeyIndex.size`, the count of live and tombstone rows the key index has recorded). See the performance finding below.

## Review findings

Read the diff of `ticket(implement): isolation-secondary-read-seeks-overlay-index` before the handoff.

**Correctness of the seek as a superset of the window (checked, no defect).**
- EQ handling matches the window: for `eqSeek`/`multiSeek` the window reads per-column EQ values as an IN set and rejects NULL operands and NULL row values (`buildConstraintMatcher`), so skipping NULL seeks and seeking only the leading column of a multi-value list both stay supersets. `moduleSeek` (conjunctive) is excluded.
- Comparator agreement: the overlay memory index uses `createTypedComparator(logicalType, collation)`, which ranks mismatched storage classes by class and otherwise uses the type's `compare`. Integer, bigint and boolean share the NUMERIC class, and BOOLEAN's `compare` falls back to `compareSqlValuesFast` for mixed operands, so for the built-in non-semantic types its equality agrees with the window's `compareSqlValuesFast`. I did not prove this for plugin-registered types. A plugin type with a custom `compare` that disagrees with `compareSqlValuesFast` would also make the memory module's own seeks disagree with SQL `=`, so it is an engine-wide question, not one this change introduced.
- An `order by … desc` read: `reversedIndexDescriptor` sets `reverse: true` and leaves each column's `desc` unchanged, so `sameKeyColumns` still matches and the read still seeks; the overlay rows are re-sorted before merging anyway.
- Index-name case: the plan carries the schema's spelling. A mismatch would only fall back to the scan, which is safe.
- A NOCASE column indexed without an explicit COLLATE: the index column inherits NOCASE (the NOCASE in-list test seeks), so the "descriptor collation unset" gate only trips in unusual schemas, and there it falls back to the scan safely.
- Prefix truncation at an unseekable later column (e.g. `(a, d timespan)` seeks on `a` alone): still a superset, and no semantic-ordering column is seeked. Accepted as correct.
- Partial-index question: agreed with the implementer's analysis that neither built-in backend plans a partial index; nothing to file.

**Performance (found, fixed inline).** With a large `in (…)` list against a small overlay, the seek path issued one overlay `query()` per value where the old code read a few rows. I measured it with a scratch spec (since deleted): 5,000 committed rows, 2 staged rows, `g in (…1,000 values…)` over index `t_g`, averaged over 50 reads. Results: full scan 19.3 ms, seeks 24.2 to 25.7 ms, and with the fix 20.2 ms. Fix: `OverlayKeyIndex` exposes `size`, and `overlayCandidates` scans when `seeks.length > keyIndex.size`. The pk-probe-unfiltered `in (…)` test (3 seeks, 4 overlay rows) still exercises the dedupe. Doc § Index Scan Merge and § Trade-offs updated to list this fallback.

**Tests.** I kept all of the implementer's tests. The three count tests guard the regression, and mutation checks (forcing the scan, removing the dedupe) fail them. The moved-off-and-back test is kept because the seek now depends on the overlay module keeping index entries in step with updated keys, which the old full scan never did. I added no test for the seeks-versus-rows bound: it is a cost choice, and either branch returns the same rows. The untested gates (collation-blind type under NOCASE, unset descriptor collation over a non-BINARY column) cannot be reached with built-in types in a way that would change a result; for example, DATE values are case-normalized. A test would need a contrived schema, so I wrote none.

**Docs.** `docs/design-isolation-layer.md` (§ Read Operations step 4, § Why the Overlay Must Have Matching Indexes, § Index Scan Merge, § Someone else's negotiated FilterInfo, § Trade-offs) matches the code after the review edit. `isolation-module.ts`'s `createOverlaySchema` comment is accurate.

**Code hygiene.** overlay-seek.ts (~134 lines) is small and single-purpose. The comments state constraints rather than narrate. There is no DRY regression: the per-column collation test now lives in one place (`keyHonorsCollation`).

**Tripwires.** No new ones. The implementer's NOTE on range plans keeping the full scan (`planOverlayIndexSeeks` doc) and the reworded NOTE on a stale key index scanning twice (`collectOverlayDelta`) are accurate and left as they are.

**Resource cleanup / error handling.** The candidate generators are consumed with `for await`/`yield*`, so an early return closes the overlay iterators. No new error paths.

**Validation.** `yarn workspace @quereus/isolation typecheck` is clean. `yarn build` is OK. `yarn test` passes in every workspace, with 472 passing in isolation. Lint is a no-op for this package.
