---
description: A named query is run again for each row of a join (9.7 seconds where 0.06 is possible), an `exists` that does not depend on the outer row likewise, and totals take about 30 % longer because log text is built although logging is off.
architecture: docs/runtime-caching.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: performance
likelihood: common
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Queries repeat work that one run would do

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| A query named in `with` is run again for each row of a join. Writing `as materialized` avoids it. | Joining to a named total. | small |
| An `exists` that does not depend on the outer row is run again for each row. | Such a condition on large tables. | small |
| Totals take about 30 % longer than needed, because log text is built although logging is off. | Everyone. A few lines. | small |

**Where to look:** packages/quereus/src/planner (materializing a `with` query and an uncorrelated subquery on the inner side of a loop), src/runtime/emit/aggregate. This names the area; the cause was not traced here.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.
