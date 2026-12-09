description: Asking whether a row has any related rows — written as `exists` or `not exists` in the select list — reads the whole related table instead of looking up the one key, even when an index on that key exists. One lookup becomes a 20,000-row read.
architecture: docs/optimizer-joins.md#index-nested-loop-join
files:
  - packages/quereus/src/planner/rules/shared/access-leaf.ts   # `peelToSeekableAccessLeaf` — the one site to change; its module doc currently states Distinct must decline
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts   # `admitLeaf` calls the peel; `resolvePairs` is what guarantees the seek column survives to the Distinct's output
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts   # second caller of the peel (`admitLeaf`, ~l.216)
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts   # third caller (`rowsRead`, ~l.118) — cost estimation only
  - packages/quereus/src/planner/rules/subquery/rule-subquery-decorrelation.ts   # `ruleExistsInSelectDecorrelation` builds the Distinct — read for context, do not change
  - packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts   # home for the new plan test
  - docs/optimizer-joins.md   # ~l.157: the index-nested-loop decline list names the admitted wrappers
  - docs/optimizer-rules.md   # ~l.64: the `exists-in-select-decorrelation` fan-out-guard narrative
repro: verified
----

# What happens

A correlated `exists` / `not exists` in a select list is rewritten by `ruleExistsInSelectDecorrelation` into a LEFT join carrying a match-flag column. To stop the left join fanning the outer row out once per matching inner row, the rule collapses the join's right side to one row per correlation key: a projection onto the key columns under a `Distinct`.

That `Distinct` is what costs the scan. `rule-join-physical-selection` does price an index-nested-loop candidate for this join — and deliberately allows existence-flag joins to take that path (see its comment at the `tryIndexNestedLoop` call, and `mayMirrorIndexNestedLoop`) — but the candidate is never *constructed*: `tryIndexNestedLoop` → `admitLeaf` → `peelToSeekableAccessLeaf` descends only Alias, trivial Project and Filter, and returns null on a `DistinctNode`. With no seek candidate in the comparison, the join is priced only as a plain nested loop against a full scan, the scan wins by default, and `nested-loop-right-cache` then materializes the whole inner table once.

The same test in a `where` clause has no `Distinct` (the WHERE anchor builds a semi/anti join straight over the inner relation), so it gets the seek and reads nothing.

## Measured

Fixture: `Fence` (3 rows), `FenceSection` (N rows, `fence_id` alternating 1 and 2 so fence 3 has none), `create index FenceSection_fence on FenceSection (fence_id)`, both tables `using memory`.

```sql
select s.id, (not exists (select 1 from FenceSection x where x.fence_id = s.id)) as t from Fence s where s.id = 3
```

Inner rows handed to the engine for one execution, counted with `select operation, count(*) from row_trace(?) group by operation`:

| | today | with the fix |
| --- | --- | --- |
| fence with no sections, N=500 | 500 (`IndexScan(FenceSection)`) | 0 |
| fence with 250 sections, N=500 | 500 | 250 (`IndexSeek(FenceSection)`) |

The plan goes from `Cache > Distinct > Project > Alias x > INDEX SCAN FenceSection USING _primary_` to `Distinct > Project > Alias x > INDEX SEEK FenceSection USING FenceSection_fence`, and the cache disappears (the right side is no longer uncorrelated, so `nested-loop-right-cache` declines).

The residual 250 in the matching case — the existence join drains every matching inner row where one would answer the question — is out of scope here and filed as `backlog/feat-existence-flag-join-stops-at-first-match`.

# The change

Admit `DistinctNode` as an admissible wrapper in `peelToSeekableAccessLeaf`, and replace the module doc's blanket claim that a Distinct "changes row identity or multiplicity and must decline" with the argument that actually applies to these callers.

**Why it is sound.** Every caller of this peel replaces the leaf with a *restriction of itself* — the rows it already returned, minus some. For a row-level predicate `p` on a column the chain still exposes, `Distinct(σ_p(R)) = σ_p(Distinct(R))`: `Distinct` is a set operation over whole rows and `σ_p` tests one row at a time, so neither cares which ran first. Multiplicity preservation — the property trivial Project is admitted for — is not what these callers need; commutation with a restriction is.

The restriction's column has to survive to the `Distinct`'s output, and each caller already guarantees it independently of this change:

- `index-nested-loop`: `resolvePairs` requires each equi-pair's inner attribute id to be a leaf column, and the pair came from `extractEquiPairs` over the join condition against `node.right.getAttributes()` — so it is both a leaf column and an output column of the Distinct-topped side. The over-fetch case needs no extra care: `selectPhysicalNode` re-applies a `COARSER_SAFE` collation residual as a Filter directly above the seek, below the Distinct.
- `rule-key-set-seek`: `resolveSeekColumns` applies the same two-sided requirement to the probe side's join key, and the restriction it installs is a semi join against the key set — again a per-row test on that column.
- `rule-join-physical-selection`'s `rowsRead`: estimation only, and peeling through a Distinct makes it *more* accurate — it is there precisely because "a Filter above a scan still pulls every row the scan returns, so the side's own (filtered) estimate would under-count", and a Distinct under-counts the same way.

Prototyped and measured as above; `yarn workspace @quereus/quereus run test` passed whole (11,308 passing, 0 failing) with the change in place, golden plans included.

# Scope notes

- Do **not** change `ruleExistsInSelectDecorrelation`. The `Distinct` fan-out guard is correct and still needed; this ticket only stops it blinding the seek candidate.
- `isTrivialProject`'s doc comment ("preserves row count, order, and attribute ids") is the justification for the *Project* arm specifically — leave it as it is, and give the Distinct arm its own comment rather than folding it into that sentence.
- `rule-monotonic-limit-pushdown` has its own private copy of `isTrivialProject` and its own peel; it is not a caller of this helper and must not be touched (a limit genuinely does not commute with a Distinct).

# Observation, not part of this ticket

The original report noted that the same test in a `where` clause read all 20,000 inner rows in one run out of several, having read none in the rest. Not reproduced here — the WHERE form planned as an anti join with `INDEX SEEK FenceSection USING FenceSection_fence` and read 0 inner rows on every run. The plausible cause is that `indexNLCost < nlCost` is a comparison against row estimates that change as cardinality feedback accumulates, which is the theme already owned by `fix/bug-a-key-join-to-a-small-or-empty-table-reads-the-large-side-whole` (its cause B: the merge-join rule never prices a seek per outer row). Nothing to do here; do not chase it inside this ticket.

# TODO

- Add a `DistinctNode` arm to `peelToSeekableAccessLeaf` in `packages/quereus/src/planner/rules/shared/access-leaf.ts`, next to the Filter arm.
- Rewrite that module's header paragraph: the peel admits wrappers that commute with replacing the leaf by a *restriction* of itself — Alias, trivial Project, Filter, and Distinct — and state the `Distinct(σ) = σ(Distinct)` argument plus the "restriction column must survive to the chain root" requirement each caller enforces. Keep Aggregate / Sort / set operations in the declining set.
- Add one plan test to `packages/quereus/test/plan/exists-in-select-decorrelation.spec.ts`: a correlated select-list `exists` whose inner correlation column carries a non-unique index, asserting the plan contains `IndexSeek` on the inner table and no `IndexScan` of it. Use the existing `planNodeTypes` / `planRows` helpers; assert row values too, as the neighbouring tests do, so the seek is not trusted on shape alone.
- Update `docs/optimizer-joins.md` (~l.157): the decline list says "does not peel through Alias / trivial Project / Filter" — add Distinct and the one-clause reason.
- Update `docs/optimizer-rules.md` (~l.64): the `exists-in-select-decorrelation` entry describes the `Distinct` fan-out guard; note that the guard no longer blocks index-nested-loop selection on the flag join, so the inner side is sought per outer row rather than scanned once and cached.
- Run `yarn workspace @quereus/quereus run test` and `yarn lint`.
