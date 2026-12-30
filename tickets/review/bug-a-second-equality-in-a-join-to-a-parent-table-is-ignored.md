---
description: An inner join, `exists` or `not exists` that follows a foreign key and has a second equality in its condition could ignore that equality and return wrong rows. The optimizer now drops the parent table only when the key is the whole condition.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/nodes/join-node.ts   # `splitEquiPairsFromCondition`, `equiPairOf`
  - packages/quereus/src/planner/rules/join/rule-join-elimination.ts   # `eliminateUnreferencedSide`, shared by both entry points
  - packages/quereus/src/planner/rules/subquery/rule-semi-join-fk-trivial.ts
  - packages/quereus/src/planner/rules/subquery/rule-anti-join-fk-empty.ts
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts   # `recognizeBranch`
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/optimizer/rule-join-elimination.spec.ts
  - packages/quereus/test/optimizer/ind-existence.spec.ts
  - packages/quereus/test/optimizer/parallel-fanout.spec.ts
repro: verified
severity: wrong-result
likelihood: unusual
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

A foreign key guarantees that the parent row exists, so several rules drop the parent side of a join. They took any `and` of column equalities for the key alone, although an equality that cannot serve as a join key had been skipped in silence. Example, with `p.code` declared `collate nocase`: `select c.id from c join p on p.id = c.pid and p.code = c.code` returned every row of `c`.

# What changed

- `join-node.ts`: `splitEquiPairsFromCondition` returns `{ pairs, hasResidual }`. `hasResidual` is true when any part of the condition gave no pair. `extractEquiPairsFromCondition` now returns its `.pairs`.
- `rule-join-elimination.ts`: an inner join with a residual stays. A left or right join is still removed, because it needs only "at most one match". The Project and Aggregate entry points held the same block twice; it is now one function, `eliminateUnreferencedSide`.
- `rule-semi-join-fk-trivial.ts`, `rule-anti-join-fk-empty.ts`: decline on a residual. This replaces their `isAndOfColumnEqualities` test, which `!hasResidual` implies.
- `rule-fanout-lookup-join.ts`: a residual on the outer row's columns stays in the branch, which keeps its at-most-one mode (every mode allows an empty match). The rule declines when the condition reads a column of a sibling lookup.
- **Beyond the ticket, same check:** the rule also declines when a *lateral* lookup reads a sibling's column. That was run on the old source and failed with "No row context found for column v".
- `BUILTIN_SEMANTICS_EDITION` stays 2, already above the 1 of v6.4.0. The ticket's name is on its history line.
- Docs: `optimizer-joins.md`, `optimizer-rules.md`, `optimizer-rule-families.md`.

# Tests added

| Spec | Test | Verifies |
|---|---|---|
| `rule-join-elimination` | `keeps the INNER join and filters`, 4 cases | rows and an aggregate for a NOCASE column, two child columns, two parent columns, a column of an outer query |
| `rule-join-elimination` | `still eliminates the LEFT join`, 3 cases | no join in the plan, all rows kept |
| `ind-existence` | NOCASE; timespan against text | `exists` and `not exists`; NOCASE over a non-null and a nullable key |
| `parallel-fanout` | outer column clusters; and filters | branch modes; rows for inner and left |
| `parallel-fanout` | sibling column (plan; rows); lateral sibling | no cluster, right rows |

Seven of these were run against a copy of the old source and failed there: the 4 inner join cases, both `ind-existence` tests and the sibling column test. The left join and outer column tests passed there too; they guard against declining too much. The lateral failure was seen with a separate script, not with the test as written.

An inner join on the key alone being removed was already covered by an existing test.

# Validation

- `yarn workspace @quereus/quereus run test` (11,777 passing) and `run lint` pass, and so do the tests of every other workspace, run against a fresh `tsc -b` build. After that run one new test was split in two; the three changed specs and lint were run again and pass.
- With `QUEREUS_FORK_STRICT=1`, only the specs in `test/optimizer/` were run, and they pass. The two new `parallel-fanout` tests that execute such plans are skipped there, like the others in that file: the harness reports a fork violation for a Project or Sort above a fan-out or an `EagerPrefetch`, which `docs/runtime-parallel.md` describes as a false positive. The left join plan fails there with the fan-out rule switched off too.

# For the reviewer

- The affected queries now read the parent table, one lookup for each row. That is the intended plan.
- The callers of `extractEquiPairsFromCondition` that the ticket lists as right (`rule-semijoin-existence-recovery.ts`, `coverage-prover.ts`, `rule-join-key-inference.ts`) were not changed. Of these only `coverage-prover.ts` was read again.
- The store-mode logic tests (`yarn test:store`) were not run: nothing here depends on the storage module.
- `.release-notes.pending.md` was not edited; it has no entry for this fix.
