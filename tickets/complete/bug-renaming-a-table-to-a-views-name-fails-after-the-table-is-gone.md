---
description: Renaming a table to a name that a view already has is now refused before anything changes, instead of losing the table. A new schema version that removes a view and gives its name to a renamed table now applies.
architecture: docs/sql-alter.md
files:
  - packages/quereus/src/runtime/emit/alter-table.ts   # `runRenameTable`: the view check
  - packages/quereus/src/schema/schema-differ.ts   # `generateMigrationPlan`: `viewDropsFirst`; `UndoRenderer.tableRenamesLanded`
  - packages/quereus/src/runtime/emit/schema-declarative.ts   # `ruleStillReachingReleasedObject`
  - packages/quereus/test/logic/41-alter-table.sqllogic   # § 4
  - packages/quereus/test/logic/50.2-declare-schema-renames.sqllogic   # § 30
  - packages/quereus/test/logic/50.4-declare-schema-apply-restore.sqllogic   # § 23
  - packages/quereus/test/schema/differ-undo-plan.spec.ts
  - packages/quereus-store/test/view-mv-persistence.spec.ts
  - docs/schema-declarative.md, docs/schema-undo-plan.md, docs/sql-alter.md
repro: verified
severity: corruption
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

Tables and views share one set of names, but `alter table … rename to …` checked the new name against tables only. The view was found later, by `Schema.addTable`, when the storage had moved and the old catalog entry was gone. `apply schema` hit the same failure whenever a declaration removed a view and gave its name to a renamed table, because every rename ran before every `DROP VIEW`.

# What changed

- **`runRenameTable`** checks views beside tables, before the first side effect, and refuses with `Cannot rename table 'a' to 'b': a view with that name already exists`.
- **`generateMigrationPlan`**: when a table rename takes the name of a view the plan drops, the plan starts with all `DROP ASSERTION`, all `DROP MAINTAINED` and all `DROP VIEW`, under the old table names, and the renames follow. Any other plan keeps its order and text.
- **`ruleStillReachingReleasedObject`** skips a removed name that a table holds now.
- **Docs**: the new order, the known limit, the undo naming rule and the refusal.

# Known limits

- If a step after such a rename fails while a body that read the view is still there (a view or maintained table that stays, or a CHECK or DEFAULT the plan changes later), the unwind leaves that body reading the table, and the apply reports the schema as partially migrated. The rows are kept. Recorded as a `NOTE:` in `generateMigrationPlan` and in `docs/schema-declarative.md` § Migration Order.
- A database already damaged by the old fault is not repaired.

## Review findings

No source, test or doc edits were needed. The implement diff was read before the handoff summary, and its claims were checked against the code and by running about 14 declarations and 20 direct statements in a temporary spec, since deleted.

**Correctness: no defect found.**

- Applied, with an empty re-diff: a removed maintained table that reads the removed view; a view renamed by hint while a table takes its old name; a removed CHECK that read the view; an assertion that stays and names the view (it is dropped and recreated); a self-referencing table with a foreign key into it, whose rules still enforce afterwards; a column rename with an index and a dependent view in the same plan.
- Refused with nothing changed: a CHECK that stays and reads the name (refused at the first step, as documented); a rename onto the name of a materialized view the declaration removes; two renames in a chain, `u` to `t` and `t` to the view's name (refused when the diff is computed, by an existing rule).
- A step that fails after the rename restores the catalog when no remaining body reads the view.

**Same fault elsewhere: none found.** Creating a table, a view or a materialized view over a taken name, and renaming a materialized view onto a view's name, are all refused with the existing objects intact. Renaming a table to a name that only another schema's view holds still works.

**The handoff's gaps.**

- The known limit was only inferred for a maintained table that stays. It is now observed: the unwind leaves its body reading the table, the apply reports a partial migration, and the rows are kept. The existing `NOTE:` already says this.
- The skip in `ruleStillReachingReleasedObject` does not ask whether the released object was a view. That is harmless: a rename onto a removed table's name is refused, and a name dropped and created again is never released.
- "Every plan that changes its order failed before" was checked by reading the code and holds: the view exists until its drop, and the rename used to run before it.

**Docs.** The changed passages match the behaviour seen. The corrected sentence on view drop order matches `computeSchemaDiff`, which lists declared views first and then removed ones, with no dependency sort. `docs/sql-alter-rename.md` and `docs/schema-rename-detection.md` say nothing about the order or the name conflict, so they needed no change.

**Tests.** None cut and none added. Each one covers a different layer: the statement, the plan order, the restore, the undo text and round trip, and the store after a reopen.

**Structure, types, cleanup, performance.** Nothing to change. The plan steps moved into small named functions used by both orders, so the statements are not duplicated, and the added check is a scan of the renames against the dropped views.

**Tickets and tripwires.** No tickets filed, because no finding needed one. No new tripwires; the known limit was already recorded at its site.

**Validation.** `yarn build`, `yarn lint`, `yarn typecheck`, `yarn docs:check` and `yarn test` (every workspace) pass. In store mode the logic files numbered 41 and 50 pass (68 tests); the full `yarn test:store` was not run.
