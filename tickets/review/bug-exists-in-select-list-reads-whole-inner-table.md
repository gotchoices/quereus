description: Asking whether a row has any related rows — written as `exists` or `not exists` in the select list — used to read the whole related table instead of looking up the one key. It now uses the index when there is one.
architecture: docs/optimizer-joins.md#index-nested-loop-join
files:
  - packages/quereus/src/planner/rules/shared/access-leaf.ts   # the change: a `DistinctNode` arm in `peelToSeekableAccessLeaf`, plus a rewritten module header
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # caller; one log-message word changed, no logic
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts   # caller; one log-message word changed, no logic
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # caller; `rowsRead` doc comment only, no logic
  - packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts   # one new plan test
  - docs/optimizer-joins.md   # index-nested-loop decline list
  - docs/optimizer-rules.md   # `exists-in-select-decorrelation` fan-out-guard narrative
  - docs/optimizer-costing.md   # `rowsRead` wrapper set (not named by the implement ticket; found by grep, same sentence)
repro: verified
----

# What landed

`peelToSeekableAccessLeaf` now descends through a `DistinctNode` as well as Alias / trivial Project / Filter. That is the whole behavioural change — eight lines of arm plus a comment. Everything else is documentation and one test.

The chain that was broken: `ruleExistsInSelectDecorrelation` rewrites a correlated select-list `exists` into a LEFT join carrying a match flag, and tops the join's right side with `Distinct(Project(keys, …))` so the left join cannot fan the outer row out once per matching inner row. `rule-join-physical-selection` does price an index-nested-loop candidate for that join and deliberately permits existence-flag joins to take it, but the candidate was never *constructed* — `tryIndexNestedLoop` → `admitLeaf` → the peel returned null on the `Distinct`. With no seek candidate in the comparison the join was priced only as a plain nested loop over a full scan, that won by default, and `rule-nested-loop-right-cache` then materialized the entire inner table.

The soundness argument now lives in the module header, rewritten as the implement ticket specified: every caller of this peel replaces the leaf with a *restriction of itself*, and for a row-level predicate `p`, `Distinct(σ_p(R)) = σ_p(Distinct(R))` — `Distinct` is a set operation over whole rows, `σ_p` tests one row at a time. The header states explicitly that the admission criterion is commutation with a restriction and **not** multiplicity preservation (the property the trivial-Project arm is admitted for), and that this is why a limit — whose own private peel lives in `rule-monotonic-limit-pushdown`, untouched — must still decline on a `Distinct`. Aggregate / Sort / set operations stay in the declining set. `isTrivialProject`'s own doc comment was left alone, per the ticket's scope note.

The header also records the one requirement the peel cannot itself check — the restriction's column must survive to the chain root, since a trivial Project or a Distinct can expose fewer columns than the leaf — and names where each caller already enforces it (`resolvePairs`, `resolveSeekColumns`).

# Measured, after the change (not from the prototype)

Fixture: `Fence` (3 rows), `FenceSection` (500 rows, `fence_id` alternating 1 and 2 so fence 3 has none), `create index FenceSection_fence on FenceSection (fence_id)`, both `using memory`. Query `select s.id, (not exists (select 1 from FenceSection x where x.fence_id = s.id)) as t from Fence s where s.id = ?`, inner rows counted with `select operation, count(*) from row_trace(?) group by operation`:

| | before | after |
| --- | --- | --- |
| fence 3 (no sections) | 500 `IndexScan(FenceSection)` | **0** |
| fence 1 (250 sections) | 500 `IndexScan(FenceSection)` | **250** `IndexSeek(FenceSection)` |

Plan shape, confirmed by flipping the new arm off and on in place: `Cache > Distinct > Project > INDEX SCAN c USING _primary_` becomes `Distinct > Project > INDEX SEEK c USING c_fk`, and the `Cache` disappears because the right side is no longer uncorrelated so `nested-loop-right-cache` declines it.

The residual 250 in the matching case is the existence join draining every matching inner row where one would answer the question. Out of scope, already filed as `backlog/feat-existence-flag-join-stops-at-first-match`.

# Tests

One test added, in `packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts`:

- `seeks the inner table per outer row when the correlation column is indexed` — pins the defect this ticket fixes at the layer that reproduces it (plan shape). It adds `create index c_fk on c (fk)` to the file's existing fixture, then asserts over `query_plan()` rows that the only access node on `main.c` is an `INDEXSEEK` (the filter admits `SEQSCAN` / `INDEXSCAN` / `INDEXSEEK`, so a regression to either scan kind fails rather than passing on an empty match), that its detail names `c_fk`, and that no `CACHE` appears anywhere in the plan. It then asserts the three result rows, so a seek whose keys did not actually re-resolve per outer row cannot pass on shape alone.

No other test was added. The three caller edits are a log-message word and two doc comments; the header rewrite is prose. Verified the test discriminates: with the `DistinctNode` arm short-circuited to `false &&`, it fails on `CACHE` / `INDEXSCAN`; restored, it passes.

# Validation run

- `yarn workspace @quereus/quereus run test` — **11310 passing, 0 failing, 23 pending** (6m). Golden plans included; no golden needed regenerating.
- `yarn lint` — clean (2m).
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

# What a reviewer should look at hardest

- **The two callers that rewrite, not just estimate.** The correctness of this change rests entirely on the claim that `index-nested-loop` and `rule-key-set-seek` only ever install a *restriction* of the leaf, and that each independently guarantees the restriction column reaches the chain root. I read both and the argument holds as the implement ticket stated it (`resolvePairs` requires each equi-pair's inner attribute id to be a leaf column, and the pair came from `extractEquiPairs` against `node.right.getAttributes()`, so it is also an output column of the Distinct-topped side; `resolveSeekColumns` applies the same two-sided requirement). That is the thing to re-derive rather than take on trust — a future caller of this peel that installs something other than a restriction would be unsound, and nothing in the code enforces "restriction only" beyond the header paragraph.
- **The over-fetch path under a Distinct.** When the module answers with a `COARSER_SAFE` collation cover, `selectPhysicalNode` re-applies the exact comparison as a Filter directly above the seek — below the `Distinct`, which is where it has to be. I did not construct a collation-cover case through this new shape; the argument is read off the code, not exercised.
- **`rowsRead` in `rule-join-physical-selection`.** This caller only estimates, and peeling through a Distinct makes it more accurate for the same reason its comment already gave for Filter (a Distinct de-duplicates rows the leaf already returned, so the side's own narrowed estimate under-counts rows read). But it is a cost-model input that now reads differently for every Distinct-topped side in the tree, not only existence-flag joins. Nothing in the suite moved, including the golden corpus, so no plan changed — worth a second opinion on whether that is coverage or luck.
- **`docs/optimizer-costing.md` was edited beyond the implement ticket's list.** Line ~96 names the same wrapper set as the joins doc; a grep for the set found it and leaving it stale would have made the docs disagree. Flagging it because it is outside what the ticket authorized.

# Known gaps

- The `exists`-in-a-`where`-clause anomaly from the original report (all 20,000 inner rows read in one run of several, none in the rest) is **not** addressed and was not reproduced — the WHERE form plans as an anti join with a seek and reads 0 inner rows on every run. The implement ticket attributes the plausible cause to cardinality-feedback drift in the `indexNLCost < nlCost` comparison, which is the theme owned by `fix/bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole`. Nothing was done here, deliberately.
- `rule-key-set-seek` now admits a Distinct-topped probe side too. No test covers that combination — I could not construct a query that produces one, and did not invent a synthetic plan to force it. The soundness argument is the same one, but the path is unexercised.
