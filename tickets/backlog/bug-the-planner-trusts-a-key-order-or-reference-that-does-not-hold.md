---
description: Four queries lose or keep rows because the plan relies on a fact that is not true at that point: an ascending key that is read from high to low, unique rows that are not unique, a parent that has not arrived yet, or a filter moved before the grouping.
architecture: docs/optimizer-fd.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: wrong-result
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# The planner trusts a key, an order or a reference that does not hold

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A join to a grouped query loses almost every row when the group key is read from high to low. | Grouping over `order by key desc limit n`, or over a table with a descending key, and joining the result. | small |
| While a child row waits for its parent inside a transaction, a search for rows without a parent finds none. | Loading children first and then looking for missing parents. | medium |
| `distinct` over the rows returned by an update or delete keeps duplicates. | Reading back changed rows without the key. | small |
| A filter on a group can run before the grouping and give counts that are too low. | Grouping on a case-insensitive column and filtering by exact spelling. | small |

**Where to look:** packages/quereus/src/planner (physical properties, key and order claims, predicate push-down). This names the area; the cause was not traced here.

**Beside it:** `backlog/debt-nothing-checks-advertised-row-order`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
