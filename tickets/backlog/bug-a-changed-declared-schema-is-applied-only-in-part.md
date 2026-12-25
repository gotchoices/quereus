---
description: Applying a changed declaration to an existing database leaves out some of the changes without saying so, so an old and a new database with the same declaration behave differently. Seed rows can also land in the wrong columns.
architecture: docs/schema-declarative.md
difficulty: medium
repro: each row below was shown by a run on v6.3.0 (sync server: on the v6.4.0 source); v6.4.0 has the same code by reading
severity: corruption
likelihood: unusual
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# A changed declared schema is applied only in part

| What goes wrong | Who meets it | Size of the fix |
|---|---|---|
| Seed rows are stored in the wrong columns. | A seed with a column list, or a seed without one after a column was added in the middle. | small |
| Taking `null` or `not null` out of a declared column changes nothing in an existing database, but does in a new one. | Upgrades by declared schema. | small |
| Changing what a key does on conflict is silently ignored. | A declared key with `on conflict`. | medium |
| An index that the declaration moves to another table is not moved, so the new table accepts duplicates. | An index that keeps its name and columns and changes its table. | small |

**Where to look:** packages/quereus/src/schema/schema-differ.ts and its callers, the seeding of a declared schema. This names the area; the cause was not traced here.

**Beside it:** `implement/bug-a-second-schema-apply-makes-text-keys-case-sensitive`.

Start with a test that shows each fault on the current version. A row that no longer fails is struck out. The rows are independent of each other, so one can be fixed and the others left.

A fix that changes the rows a query returns needs the semantics edition of `bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them`.
