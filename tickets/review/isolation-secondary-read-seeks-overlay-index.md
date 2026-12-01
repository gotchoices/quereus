description: Under the isolation layer, a read by an indexed non-primary column now looks up the transaction's staged rows in the staged-row table's own copy of that index instead of scanning every staged row, so such a read costs the same however much the transaction has already written. Review the change for correctness of the cases where it seeks and the cases where it still scans.
prereq: isolation-overlay-modified-key-set
architecture: docs/design-isolation-layer.md#index-scan-merge
files:
  - packages/quereus-isolation/src/overlay-seek.ts (new: `planOverlayIndexSeeks`, `keyHonorsCollation`)
  - packages/quereus-isolation/src/isolated-table.ts (`collectOverlayDelta`, new `overlayCandidates`, `enforcementCollationsAreSeekable` now calls `keyHonorsCollation`, doc comments on `mergedSecondaryIndexQuery` / `buildConstraintMatcher` / `queryOverlayAsMergeEntries`)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter(index, prefix)` binds a leading key prefix; new `indexKeyOf`)
  - packages/quereus-isolation/src/isolation-module.ts (doc comment on `createOverlaySchema` only)
  - docs/design-isolation-layer.md (§ Read Operations step 4, § Why the Overlay Must Have Matching Indexes, § Index Scan Merge, § Which index is being scanned, § Trade-offs)
  - packages/quereus-isolation/test/secondary-read-overlay-seek.spec.ts (new)
  - packages/quereus-isolation/test/pk-probe-unfiltered.spec.ts, packages/quereus-isolation/test/key-set-seek-merge.spec.ts
----
# Review: a merged secondary-index read seeks the overlay's matching index

## What changed

*Overlay*: the per-connection memory table holding the transaction's staged rows; its schema copies every secondary index under the same name and key columns, narrowed to live rows. *Window*: the constraints the underlying negotiated for the read, which `buildConstraintMatcher` re-applies to overlay rows.

`collectOverlayDelta` used to full-scan the overlay on every merged secondary or unordered read to collect the staged live rows inside the window. It now reads candidates from `overlayCandidates`, which runs the seeks `planOverlayIndexSeeks` returns, or the full scan when it returns `undefined`. Every candidate still goes through the tombstone skip, the tombstone-column slice and the window matcher, unchanged. The key-index snapshot is still taken before candidates are read.

`planOverlayIndexSeeks` (overlay-seek.ts) returns seeks only when:

- the access path is `kind: 'index'`, role `secondary`, plan `eqSeek` or `multiSeek`;
- the overlay schema has an index with exactly the path's name (case-sensitive) whose key columns equal the descriptor's (column, order, `desc`, collation with `undefined` read as BINARY);
- the EQ constraints bind a leading prefix of the key. The prefix stops at the first column that `seeksAsWindowCompares` rejects: a semantic-ordering type (TIMESPAN, JSON), a column whose descriptor collation is unset while its declared collation is not BINARY (the window would compare under the declared one, the overlay BTree under BINARY), or a collation-blind text type under a non-BINARY collation (`keyHonorsCollation`). A zero-length prefix falls back to the scan.

Seek shape (`seekPrefixes`): when every prefix column has exactly one value, one seek binds them all (eqSeek on a full key or a prefix). Otherwise (an `in (…)` list on some column), one seek per distinct leading-column value, other columns left to the window. eqSeek and multiSeek go through the same rule; the planner's eqSeek always has one value per column, so it always takes the first branch. NULL values are never seeked (all-NULL gives zero seeks, which is correct because the window rejects NULL). Only exact duplicate values collapse (a `Set`). With more than one seek, rows are deduplicated by primary key using `keyIndex.keyOf`, the key index's serializer.

Small related changes:

- `makeSecondaryIndexEqSeekFilter(index, prefix)` now takes the values for a leading prefix. The two UNIQUE-check callers pass `indexKeyOf(seekIndex, newRow)`, the full key, so their behaviour is unchanged. The descriptor's `unique` is now `index.unique === true` instead of always `true`. Nothing on this direct `query()` path reads it; `equalitySeekKeyColumns` reads it only for planner-built scans.
- `enforcementCollationsAreSeekable` (the UNIQUE check) now calls `keyHonorsCollation`, so it and the read path share one per-column collation test. Its logic is unchanged, as is the order of its checks.

## Measured (scratch script, deleted)

Table `T(id pk, g, v)` with an index on `g` and 2,000 committed rows; S rows staged earlier in the transaction; `select id from T where g = ?`, averaged over 400 reads:

| S | before | after |
|---|---|---|
| 500 | 0.41 ms | 0.09 ms |
| 1,000 | 1.15 ms | 0.13 ms |
| 2,000 | 2.37 ms | 0.12 ms |
| 4,000 | 5.81 ms | 0.15 ms |

Cascading delete: `Component` ← `Entity(component_id on delete cascade, parent_id self-reference on delete cascade)` ← five child tables, everything staged in one transaction (S entities), then 100 `delete from Component where id = ?`, each cascading to two entities. Per deleted entity: before 0.61 / 1.35 / 2.54 / 5.14 ms, after 0.32 / 0.39 / 0.35 / 0.42 ms at S = 500 / 1,000 / 2,000 / 4,000. This is not the plan ticket's exact schema (that one measured 1.75 to 0.17 ms in its prototype); mine is reconstructed from the description.

## Partial-index question (from the implement ticket)

The question was whether the full-scan fallback lets in a staged row that fails a partial index's predicate when the planner picked that index and dropped the predicate's residual. It does not reproduce. Neither built-in backend ever plans a partial index: the memory module skips them (`packages/quereus/src/vtab/memory/module.ts` ~1274), and so does the store (`packages/quereus-store/src/common/store-module-access-plan.ts` ~1468). A probe with `create index ix on t(g) where active = 1` and `where g = 5 and active = 1` planned a primary scan plus Filter, with the plain memory module and through isolation alike. So no backlog bug was filed. The seek path skips staged rows outside the predicate, as the underlying's partial index skips committed ones; only a third-party underlying that plans partial indexes could see the two paths differ. This is recorded in the doc's § Index Scan Merge.

## Tests added

- `secondary-read-overlay-seek.spec.ts`, using a `CountingMemoryModule` overlay with 1,000 staged rows. The first three tests use `stageThenRead`: insert one row, run the read once (this builds the key index), stage the rest, then count the overlay rows a second run yields. If a write path discarded the key index, that second run would rebuild it with a full scan, and the count would show it.
  - *an equality read yields only its matching staged rows* is the regression guard. The count must be ≤ 20 (a full scan yields 1,000), and the ids must be exact.
  - *an equality on the leading column of a two-column index seeks a key prefix* covers the new prefix branch, so the memory module must serve an `eqSeek` on a key prefix. It checks the count and exact ids.
  - *an in-list whose values are equal under the index collation returns each staged row once* covers the NOCASE `in ('a', 'A')` case, which forces two seeks and the primary-key dedupe. It checks the count and that each id appears once.
  - *a staged row moved off the read's key and back is read once* covers the moved-twice case. It asserts the plan uses `t_g`, so the secondary path really runs.
- `pk-probe-unfiltered.spec.ts`: *a staged secondary-index read returns only the in-window rows, each once*. It uses the scan-only overlay, which answers every seek with all its rows, tombstone included. It covers a point read and an `in (…)` read, and asserts both plans use `ix_v`.

Mutation checks I ran: forcing the full scan fails the three count tests (yielded 1000). Removing the dedupe fails the NOCASE test and the scan-only test (duplicate rows).

`key-set-seek-merge.spec.ts`: only a stale comment changed (it said the overlay is full-scanned).

## Validation run

`yarn workspace @quereus/isolation typecheck` is clean. `yarn workspace @quereus/isolation test` gives 472 passing. `yarn build` is OK. `yarn test` passes in every workspace with no failures.

## Known gaps / where to look hard

- **Window and seek equality must agree, or rows go missing.** The seek replaces the scan, so a seek narrower than the window loses staged rows silently. The gates are in `seeksAsWindowCompares`. Things I did not gate on: the memory overlay index compares with `createTypedComparator(logicalType, collation)` (a non-semantic type's own `compare` after a storage-class check), while the window uses `compareSqlValuesFast(collation)`. I believe they agree for every built-in non-semantic type, and the memory module's own seeks already rely on that for ordinary SQL, but I did not prove it type by type. The existing cross-type key-set test (REAL keys against an INTEGER column) passes through the seek.
- **Not directly tested:** the NULL-seek-value skip (a literal NULL is already removed at plan time; a bound `?` = NULL would give zero seeks); the gate for a collation-blind type under NOCASE; the gate for an unset descriptor collation over a NOCASE column. The fallback cases (lamina-style minted names, TIMESPAN windows, `store-semantic-index-window-overlay`, range and multi-range plans) are covered only by the existing tests, which pass.
- **The prefix truncates instead of falling back** when a later key column fails the gate. For example, index `(a, d timespan)` with `a = ? and d = ?` seeks on `a` alone. This still meets the ticket's rule that no semantic-ordering column is seeked, but it is a reading of that rule, not its wording.
- **One extra gate beyond the ticket's list:** the collation check described above.
- **Tripwires left as `NOTE:`s:** range plans keep the full scan (the doc comment on `planOverlayIndexSeeks`). A read that finds the key index stale scans twice, once to rebuild it and once for its own candidates (in `collectOverlayDelta`; this note was carried over from the previous ticket and reworded).
- `tickets/.garden-report.md` shows as modified in the tree. That was not this ticket.
