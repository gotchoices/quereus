---
description: The planner takes an assertion as always true, so rows that break one cannot be found or repaired. Assertions over groups let violations through, and the first commit after an assertion is created can skip it. Each commit also plans every assertion again.
architecture: docs/optimizer-assertions.md, docs/sql-constraints.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Assertions are trusted as facts, skipped, or checked wrongly

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| The planner treats assertions as always true. Rows that break one cannot be found or repaired inside the transaction, repeated queries stay wrong after the assertion is dropped, and a table of the same name in another schema loses rows. | Everyone who uses assertions. Not using them as facts for planning fixes all three. | small |
| An assertion that counts groups lets violations through and refuses valid work. | An assertion over a grouped subquery. | medium |
| The first commit after an assertion is created can skip it. | An assertion that groups by a unique column which is not the key. | small |
| Each commit plans every assertion over a whole table again: 7 ms a commit with five. | Several assertions. | small |

**Where to look:** packages/quereus/src/runtime (deferred constraints and assertions), packages/quereus/src/planner (facts taken from assertions). This names the area; the cause was not traced here.

**Beside it:** `backlog/bug-assertion-created-over-violating-rows-is-used-as-fact`, `implement/bug-an-assertion-is-gone-after-a-reopen`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
