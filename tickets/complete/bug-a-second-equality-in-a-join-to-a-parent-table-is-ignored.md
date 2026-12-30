---
description: An inner join, `exists` or `not exists` that follows a foreign key and has a second equality in its condition could ignore that equality and return wrong rows. The optimizer now drops the parent table only when the key is the whole condition.
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/nodes/join-node.ts
  - packages/quereus/src/planner/rules/join/rule-join-elimination.ts
  - packages/quereus/src/planner/rules/subquery/rule-semi-join-fk-trivial.ts
  - packages/quereus/src/planner/rules/subquery/rule-anti-join-fk-empty.ts
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts
  - packages/quereus/src/planner/analysis/coverage-prover.ts
  - packages/quereus/test/optimizer/rule-join-elimination.spec.ts
  - packages/quereus/test/optimizer/ind-existence.spec.ts
  - packages/quereus/test/optimizer/parallel-fanout.spec.ts
repro: verified
severity: wrong-result
likelihood: unusual
---

# What was done

A foreign key guarantees that the parent row exists, not that it satisfies anything else in the join condition. `splitEquiPairsFromCondition` (`join-node.ts`) now reports `hasResidual` when part of a condition gave no key pair, for example an equality on a NOCASE column. The inner arm of join elimination and the `exists` / `not exists` folds decline on it. Left and right joins are still removed, because they need only "at most one match". The fan-out rule keeps a residual on the outer row inside the branch, and declines when a branch reads a column of a sibling lookup.

## Review findings

**Fixed in this pass**

- **A parent read by a lateral child was removed.** `select c.id from p join lateral (select * from c where c.a = p.a) c on c.pid = p.id` failed with "No row context found for column a", under a projection and under `count(*)`. The condition is the key alone, so `hasResidual` cannot see it. `tryEliminate` now declines when the surviving side reads columns of the side to be removed. Reproduced before the fix; one test added, and `docs/optimizer-rules.md` updated.
- **Duplicate logic.** `coverage-prover.ts` worked out "the pairs are the whole condition" by counting conjuncts. It now uses `hasResidual`, and `pureColumnEquiConjunctCount` is gone. Behaviour is the same.

**Checked, nothing found**

- A second equality that does become a pair (BINARY columns): `lookupCoveringFK` accepts only exactly the key's columns, so the inner join and the folds decline. The looser `checkFkPkAlignment` alone decides only left and right joins and branch modes, where "at most one match" is enough.
- Other users of the pairs: `rule-join-key-inference.ts` only logs; `rule-semijoin-existence-recovery.ts` needs only "at most one match"; `JoinNode` uses them for keys and dependencies, which extra filtering cannot break. The coverage prover's physical joins keep residuals in `residualCondition`, and its key match is exact.
- Fan-out: the sibling check covers the condition and lateral reads; subquery branches already had their own check.
- `in` and `not in` with a correlated NOCASE equality, a lateral parent, and a left join to a lateral parent returned the right rows in a temporary script.
- Tests from the implement stage: each covers a separate branch or guards against declining too much; none cut. Docs touched by the change match the code.
- Resource cleanup and error handling: not applicable, the change is in pure plan rewrites.

**Already tracked:** `lookupCoveringFK` and `checkFkPkAlignment` compare the parent table's name but not its schema. `bug-the-planner-leaves-out-a-join-or-a-distinct-that-is-needed` in the backlog covers it.

**New tickets:** none. **Tripwires:** none; no conditional concern came up.

# Validation

All 476 spec files of `packages/quereus` pass (11,779 tests, 23 pending), run as four parallel groups. Eslint and the test type check pass. Not run in this pass: the other workspaces' tests, which the implement stage ran before the two review edits, and `yarn test:store`.
