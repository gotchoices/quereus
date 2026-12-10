description: The engine used to throw away the row count of any table it read in full that held a thousand rows or fewer, so a join to a small or empty table was planned as a join to a thousand-row table and the other side got read from end to end. It now keeps the exact count whatever the size.
architecture: docs/progressive-optimizer.md#34-when-an-observation-is-recorded-and-when-it-shifts-plans
files:
  - packages/quereus/src/core/database-cardinality-feedback.ts   # `record()` ~l.343: the `minRows` gate is gone; doc comment rewritten; two `NOTE:` tripwires
  - packages/quereus/src/planner/optimizer-tuning.ts   # `cardinalityFeedback.minRows` doc (~l.250) narrowed to floors and rows per key
  - packages/quereus/src/planner/analysis/coverage-prover.ts   # `resolveFullScanTableRef` (~l.684) now walks through a `CacheNode` — see *The one change beyond the ticket*
  - packages/quereus/test/optimizer/cardinality-feedback.spec.ts   # first arm of the record-policy test rewritten; one new `describe('precedence')` test
  - packages/quereus/test/prepared-statement-amortization.spec.ts   # fixture control, see *Three tests needed their premise restated*
  - packages/quereus/test/query-rewrite-join.spec.ts   # fixture control, same section
  - docs/progressive-optimizer.md   # §3.4 count bullet + rows-per-key bullet, §3.7 Determinism bullet
  - tickets/backlog/debt-mv-shape-analysis-blind-to-pushed-predicates.md   # a second arm appended, not a new ticket
----

# What shipped

`CardinalityFeedbackManager.record` no longer drops an observation whose count and whose pre-observation estimate are both at or below `cardinalityFeedback.minRows`. The one line removed:

```ts
if (Math.max(before, rows) <= policy.minRows) return;
```

An exact count from a complete read is now ignored only under a superseded schema object. The other two gates are untouched exactly as the ticket specified: floors still need `rows > before && rows > minRows` (`recordAtLeast`, plus the sink-side copy in `runtime/cardinality-observations.ts`, whose doc comment was checked and still reads correctly), and rows per key still need `before > minRows`. No knob was added, no default changed, no join rule or emitter touched.

## Measured outcome

The ticket's repro, re-run on this tree (memory module, `auto_analyze` off, 1,501-row `Entity`, empty `Boundary` and `CutLimit`, three-table key join):

| | overlay after the three reads | join plan nodes |
|---|---|---|
| feedback on (shipped) | `Entity=1501 Boundary=0 CutLimit=0` | `IndexScan, IndexSeek, Join, MergeJoin` |
| feedback off | *(none)* | `IndexScan, MergeJoin` |

`Entity` is now reached by a seek instead of a full scan. Rows read is 0 in both columns because `merge-join-streams-its-right-input` has landed — which is exactly why the ticket asked for a plan assertion rather than a rows-read one, and why the new test asserts the plan.

## Tests

| Test | What it verifies |
|---|---|
| `cardinality-feedback.spec.ts` → `records an exact count at any size, and shifts only on a 10x move from the baseline` (rewritten first arm of the old `records past the floor…`) | `record(t, 1000)` is now kept and shifts nothing (it agrees with the 1000-row default); the baseline arithmetic that follows is re-derived from there and the shift rule is unchanged — 20×, then silent at 2.5×, then 12.5×, then a record of 0. Snapshot `observations` went 4 → 5. |
| `cardinality-feedback.spec.ts` → `an empty table scanned in full reaches the plan: the large side stops being read whole` (new) | The ticket's headline behaviour as a plan-shape assertion: `big` (2,000 rows, unanalyzed, so planned at the default) joined to an empty `mid` plans with `IndexScan` and no `IndexSeek`; one complete scan of `mid` records 0, `tableRows` relays the 0, and the re-prepared plan has `IndexSeek`. |

**I verified the new test discriminates**: with the `minRows` gate temporarily restored it fails at the `['mid', 0]` snapshot assertion. No other test was added — the rest of the change is a deletion and documentation.

# Three tests needed their premise restated

These are the plan changes the ticket asked me to report. None was papered over; each is a fixture whose stated premise my change invalidated, and in each case the fix restates the premise rather than loosening an assertion.

**`prepared-statement-amortization.spec.ts` — `cardinality_feedback` off in `beforeEach`.** Its tables hold 3–4 rows. Recording 3 against the 1000-row default is a ~250× move, so it shifts, which re-plans the statement at its next execution and legitimately replaces the cached scheduler — defeating `expect(scheduler).to.equal(schedulerAfterRun1)`. The suite pins that a statement emits and schedules *once* absent such a trigger; §3.7 names turning the option off as the way for a test that needs a fixed plan. Two of its six tests assert scheduler identity, so the option is set for the whole describe.

**`query-rewrite-equivalence.spec.ts` — no change in the end.** Its join-subsumption non-vacuity test failed first (the MV rewrite stopped firing). I initially added fixture control, then found the real cause and reverted it: this file is unmodified and passes with feedback on.

**`query-rewrite-join.spec.ts` — `cardinality_feedback` off in one test only** (`a select* join MV ALTER+refresh reshapes the MV table in place and RE-ENABLES the rewrite`). Diagnosed, not guessed: the test's first query scans `orders` in full and records its exact size of 2, so the view body's cheapest plan becomes `Join(IndexScan(orders), IndexSeek(customers))`. `proveOneToOneJoin` then fails `shape`, because `resolveFullScanTableRef` requires the lookup side of a 1:1 join to be a full scan and refuses a seek. The rewrite forgoes for a reason unrelated to the reshape under test. **That strictness is a pre-existing limitation already on the board** — I appended it as a second arm to `tickets/backlog/debt-mv-shape-analysis-blind-to-pushed-predicates.md` (same function, same soundness question, which that ticket already poses for a pushed-down filter) rather than filing a new ticket, and recorded that removing this one `setOption` line is part of its done condition. The other 14 tests in that file pass with feedback on.

## The one change beyond the ticket

`resolveFullScanTableRef` in `planner/analysis/coverage-prover.ts` now walks through a `CacheNode` alongside `AliasNode`/`SortNode`/`RetrieveNode`. **This is the change most worth a reviewer's attention**, because it widens a soundness-bearing prover shared by `proveCoverage` and the materialized-view 1:1-join gate.

Why it was necessary rather than optional: with small sizes known, an MV body over two small tables plans as `Join(IndexScan(T), Cache(Alias(IndexScan(P))))` — `nested-loop-right-cache` wraps the lookup side. The prover then could not see `P`, the join-subsumption rewrite silently stopped firing, and **two** suites failed on it (`query-rewrite-join.spec.ts`'s matcher-positive test and `query-rewrite-equivalence.spec.ts`'s non-vacuity test). Holding the plan fixed in both would have hidden a real behaviour regression in a shipped feature.

The soundness argument, which a reviewer should check rather than take on faith: `CacheNode` buffers its source on first iteration and replays exactly those rows; its `getType()`/`getAttributes()` say it preserves the source relation, and its `threshold` only logs a misestimate warning and keeps buffering — it never truncates. So it is transparent to the question `resolveFullScanTableRef` asks ("does this path expose the table's complete row set?"). The argument is written into the function's doc comment.

Two things I deliberately did **not** do, for a reviewer to second-guess:

- I did **not** add `PlanNodeType.Cache` to the sibling `PASS_THROUGH` set used by `walkToConstrainedBase`. I measured that it was not the blocker here (adding it changed nothing), and widening a prover beyond what a failing case demonstrates seemed worse than the asymmetry. A cached *driving* side would hit it.
- I did **not** teach the prover to accept a seek lookup side. That needs relating the seek's bound columns to the join's equi-pairs — a design question, and the one the backlog ticket now carries as its second arm.

# Tripwires recorded (not tickets)

Both are `NOTE:` comments in `record()`, per the ticket's instruction:

- **Overlay pressure** — the existing exactly-module-sized `NOTE:` was extended rather than duplicated: every table scanned in full now takes one of `maxTables` (512) LRU slots, a tiny one included, so a schema of many small tables could evict a large table's entry. Revisit condition: if `maxTables` pressure is ever measured, prefer keeping large tables' entries.
- **Staleness** — a table read when empty and then written to without another complete read keeps planning at 0. I found a concrete instance while diagnosing the failures above and wrote it into the note: a materialized view created over empty base tables records them at 0, and a later load does not refresh that (inserts do not scan), so the view's rewrite stays declined on cost. Bounded at fewer than `auto_analyze_min_mutations` (500) writes, in a row range where `costedRows` already floors a measured 0 at one row. Revisit condition: if a workload is ever measured losing a plan inside that window, invalidate the entry on write.

# One correction to the ticket's analysis

The ticket predicted a knock-on: "because the table's *size* gate now opens for small tables too, a small table can start learning rows per key where it could not before." **The direction is the reverse.** `plannedBefore` reads the entry's `rows` in preference to an approximate module count and the catalog, so recording a small exact count can only *lower* it. In the case the gate used to skip, both `before` and `rows` were already ≤ `minRows`, so the rows-per-key gate was shut and stays shut. What is new is that a complete scan of a table the *catalog* thought large now records the real small count and **shuts** a gate that was open. That is consistent — the table really is small — and it is what the docs and the `recordRowsPerKey` doc comment now say.

# What a reviewer should check

- **The prover widening** (`coverage-prover.ts`): is `CacheNode` genuinely row-preserving for this walk, and is the `PASS_THROUGH` asymmetry acceptable?
- **The three fixture-control decisions**: is turning `cardinality_feedback` off the right call in each, or should one of those tests instead assert the new plan?
- **The backlog arm** rather than a new ticket: `debt-mv-shape-analysis-blind-to-pushed-predicates` now carries both the filter and the seek members of the same class. Check the arm does not overstate the shared root cause.
- **§3.4's new count bullet** and the §3.7 Determinism bullet: the latter now says history-dependence includes small and empty tables, and that against the 1000-row default any count under 100 is a shift. That second clause is arithmetic from `spread`, not a measurement — worth a sanity check.
- Whether the `cardinality_feedback`-off `beforeEach` in `prepared-statement-amortization.spec.ts` should be scoped to the two scheduler-identity tests instead of the whole describe.

# Verification run

- `yarn workspace @quereus/quereus run test` → **11,315 passing, 23 pending, 0 failing** (log: `tickets/.logs/exact-row-counts-of-small-tables.test.log`).
- `yarn workspace @quereus/quereus run lint` → clean (eslint + the `tsconfig.test.json` type pass).
- `yarn test:store` not run — out of the ticket's scope and slower than the agent budget allows; nothing in the diff is store-specific.
- No pre-existing failures surfaced; every failure during this work was traced to this change and resolved. `tickets/.pre-existing-error.md` was not written.
