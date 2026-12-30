description: Selecting all columns of a view by its name now works in the remaining cases (repeated column names, recursive queries), and views read without an alias keep simpler query plans.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts   # view branch of `buildFrom`; `nameViewColumns`
  - packages/quereus/src/planner/nodes/project-node.ts   # `withRelationName`
  - packages/quereus/src/planner/nodes/alias-node.ts   # `buildType`
  - packages/quereus/src/planner/nodes/internal-recursive-cte-ref-node.ts   # `relationName`
repro: verified
----
# What was done

`bug-qualified-star-over-an-unaliased-view-fails` had already made `v.*` work for a view without an alias. This ticket finished the rest:

- `AliasNode` numbers repeated column names (`a`, `a:1`), so a view or subquery that groups by two columns of one name can be read, with and without an alias.
- `c.*` works in the recursive step of a recursive query `c`.
- A view without an alias whose body ends in a projection gets its name on that projection (`ProjectNode.withRelationName`) instead of through an extra `AliasNode`. Other bodies still get one.

# Review findings

**Checked.** The implement diff, `ticket(implement): bug-a-star-on-a-view-without-an-alias-fails-or-returns-too-many-columns`, and the code around it. By running statements against the build:

- `v.*` over 14 view forms, among them `distinct`, window function, sort, limit, join, CTE, no `from`, a mixed-case name and `main.v`.
- Views in joins, `using`, a correlated subquery and `group by`; a CTE with the name of a view.
- `update`, `insert`, `delete` and `returning` through a computed view and one with `with inverse`. This closes the ticket's gap on `with inverse`: the writes give the right rows. No test was added, because the existing write tests pass over the same path.
- A maintained table over `v.*`, and import of a saved view and a saved maintained table that name a hidden table.

**Fixed in this pass.** `.release-notes.pending.md` does exist; it is git-ignored, so `git status` does not list it. It now has the hidden-table change and the repeated-name fix. The import of a materialized view with such a body was run and is refused; that the store then reports it in `RehydrationResult.errors` was read in the code, not run.

**Added to an open ticket.** Two result names that differ only in letter case (`select a as x, a as X`, or `select *` over tables with `id` and `Id`) fail with "already exists in the same scope". This is older than this ticket. The cause is `disambiguateColumnNames`, which `bug-a-repeated-column-name-or-a-semicolon-in-a-name-breaks-queries` (backlog) already covers, so it is a new row there. Another row of that ticket, the same total selected twice in a subquery, no longer fails and is struck out.

**Source, tests.** No change needed. The new tests each cover a different body form or a reproduced failure, and none repeats the implementation.

**Docs.** `docs/sql-select.md`, "Source names", already states the rule. The changed line in `docs/optimizer-rules.md` matches the rule's code.

**Tripwires.** None new. The cost of an `AliasNode` for modules that implement `supports()` is tracked by `bug-table-alias-stops-query-module-growth` (backlog).

**Not checked.** What limit a module receives for `limit 1` on a view that passes rows through, as the implementer noted.

**Validation.** `packages/quereus`: 11707 tests pass in memory mode and 11700 in store mode, and lint passes. The tests of all other workspaces, `docs:check` and the typecheck of every package pass.
