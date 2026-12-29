---
description: A rule on an application-facing table that compares columns kept in two different storage tables was accepted and never checked. Applying the schema now refuses such a rule, or warns when the storage module chose the split.
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/schema/lens-unridable-rules.ts   # new: `reportUnridableRules`, the whole decision
  - packages/quereus/src/schema/lens-compiler.ts   # the call between `proveLens` and `applyAckGovernance`
  - packages/quereus/src/schema/lens-prover.ts   # new advisory code; `constraintLabel` and `planBody` exported
  - packages/quereus/src/schema/table.ts   # `declaresPrimaryKey`
  - packages/quereus/src/planner/mutation/multi-source.ts   # `joinBodyTakesWrites`
  - packages/quereus/test/lens-prover.spec.ts, packages/quereus/test/lens-ack.spec.ts
  - docs/lens-constraints.md, docs/lens-prover.md, docs/schema-declarative.md
difficulty: medium
---

# What was built

A write through a logical table over several storage tables becomes one write for each of them. A rule is attached to the write whose table owns every column it reads (`constraintsForOp`). A rule over columns of two tables fits none and was dropped with only a debug log. `apply schema` now reports it:

| Rule over two tables | Hand-written join | Join the engine makes from a module's advertisement |
|---|---|---|
| `check` | error `lens.unrealizable-constraint` | enforced as before, no message |
| foreign key, `unique`, declared primary key | error `lens.unrealizable-constraint` | warning `lens.unenforced-constraint` (new) |
| primary key the table does not declare | warning | warning |

- The message names the table each column is read from.
- The warning can be acknowledged, appears in `quereus_lens_advisories`, and can be made an error for each table with the existing policy tags.
- For such a key `lens.no-backing-index` is no longer given: the scan it describes never ran.
- Nothing changes at write time. The debug logs stay.

# Where this differs from the ticket

I ran the ticket's rule on more shapes first. As written it would have refused schemas that are sound, so three cases were added:

1. **Joins that refuse every write.** The prover's read-only verdict looks at the key only, so `distinct`, `limit`, `group by`, `cross join` and `full join` bodies count as writable although each write through them fails. `joinBodyTakesWrites` recognizes them and nothing is reported.
2. **A key the join keeps unique.** `select o.id as oid, l.n … join l on l.oid = o.id` with key `(oid, n)`, where `l` has the storage key `(oid, n)`, is a normal parent and child mapping. The prover cannot prove the key, because the output lacks `l.oid`. `joinGuaranteesKey` plans the body again with every source column in the output and asks the same question. If it holds, nothing is reported. It does not mark the key `proved`, so no plan or write changes.
3. **A primary key nobody declared.** Without a declared key, all columns become the key. Refusing that would refuse a rule nobody wrote, so it is a warning.

The function is `reportUnridableRules` in its own file instead of `unridableRuleDiagnostics` beside the foreign key check, because it covers checks and keys too and also removes the untrue warning.

# Tests

In `lens-prover.spec.ts`, "rules over columns of two storage tables":

- four rules (check, check on the join column, `unique`, foreign key) are refused in one deploy with both tables named, and the schema deployed before still takes writes;
- rules that one side can carry deploy and are enforced on insert and update, including `id < shipped` when `id` is read from the other table, which is the remedy the documents give;
- five join shapes that take no writes deploy with such a rule, and each really refuses insert and update;
- a key the join keeps unique deploys without a warning; the same key without the storage key is refused;
- an undeclared key only warns;
- over an advertised split: the check is enforced, the key and the foreign key warn, an acknowledgment silences both, `error-on` refuses the deploy.

`lens-ack.spec.ts`: the list of advisory codes has the new one. No existing test had pinned the drop.

**Run on 2026-12-29, all passing:** every spec file of the engine (11,601 tests), every other workspace's suite, `test:scripts`, the engine's lint and type checks, `docs:check`. The engine files were run in four parallel groups instead of `yarn test`. **Not run:** `yarn test:store` and the strict modes of `yarn check`.

# Known gaps

- **A sound key that is still refused:** one that includes a nullable column from the optional side of a left join (`o left join l`, key `(o.id, l.n)`). The proof does not cover outer joins. There is a `NOTE:` at `joinGuaranteesKey`, and the documents say so.
- **A check that is refused although it reads one table:** its subquery reads another table's column with the same name as a logical column. The write gate dropped it for the same reason, so the refusal is right but the message names a column the rule does not read from this row. Added to `bug-cross-relation-check-unenforced-on-a-join-body`.
- **Still silent:** on an advertised split, a foreign key or key with a column the advertisement does not map explicitly. Its owner is unknown. Read in the source, not run. Added to `bug-lens-child-side-fk-across-members-unenforced`.
- Rows already stored are not examined.

# Settled from the ticket's "Not verified"

A lens body cannot be a union: the parser refuses it ("must be a single SELECT"), so there is no such gap there. A self-join still gives both sides the same owner and is not reported.

# Release note

A schema that deployed before can now be refused, and a program that declares its schema at every start does not start until the rule is moved. An entry is in the untracked `.release-notes.pending.md`, which is not part of the commit.
