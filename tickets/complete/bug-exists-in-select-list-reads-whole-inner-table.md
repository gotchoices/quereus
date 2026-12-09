description: Asking whether a row has any related rows — written as `exists` or `not exists` in the select list — used to read the whole related table instead of looking up the one key. It now uses the index when there is one.
architecture: docs/optimizer-joins.md#index-nested-loop-join
files:
  - packages/quereus/src/planner/rules/shared/access-leaf.ts   # the fix: a `DistinctNode` arm in `peelToSeekableAccessLeaf`
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts   # caller; header + an inertness `NOTE:` added in review
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # caller; one log-message word, no logic
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # caller; `rowsRead` doc comment only, no logic
  - packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts   # one plan test
  - docs/optimizer-joins.md, docs/optimizer-rules.md, docs/optimizer-costing.md, docs/optimizer.md
repro: verified
----

# What shipped

`peelToSeekableAccessLeaf` descends through a `DistinctNode` as well as Alias / trivial Project / Filter. That is the whole behavioural change — an eight-line arm. Everything else is documentation and one test.

The chain that was broken: `ruleExistsInSelectDecorrelation` rewrites a correlated select-list `exists` into a LEFT join carrying a match flag, and tops the join's right side with `Distinct(Project(keys, …))` so the left join cannot fan the outer row out once per matching inner row. `rule-join-physical-selection` does price an index-nested-loop candidate for that join and deliberately permits existence-flag joins to take it, but the candidate was never *constructed* — `tryIndexNestedLoop` → `admitLeaf` → the peel returned null on the `Distinct`. With no seek candidate in the comparison the join was priced only as a plain nested loop over a full scan, that won by default, and `rule-nested-loop-right-cache` then materialized the entire inner table.

Measured on the implement ticket's fixture (`FenceSection`, 500 rows, indexed on `fence_id`), inner rows read per run of `select s.id, (not exists (select 1 from FenceSection x where x.fence_id = s.id)) from Fence s where s.id = ?`: 500 `IndexScan` → **0** for a fence with no sections, 500 `IndexScan` → **250** `IndexSeek` for a fence with 250. Plan shape `Cache > Distinct > Project > INDEX SCAN` → `Distinct > Project > INDEX SEEK`.

The residual 250 in the matching case is the existence join draining every matching inner row where one would answer the question — out of scope, filed as `backlog/feat-existence-flag-join-stops-at-first-match`.

# Tests

One test, in `packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts`: `seeks the inner table per outer row when the correlation column is indexed`. It asserts over `query_plan()` that the only access node on `main.c` is an `INDEXSEEK` naming the index, that no `CACHE` appears, and then asserts the three result rows so a seek whose keys did not re-resolve per outer row cannot pass on shape alone. Review re-verified it discriminates: with the `DistinctNode` arm short-circuited it fails; restored, it passes.

No test was added in review. The one candidate — the newly admitted arm in the *other* rewriting caller, `rule-key-set-seek` — turned out not to be reachable; see the findings below.

# Review findings

Read the implement diff (`ticket(implement): bug-exists-in-select-list-reads-whole-inner-table`) before the handoff summary.

## Checked and sound

- **The commutation argument itself**, for every interleaving the peel admits. For a leaf-level restriction `σ_q` and any chain of Alias / trivial Project / Filter / Distinct, `σ_q'(chain(σ_q(leaf))) = σ_q'(chain(leaf))` where `q'` is the condition the caller retains above — Alias and trivial Project are row-preserving, a Filter is another restriction, and `Distinct(σ_q(R)) = σ_q(Distinct(R))`. Re-derived rather than taken on trust, including the case the handoff flagged hardest: both rewriting callers install only a restriction of the leaf (`index-nested-loop` a correlated seek plus a re-applied residual, `rule-key-set-seek` a `KeySetSemiJoinNode`), and both resolve their restriction column from a join equi-pair taken against the chain root's own attributes, so the "restriction column survives to the chain root" requirement holds by provenance.
- **`atMostOne` / the batched `FanOutLookupJoinNode` path**, whose runtime throws on a second inner row. `provesAtMostOne` reasons about the leaf, and every wrapper the peel crosses either preserves row count or reduces it, so at-most-one at the leaf implies at-most-one at the chain root. The Distinct arm cannot weaken that claim.
- **No ordering dependence.** `emitDistinct` is a BTree-identity dedup over a streamed source, not a streaming distinct over sorted input, so swapping a scan for a seek beneath it cannot change its answer. `DistinctNode.computePhysical` propagates the source's `ordering`, which stays honest.
- **`rule-distinct-elimination` cannot now eat the fan-out guard.** It drops a `Distinct` whose source has a proven key, and `IndexSeekNode` only passes its source's `constantBindings` through (the `TableReferenceNode` has none), so a correlated seek on a non-unique column proves nothing and the guard stands. Verified on the plan: the `Distinct` survives above both seeks.
- **The `COARSER_SAFE` over-fetch path.** `selectPhysicalNode`'s exact-comparison Filter is part of the node `rebuildChain` substitutes at the leaf position, so it necessarily lands *below* the `Distinct`, which is where it has to be. Established by reading the construction, not by exercising a collation case.
- **Runtime answers unchanged.** Ran a 20-outer × 200-inner fixture with `exists` and `not exists` in one select list (two stacked flag joins, both rebuilt as correlated seeks) and compared results before and against after creating the index: identical.
- **`rowsRead` in `rule-join-physical-selection`.** The handoff asked for a second opinion. The new figure is the honest one for the same reason the comment already gave for Filter, the symbol is used only by `readMs` (so it cannot be mistaken for a rows-emitted count elsewhere), and latency does propagate through a `Distinct` (`computePhysical` omits the latency fields, so the default max-of-children merge in `PlanNode` supplies them) — meaning the change is live for store-backed sides rather than inert. Nothing in the suite moved, golden corpus included.
- **File sizes and resource handling**: `access-leaf.ts` is 136 lines; the peel is pure and allocates nothing.

## Fixed in this pass (minor)

- **The new module header mis-attributed its own key guarantee.** It claimed `resolvePairs` and `resolveSeekColumns` "both require the key attribute to be a leaf column AND an output column of the chain root". Neither function checks the second half — both only look the attribute up in the *leaf*'s attribute index. The guarantee is real but comes from provenance (the equi-pair was extracted against the chain root's `getAttributes()`), and a future caller that derives its restriction some other way gets no protection from these functions. Rewritten to say that, since this header is now the soundness argument of record.
- **The stated reason for declining a `Sort` was wrong.** The header said a Sort "carries an emission order a seek would not reproduce" — but a `SortNode` imposes its own order on whatever rows reach it, so admitting one would be *sound*; the mechanism for a leaf that absorbed a Sort is the separate `orderingLoadBearing` gate. Left as a decline, with the honest reason (unneeded, and a Sort inside a per-outer-row inner would re-sort per outer row). A wrong reason here invites the next reader either to admit Sort or to decline something else for a reason that does not hold.
- **"Set operation" was used for two different things two sentences apart** — once to justify admitting `Distinct`, once to name what still declines. Disambiguated to whole-row de-duplication vs UNION / INTERSECT / EXCEPT.
- **`rule-key-set-seek`'s own module header went stale.** The change alters that rule's admission, but its pattern diagram still listed `(FilterNode | trivial ProjectNode | AliasNode)*` and its commutation sentence did not mention Distinct. Updated.
- **Two docs sites describing the *key-set-seek* peel were missed.** The implement pass updated the index-nested-loop decline list and the `rowsRead` paragraph but not `docs/optimizer-rules.md` (`ruleKeySetSeek`'s "peels (through `Alias` / trivial `Project` / `Filter`)") or `docs/optimizer.md` ("only peels a probe side down through `Alias` / trivial `Project` / `Filter` wrappers"). Both now list Distinct. `docs/optimizer-retrieve.md`'s Alias/Project/Filter list was checked and deliberately left: it describes `rule-key-set-seek-row-bound`'s own separate peel, which did not change.
- **The Distinct arm's inline comment restated the module header** before getting to the part the code cannot say. Trimmed to the motivation.

## Tripwire recorded, not filed

- **The Distinct arm is inert on the `rule-key-set-seek` anchor.** The handoff listed "no test covers that combination — the path is unexercised" as a known gap. Investigated: it is unexercised because it is unreachable. `rule-predicate-pushdown` pushes any WHERE predicate below a `DistinctNode` unconditionally, so by the time decorrelation mints the semi join the `IN` is already inside the derived table and the join lands *below* the Distinct. Confirmed empirically: `select d.v from (select distinct v from big) d where d.v in (select id from small)` does produce `Distinct > Project > KeySetSemiJoin`, but it does so identically with the Distinct arm disabled — so a test over that shape would pin predicate pushdown, not this change. A candidate test was written, found non-discriminating, and discarded rather than kept as false coverage. Parked as a `NOTE:` in `rule-key-set-seek.ts`'s header with the query and the reason, so the next reader does not re-investigate or add the same vacuous test.

## Considered and not filed

- `isTrivialProject` and `rebuildChain` are duplicated between `shared/access-leaf.ts` and `rule-monotonic-limit-pushdown.ts`. Pre-existing, cross-referenced by both sites, and the two peels must stay separate (the limit peel has to keep declining on a `Distinct`) — so only the two small helpers are genuinely shareable. No anchor and no class-level invariant behind it; not past the filing bar.
- The WHERE-clause `exists` anomaly from the original report is untouched and was not reproduced, as the implement ticket stated: the WHERE form plans as an anti join with a seek and reads 0 inner rows on every run. The plausible cause — cardinality-feedback drift in the `indexNLCost < nlCost` comparison — is owned by `fix/bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole`.
- `docs/optimizer-costing.md` was edited by the implement pass beyond that ticket's authorized file list. Correct call: the same wrapper set is named there, and leaving it would have made the docs disagree. No action.

## Validation

- `yarn workspace @quereus/quereus run test` — **11310 passing, 0 failing, 23 pending** (6m). Golden plans included; none needed regenerating.
- `yarn lint` — clean (1m46s).
- One intermittent failure surfaced on a first run and did not reproduce: `bench-calibration.spec.ts`'s `collectSamples` mean-vs-total test asserts a synthetic 1 ms call completes in under 4 ms of wall clock, and measured 11 ms under machine load. Outside this diff (no database, no planner). Nothing was skipped or loosened; recorded in `tickets/.pre-existing-error.md` for the triage pass.
