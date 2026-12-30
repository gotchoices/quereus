---
description: When the planner changed the order of a join of three or more sources, it kept only `on` conditions of the form `column = column` and dropped every other one, so queries returned rows that do not match. It now keeps every condition, and leaves the order alone where another order would not be safe.
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts   # `extractJoinGraph`, `relationsReadBy`, `reorderHazard`, `isDueAt`, `joinConditionFor`, `areConnected`, the two builders
  - packages/quereus/test/optimizer/join-quickpick.spec.ts   # block "a reordered spine keeps every ON condition"
  - packages/quereus/src/schema/derivation-stamp.ts   # history line of edition 2
  - packages/quereus/src/planner/optimizer.ts   # comment at the rule's registration only
  - docs/quickpick-design.md, docs/optimizer-joins.md
repro: verified
severity: wrong-result
likelihood: normal-use
difficulty: medium
---

# What changed

`JoinGraph.conjuncts` replaces `predicates`. It holds every `and`-part of every ON condition with the set of relations it reads, including what a subquery reads through its correlation. `isDueAt` says whether a join of two sets of relations is the first place where a part can run. Exactly one join of any join tree answers yes, so a part is neither lost nor applied twice. The left-deep builder, the bushy builder and the "is this candidate connected" test all use it.

- One relation read: applied at the first join that takes the relation in.
- No relation read (`on ? > 0`): tied to the first relation.
- Three or more read: applied when the last one joins.
- A column of an enclosing query does not decide the place.

The rule now also declines (`reorderHazard`) when a condition is non-deterministic or writes, and when a relation reads a column of another one, as `cross join lateral json_each(t.j)` does. The old check for a relation that writes moved into the same function.

`BUILTIN_SEMANTICS_EDITION` was already raised to 2 since v6.4.0, so only this ticket's name was added to its history line.

# Decisions, all kept by the review

- **"Connected" is narrower than the ticket's text.** The ticket has the connected test use `isDueAt`. It does, but only for parts that read more than one relation. A part such as `v.x > 5` is applied at the join that takes `v` in, and that join is still a cross product, so it keeps the 10× penalty. The penalty only steers the greedy tour; the final cost comparison does not contain it.
- **Conditions are split as written, not through `normalizePredicate`** as before. The normalizer rewrites `(not not a) = 1` to `a = 1`, which is another result. That is a separate defect, filed as `bug-a-double-not-inside-a-comparison-is-dropped` (backlog). The cost: `not (a.x <> b.x or b.y <> c.y)` is now one part that waits for all three relations, where it used to be two. Key detection is not affected, because `JoinNode` and the physical join rules normalize for themselves.
- **The guard for lateral sources does cost some plans.** The ticket assumed that such a join was never reordered successfully. That is not so: at HEAD, `select t.id, e.value from t cross join lateral json_each(t.j) e join (values (7), (8)) w(y) on t.b = w.y` was reordered and gave the right rows, because `t` happened to stay on the left. It now keeps the written order. A `NOTE:` at the guard says how to get such orders back (the tours skip a relation until the ones it reads are placed). No slower query was measured, and none was looked for beyond the bench gate.

# Tests

All in `join-quickpick.spec.ts`, block "a reordered spine keeps every ON condition". Each of the eleven fails with the rule as it was at HEAD.

- Eight cases from one table: a condition that reads two relations in an inequality (the reported query), two in an equality over an expression, three, one, none, the joined relations only through an `exists`, an enclosing query, and one table with three lists. Each checks the rows, and that the plan differs from the one planned without the rule.
- A costly subquery in a condition over three ordinary tables: checks the rows only. With the condition kept, the order no longer looks cheaper.
- `random() > v.x` in a condition: the plan is the one planned without the rule.
- A lateral source among three relations: the same, and the rows are right. At HEAD this order failed with "No row context found".

# Validation

- `yarn workspace @quereus/quereus run test`: 11,655 passing. `test:store`: 11,648 passing.
- Tests of store, isolation, sync, sync-coordinator, plugin-leveldb, quoomb-cli and bundle: all pass. Not run: plugin-loader, quoomb-web, shared-ui, the IndexedDB, React Native and NativeScript plugins, and the strict variants (`test:fork-strict` and the others).
- Lint, `docs:check` and `bench:gate` pass. No gated work counter moved.
- A throwaway generator (not kept) ran 6,000 random joins of three to five sources with the rule on and off: tables, constant lists, CTEs and lateral subqueries, with the condition kinds above, and some inside a correlated subquery. 1,883 got another plan from the rule, 1,115 of those return rows, and no result differed. It did not cover text columns, collations or `using`.

# Related

`bug-join-order-depends-on-wall-clock` (backlog) owns the tour loop of the same file. Its last section already points here.

## Review findings

**Checked**

- The implement diff, before this summary, and the helpers it relies on: `splitConjuncts`, `combineConjuncts`, `collectPredicateAttributeIds`, `isCorrelatedSubquery`, `readsColumnsOf`.
- `isDueAt` by cases. Several relations: only the join where they first meet answers yes. One relation: only the join that takes it in bare. No relation: the same as relation 0. The two builders and `areConnected` share it, so they cannot disagree.
- The three decisions above. All are sound. The narrower "connected" test changes only which candidate a tour prefers, never the rows.
- The gap the implementer named (text columns, collations, `using`). A second throwaway generator (not kept) ran 12,000 random joins of three to five sources with the rule on and off, and compared rows and errors. Sources: tables, views, constant lists, grouped subqueries, subqueries with a left join, some left joins in the spine. Conditions: mixed collations, `like`, `in`, `exists`, `case`, `not (… or …)`, `between`, concatenation. A third of the runs had collected statistics. 1,084 queries got another plan, 390 of those return rows, 9 have a bushy shape. No result differed.
- Docs: `optimizer-joins.md`, `quickpick-design.md`, and the other places that name the rule (`optimizer.md`, `optimizer-rules.md`, `runtime-work-counters.md`, comments in `rule-semi-join-pushdown.ts` and `optimizer.ts`). They match the code.
- Tests: the eleven new ones are the reproduction or pin one placement rule each, and each positive case also proves that the order changed. None cut, none added.

**Found**

- Minor, fixed here: `reorderHazard` declines for a non-deterministic condition and says nothing about a non-deterministic relation, which looks like an omission. It is not one: the written order already runs such a relation again for each left row, and `rule-nested-loop-right-cache` keeps it that way on purpose. A comment at the site now says so.
- Outside this diff: `using` looks for the inner column names of a renamed subquery, `(select a as q from t) r(id)`. It fails, or it joins on the wrong column without a message. Same cause as the last row of `bug-valid-queries-fail-with-an-internal-message-over-column-names` (backlog), so it was added there with a reproduction. No new ticket.
- Major: none. No defect was found in the changed code.
- Tripwires: none new. The `NOTE:` about orders lost to the lateral guard, written by the implementer, is the right place for that one.

**Run after the review's edits:** engine tests 11,655 passing, 23 pending; engine lint, `docs:check` and `bench:gate` pass. Not run again: `test:store` and the other packages, because the only source edit after the implementer's run is a comment.
