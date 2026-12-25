---
description: A lens (a logical table over stored ones) can declare defaults, collations, checks and foreign keys of its own. Several of them are skipped or checked against the wrong value, and `o.*, c.*` in a lens uses only the last star.
architecture: docs/lens-constraints.md, docs/lens-default-mapper.md
difficulty: hard
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What a logical table declares for its columns is not honored

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| An upsert through a lens skips the checks and foreign keys that only the logical table has. | Lenses with rules of their own. | small |
| A default on a logical column is not used, and NULL is stored in a column declared `not null`. | Lenses with a default on a logical column. | medium |
| A collation declared on a logical column is ignored, so near-duplicates are accepted. | A case-insensitive logical key. | medium |
| A foreign key on a logical table is checked against the wrong value when its column is computed. | A computed key column. | medium |
| Clearing an optional logical column with a bound NULL fails. | A logical table split over several stored tables. | medium |
| A lens that selects `o.*, c.*` uses only the last star, so a shared column name reads from the wrong table. | A hand-written lens over a join. | small |

**Where to look:** packages/quereus/src/schema (lens compiler and prover), packages/quereus/src/planner/mutation (decomposition). This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored`, `backlog/bug-lens-child-side-fk-across-members-unenforced`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
