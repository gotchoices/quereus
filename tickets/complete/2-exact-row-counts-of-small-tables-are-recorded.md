description: The engine used to throw away the row count of any table it read in full that held a thousand rows or fewer, so a join to a small or empty table was planned as a join to a thousand-row table and the other side got read from end to end. It now keeps the exact count whatever the size.
architecture: docs/progressive-optimizer.md#34-when-an-observation-is-recorded-and-when-it-shifts-plans
files: packages/quereus/src/core/database-cardinality-feedback.ts, packages/quereus/src/planner/optimizer-tuning.ts, packages/quereus/src/planner/analysis/coverage-prover.ts, packages/quereus/test/optimizer/cardinality-feedback.spec.ts, packages/quereus/test/prepared-statement-amortization.spec.ts, packages/quereus/test/query-rewrite-join.spec.ts, docs/progressive-optimizer.md, docs/usage.md
----

# Exact row counts of small tables are recorded

Third of the three tickets split out of `bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole`.

## What shipped

`CardinalityFeedbackManager.record` no longer drops an observation whose count and whose pre-observation estimate are both at or below `cardinalityFeedback.minRows`. One line removed:

```ts
if (Math.max(before, rows) <= policy.minRows) return;
```

An exact count from a complete read is now ignored only under a superseded schema object. The other two gates are unchanged: a floor still needs `rows > before && rows > minRows` (`recordAtLeast`, and the sink-side floor drop in `runtime/cardinality-observations.ts`), and rows per key still need `before > minRows`. No knob added, no default changed, no join rule or emitter touched.

Measured on the ticket's repro (memory module, `auto_analyze` off, 1,501-row `Entity`, empty `Boundary` and `CutLimit`, three-table key join): with feedback on the overlay holds `Entity=1501 Boundary=0 CutLimit=0` and the plan is `IndexScan, IndexSeek, Join, MergeJoin`; with it off the overlay is empty and the plan is `IndexScan, MergeJoin`. `Entity` is reached by a seek instead of a full scan.

One change beyond the gate removal: `resolveFullScanTableRef` (`planner/analysis/coverage-prover.ts`) now walks through a `CacheNode`. With small sizes known, a materialized-view body over two small tables plans as `Join(IndexScan(T), Cache(Alias(IndexScan(P))))` — `nested-loop-right-cache` wraps the lookup side — and without this the join-subsumption rewrite stopped firing in two suites.

Three test fixtures had their premise restated, each because this change invalidated it: `prepared-statement-amortization.spec.ts` sets `cardinality_feedback = false` for its describe (a recorded 3 against the 1000-row default is a shift, which re-plans and replaces the cached scheduler the suite pins), and one test in `query-rewrite-join.spec.ts` sets it off because the body's plan shifts to a seek lookup side the 1:1-join prover refuses. `query-rewrite-equivalence.spec.ts` ended up unmodified.

## Tests

- `cardinality-feedback.spec.ts` → `records an exact count at any size, and shifts only on a 10x move from the baseline`: the old first arm re-premised — `record(t, 1000)` is kept and shifts nothing (it agrees with the default); the baseline arithmetic after it is unchanged.
- `cardinality-feedback.spec.ts` → `an empty table scanned in full reaches the plan: the large side stops being read whole`: the headline behaviour as a plan-shape assertion. 2,000-row unanalyzed `big` joined to empty `mid` plans with `IndexScan` and no `IndexSeek`; one complete scan of `mid` records 0, `tableRows` relays it, and the re-prepared plan has `IndexSeek`. The implementer verified it fails at the `['mid', 0]` assertion with the gate restored.

## Review findings

Read the `ticket(implement): exact-row-counts-of-small-tables-are-recorded` diff before the handoff, then every touched file, the three gate sites, the prover's two walks, and the publication path.

### Found and fixed in this pass

- **`docs/usage.md`'s `cardinality_feedback` row still described the gate this ticket removed** — "Only tables larger than 1000 rows (as observed, or as previously estimated) are remembered". That is the user-facing statement of the policy, and it was left behind while §3.4 was rewritten. Replaced with the split rule: an exact count at any size including zero, a floor only above 1000. The option's own `registerOption` description in `database.ts` never mentioned a size gate, so it needed no change; `docs/sql-txn.md`'s cardinality-feedback paragraph and `docs/functions.md`'s rows-per-key line were read and are still correct.
- **The staleness tripwire cited evidence that does not reproduce.** The `NOTE:` in `record()` claimed that a materialized view created over empty base tables keeps planning them at 0 "so the view's rewrite stays declined on cost (`test/query-rewrite-equivalence.spec.ts`)". The *mechanism* is real and I measured it — creating an MV over empty `customers`/`orders` records both at 0, and loading them leaves the 0 standing (`cardinality_feedback()` reports 0 before and after the load). The *consequence* is not: the join-subsumption rewrite still fires on the stale 0, feedback on or off (both plan to a single `IndexScan` over the backing). The claim looks like a mid-diagnosis state that the `CacheNode` fix removed. Rewrote the NOTE to carry the measurement it actually has, and added the qualification its bound was missing — the 500-mutation auto-analyze bound only holds while `auto_analyze` is on, and this ticket's own repro runs with it off.
- **Tripwire recorded: the module-count drift trigger still gates on `minRows`** while the record rule no longer does. `ReportedSizeSnapshot.drifted` keeps `max(now, then) > minRows`, so a cached plan costed against a small table's module count keeps its shape however far that count moves while both ends stay inside the band. This matters on the production path specifically: `StoreModule.getRowCount` reports `exact: true`, which outranks the overlay, so for store-backed tables the overlay entry never answers planning and this pull trigger is the only thing that re-plans them. Left alone deliberately — crossing the gate does drift, auto-analyze bounds the window, and whether a plan is actually lost inside the band is **unmeasured** — so it is a `NOTE:` at `drifted` plus a sentence in §3.6, not a ticket. Revisit condition: a measured plan loss inside the band drops the gate there too.
- **Tripwire recorded: the `PASS_THROUGH` / `resolveFullScanTableRef` asymmetry.** The implementer admitted `CacheNode` to one walk and deliberately not to the sibling `PASS_THROUGH` set `walkToConstrainedBase` uses. I checked that the omission is under-claim-safe — an unrecognized node falls through to `{ ok: false, reason: 'shape' }`, so the MV gate declines rather than mis-proves — and agree with leaving it, but the asymmetry had no record at the site. Added a `NOTE:` at `PASS_THROUGH` with the soundness argument and the revisit condition (a cache over the *driving* side showing up as a lost optimization). Worth noting the set already admits `IndexSeek`/`TableSeek`, so admitting `Cache` would be strictly less aggressive than what is there.
- **Comment placement**: the LRU-pressure `NOTE:` in `record()` sat above the `plannedBefore` call, which has nothing to do with LRU slots. Moved to the `upsert` line that takes the slot.

### Checked, nothing to fix

- **The `CacheNode` widening is sound.** Verified rather than taken on faith: `CacheNode.computePhysical` documents itself as a pure materialization pass-through preserving every relational characteristic; `runtime/cache/shared-cache.ts` warns at `buffer.length === threshold` and keeps buffering, so nothing truncates; `getRelations()` returns exactly one child, so the walk's single-relation guard holds. It is transparent to the row-set question the function asks.
- **The `query-rewrite-join.spec.ts` fixture control is necessary and correctly attributed.** I removed the `setOption` line and the test fails (expected the plan to include `"name": "jstar"`), then instrumented the rewrite rule to separate its two decline paths: the attempt after the reshape returns `reason=shape` from `matchJoinFragmentToMv`, never reaching the cost gate. So the backlog arm's diagnosis — the prover refusing a seek lookup side — is right, and this is not the cost gate correctly declining a cheap recompute. The instrumentation was reverted.
- **The backlog arm rather than a new ticket** is the right call: `debt-mv-shape-analysis-blind-to-pushed-predicates` already poses the same soundness question about the same function for a pushed-down filter, and the arm states the class ("the prover's lookup-side rule is stated over a physical shape the cost model is free to change") without overstating it. The site-claim grep over `backlog`, `fix`, `plan`, `implement`, `review` and `blocked` found nothing else touching the record policy or `ReportedSizeSnapshot`; the three feedback feature tickets name the file only in `files:`.
- **A recorded 0 introduces no new planner path.** `planner/stats/table-cardinality.ts` already documents that a real 0 is relayed as 0 everywhere and that cost sites floor it at one row (`costedRows`), and an analyzed-empty table already produced one. No division by a planned row count becomes newly reachable.
- **Write-target exclusion still holds.** `delete from t` or `insert into t select from t` would record a pre-write count, but a writing statement in autocommit publishes through `holdAll` (its implicit transaction is still open at publication) and `onCommitted` drops every table the transaction wrote (§3.5). Unchanged by this diff.
- **Re-plan churn is bounded.** A small table oscillating between 0 and 10 or more rows shifts on each scan (`spread(0, 10) = 11 ≥ 10`), but each statement paces its own re-plans at `replanCooldown` (8) executions doubling to 64×, so the oscillation cannot thrash a cached plan.
- **Store tables neither churn nor mis-plan from this change**, which is the real reason skipping `yarn test:store` is defensible here (stronger than the handoff's "nothing in the diff is store-specific"): the module's exact count outranks the overlay, and `plannedBefore` reads that same count, so `before == rows` and no shift fires. The entry is created and never read — which is exactly the LRU pressure the overlay NOTE already tracks.
- **§3.7's determinism arithmetic** — "against the 1000-row default any count under 100 is a shift" — is right: `spread(n, 1000) = 1001/(n+1) ≥ 10` exactly when `n ≤ 99`.
- **The describe-level scope in `prepared-statement-amortization.spec.ts`** is the right call, not over-broad: three of its tests assert scheduler identity (lines 77, 100, 264), not the two the handoff states, and a fourth asserts a rebuild. The suite pins emit-and-schedule-once, and §3.7 names turning the option off as the way for a test needing a fixed plan.

### Tests

Cut none, added none. The one new test is the ticket's headline behaviour at the layer that still discriminates (the plan, not rows read, since merge-join right-input streaming already zeroes the row count) and was verified to fail with the gate restored; the rewritten arm is the same test re-premised. Nothing else in the diff is branching logic — it is a deletion plus documentation — so there was no contract left unverified and no defect found here that needed pinning.

### Not done

No finding reached the ticket-filing bar, so none was filed. The two conditional concerns above are tripwires by the stated rule; the one real class-level limitation (the prover's lookup-side rule) was already on the board and took an arm rather than a new ticket.

## Verification

- `yarn workspace @quereus/quereus run lint` → clean (eslint + the `tsconfig.test.json` type pass).
- `yarn workspace @quereus/quereus run test` → **11,315 passing, 23 pending, 0 failing** (log: `tickets/.logs/exact-row-counts-review.test.log`).
- `yarn test:store` not run; see the store reasoning above.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.
