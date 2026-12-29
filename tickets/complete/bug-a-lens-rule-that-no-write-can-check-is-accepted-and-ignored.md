---
description: A rule on an application-facing table that compares columns kept in two different storage tables was accepted and never checked. Applying the schema now refuses such a rule, or warns when the storage module chose the split.
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/schema/lens-unridable-rules.ts
  - packages/quereus/src/schema/lens-compiler.ts
  - packages/quereus/src/schema/lens-prover.ts
  - packages/quereus/src/schema/table.ts
  - packages/quereus/src/planner/mutation/multi-source.ts
  - packages/quereus/test/lens-prover.spec.ts, packages/quereus/test/lens-ack.spec.ts
  - docs/lens-constraints.md, docs/lens-prover.md, docs/schema-declarative.md, docs/view-updateability.md
---

# What was built

A write through a logical table over several storage tables becomes one write for each of them, and a rule is attached to the write whose table owns every column it reads. A rule over columns of two tables fits none and was dropped with only a debug log. `apply schema` now reports it (`reportUnridableRules`):

| Rule over two tables | Hand-written join | Join the engine makes from a module's advertisement |
|---|---|---|
| `check` | error `lens.unrealizable-constraint` | enforced as before, no message |
| foreign key, `unique`, declared primary key | error `lens.unrealizable-constraint` | warning `lens.unenforced-constraint` (new) |
| primary key the table does not declare | warning | warning |

The warning can be acknowledged and escalated like the others, and replaces the untrue `lens.no-backing-index` for such a key. Nothing is reported for a join that takes no writes, for a key the join itself keeps unique, or for a rule with a column whose owner is unknown. Nothing changes at write time, and rows already stored are not examined.

**Release note:** a schema that deployed before can now be refused. The entry is in the untracked `.release-notes.pending.md`.

# Review findings

**Checked:** the implement diff against the write gate (`constraintsForOp`), the column-owner resolver, the prover's classification and the acknowledgment step; then about 20 schemas run as probes: `using` joins, three tables, left joins, bare and qualified names, computed columns with and without an authored inverse, unnamed keys, nullable and not-null storage keys.

**Fixed here (minor)**

- *Acknowledgment fingerprint.* The documents and the comment say that a different split re-surfaces an acknowledged warning, but the fingerprint held only the table names, so moving a column between the same tables kept the acknowledgment. It now holds the columns of each table. One assertion was added to the existing test of the advertised split.
- *Stale document.* `docs/view-updateability.md` still said that a rule over several member tables is silently dropped, checks included. It now says that the deploy warns for foreign keys and keys, and that checks are enforced.

**Filed (one ticket)**

- `bug-sound-unique-over-a-join-refused-when-storage-key-is-nullable` (backlog). The implementer recorded one sound key that is refused, over the optional side of an outer join. A second one turned up: a `unique` that rests on a storage `unique` over a nullable column. Asking the proof only over non-null rows was tried and proves neither, because the planner has no uniqueness fact to work from; the fix is in the planner and affects every query plan. The `NOTE:` at `joinGuaranteesKey` and `docs/lens-constraints.md` § Current limitations name both cases.

**Checked and found sound**

- Two unnamed `unique` rules cannot be confused when `lens.no-backing-index` is removed by label: the engine names them by their columns.
- A check over a computed or authored-inverse column of a join is refused by the prover already, so the "unknown owner" exception hides nothing there. For an advertised split the gap stands as recorded in `bug-lens-child-side-fk-across-members-unenforced`.
- `joinGuaranteesKey` cannot accept a wrong key: added output columns do not change whether the key columns are unique.
- Error handling and resources: a body that fails to plan counts as not proved. The extra plan is built only at deploy and only for a key over two tables.
- Tests: none restates the implementation or uses a mock of the engine; none was cut.

**Tripwires:** none new. The two `NOTE:` comments in `lens-unridable-rules.ts` belong to filed tickets.

**Run on 2026-12-29 after the changes, all passing:** every spec file of the engine (11,601 tests, in four parallel groups), eslint, both type checks of the engine, `docs:check`, every other workspace's suite against a fresh build, and `test:scripts`. **Not run:** `yarn test:store` and the strict modes of `yarn check`.
