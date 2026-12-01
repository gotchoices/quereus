description: Under the isolation layer, the uniqueness check against rows the current transaction has already staged now looks the new values up in the staged-row table's own index instead of scanning every staged row, so a large transaction's inserts and first updates no longer slow down as it grows.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus-isolation/src/isolated-table.ts (`findOverlayUniqueConflict`, `overlaySeekIndex`, `underlyingSeekIndex`, `seekableUniqueIndex`, `enforcementCollationsAreSeekable`, module-level `overlayUniqueConstraintFor`)
  - packages/quereus-isolation/src/isolation-module.ts (`createIndex` doc comment)
  - packages/quereus-isolation/test/counting-memory-module.ts (shared test helper)
  - packages/quereus-isolation/test/isolation-layer.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts (comment rename only)
  - docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict, § Trade-offs)
----
# Isolation: the uniqueness check on staged rows seeks instead of scanning

## Terms

*Overlay*: the per-connection, per-table memory table holding this transaction's staged rows. *Tombstone*: an overlay row marking a deletion. *Phase 1 / Phase 2*: the two halves of `findMergedUniqueConflict`. Phase 1 searches the overlay; Phase 2 searches committed rows with no overlay entry.

## What landed

Landed in `ticket(implement): isolation-overlay-unique-check-seeks-overlay-index`:

- Phase 1 (`findOverlayUniqueConflict`) runs one equality seek on the overlay's own copy of the rule's index when one resolves, else the full scan. The per-row checks (skip tombstones, skip the writer's own keys, `rowMatchesUniqueConstraint`) still run on every returned row.
- One gate for both phases: `seekableUniqueIndex(table, schemaIndexes, tableUc, baseUc)`, with the collation half split out as `enforcementCollationsAreSeekable`. Phase 2 reaches it through `underlyingSeekIndex`, Phase 1 through `overlaySeekIndex`.
- `overlayUniqueConstraintFor` finds the overlay's copy of a rule by `derivedFromIndex`, else `name`, else an unnamed rule with the same columns; no single match means the full scan. It is resolved per call, uncached, because index DDL and ALTER change the overlay schema mid-transaction.
- Measured with a scratch script (5,000 committed rows, 100 runs per cell): an insert with 4,000 rows already staged went from 6.16 ms to 0.058 ms, and a first update from 7.28 ms to 0.094 ms. That is flat, at the cost of the same insert into a table with no uniqueness rule.
- docs/design-isolation-layer.md describes Phase 1's seek, the shared gate, and the cases where a scan remains.

## Review findings

**Diff read first**, before the handoff: the source change, both new tests, the helper, the docs and the store comment rename.

**Correctness, checked and sound:**
- Column positions: the overlay schema is the base columns plus a trailing tombstone column (`createOverlaySchema`), so `makeSecondaryIndexEqSeekFilter(seekIndex, newRow)` builds the right key from a base-shaped row.
- Overlay index contents: `createOverlaySchema` / `createOverlayIndexSchema` copy every index with its name, columns and per-column collation, and narrow the predicate with `tombstone = 0`. So the seek returns only live staged rows inside a partial rule's scope, and an index-derived rule's overlay index has the rule's collation.
- Collation gate: the gate tests the base rule's enforcement collation, not the overlay index's actual keying. For the memory overlay these agree: a declared rule's `_uc_*` index is keyed under the enforcement collation (implementer's probe), and an index-derived rule's copied index carries its own COLLATE. A host overlay is bound by the `getUniqueConstraintIndex` contract. The NOCASE test pins this: a too-narrow window would leave the catch to the overlay's own enforcement, whose error names `_overlay_t_…`.
- Types compared by meaning rather than spelling (durations): the gate passes a BINARY timespan rule straight through, so the seek has to find `'PT1H'` when probing `'PT60M'`. A scratch probe (deleted) staged `'PT1H'` and inserted `'PT60M'` in one transaction, for both a declared `timespan unique` and a `create unique index`. Both were rejected by the merged check (the error names `t (d)`, not the overlay), so the memory overlay index compares these values by meaning.
- Stale or mismatched rule copies after ALTER, DROP INDEX or a savepoint rollback: a missing copy or index sends Phase 1 to the full scan. A copy matched by name but over different columns is rejected by `indexCoversExactly(index, baseUc.columns)`.
- NULL probe values: the seek may return nothing or extra rows. `rowMatchesUniqueConstraint` rejects NULLs either way, the same as Phase 2 before this change.

**Fixed in this pass (minor):**
- Two comments said the merged check "only scans the underlying". This was already untrue, since Phase 1 searched the overlay, and it now also misstates why forwarding a mid-transaction index matters. Reworded the `IsolationModule.createIndex` doc (point 2): the merged check's overlay phase can seek only an overlay copy of the index, and the overlay's own enforcement needs that copy. Also reworded the test comment on "a PARTIAL unique index created mid-transaction…" in isolation-layer.spec.ts.
- Removed `findUnderlyingUniqueConflict`'s unused `tombstoneIndex` parameter. It predates this ticket, but the change touched both call sites.
- The handoff said the sibling ticket `isolation-secondary-read-seeks-overlay-index` had been told to reuse the new helper, but its text still said "if that ticket landed first". It now names `CountingMemoryModule` in `test/counting-memory-module.ts`.

**Tests:** kept both new tests. The counting test is the regression guard for the seek: it fails with the overlay seek disabled (2,000 rows yielded) and covers both index branches. The NOCASE test pins seek-window soundness for a collated rule, as described above. The helper replaces an inline duplicate, so the code is DRYer. Added no further tests: the duration probe confirmed existing behaviour of the memory module rather than a defect, and the isolation suite already has a duration UNIQUE case (isolation-layer.spec.ts ~6107).

**Docs:** read the changed sections of docs/design-isolation-layer.md (Phase 1, "When a phase may seek", the same-key gate rationale, Trade-offs). They match the code.

**Size:** `wc -l packages/quereus-isolation/src/isolated-table.ts` gives 2,564 lines. Updated the count in the existing `debt-oversized-source-files` backlog ticket rather than filing a new one.

**Known gaps, not filed:**
- No test covers a host overlay that lists an index in its schema but cannot seek it. The per-row checks keep any over-answer correct, and an under-answer would break that overlay's own reads too. This is a conditional concern with no current instance, so there is no ticket and no tripwire beyond the existing doc comment ("a request the overlay never negotiated").
- Major findings: none. Tripwires: none added. Accepted-tradeoff notes in the touched code: none apply.

**Validation:** `yarn workspace @quereus/isolation typecheck` is clean. `yarn workspace @quereus/isolation test`: 467 passing. `yarn workspace @quereus/store test`: 2,023 passing. `yarn build` is clean. `packages/quereus` is untouched, so its lint and logic suites were not re-run. The implementer's full `yarn test` and `yarn test:store` runs were green.
