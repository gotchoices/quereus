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

Tables and views share one set of names, but `alter table … rename to …` checked the new name against tables only. The view was found later, by `Schema.addTable`, when the storage had moved and the old catalog entry was gone. `apply schema` hit the same failure whenever a declaration removed a view and gave its name to a renamed table, because every rename ran before every `DROP VIEW`. Both were reproduced with the new tests before the fix.

# What changed

- **`runRenameTable`** asks `schema.getView(newName)` beside the table check, before the first side effect. The error is `Cannot rename table 'a' to 'b': a view with that name already exists`.
- **`generateMigrationPlan`**: when a table rename takes the name of a view the plan drops (compared without regard to case), the plan starts with all `DROP ASSERTION`, all `DROP MAINTAINED`, all `DROP VIEW`, then the renames. These steps and their undos use the old table names. Any other plan keeps its order and text; the tests that pin the broad plan text did not change.
- **`ruleStillReachingReleasedObject`** skips a removed name that a table holds now.
- **Docs**: the new order, the known limit, the undo naming rule and the refusal. One sentence in `docs/schema-declarative.md` § Migration Order said views are dropped dependents first. The code does not do that, and `docs/schema-undo-plan.md` already said the order does not matter, so the sentence was corrected.

# Tests added

| test | what it verifies |
|---|---|
| `41-alter-table` § 4 | refused in either letter case; table, rows and view unchanged; the rename works once the view is dropped |
| `50.2` § 30 | step order in `diff schema`; rows kept; a view that stays reads the table; a CHECK in `temp` that follows the renamed table does not fail the apply and still enforces; a table and a view exchange names; each re-diff is empty |
| `50.4` § 23 | a later `ADD CONSTRAINT` fails, and the table, a view over the replaced view, a maintained table and an assertion are all restored and still work |
| `differ-undo-plan.spec.ts`, two tests | full step order and undo text, with a maintained table that is detached and renamed in the same plan; forward-then-undo round trip |
| `view-mv-persistence.spec.ts` (store) | after the refusal, rows and view survive a reopen |

# Checked by hand, no test

Run in a temporary spec, since deleted. All behaved as the ticket asks:

- A CHECK that reads the view and stays, and an assertion that reaches it through a view that stays: both refused at `DROP VIEW`, with table and view unchanged.
- A maintained table that stays keeps its old rows until `refresh`, then follows the table.
- A CHECK or foreign key that follows the renamed table; a schema other than `main`; an apply inside `begin … commit`.

# Known gaps

- **Known limit, slightly wider than the ticket said.** If a step after the rename fails, the apply reports the schema as partially migrated when a body still read the view as the rename ran. That is a view or maintained table that stays, and also a CHECK or DEFAULT that the plan drops or changes, because those steps run after the renames. The unwind leaves such a body reading the table. Rows are kept. Seen for a view that stays, a dropped CHECK and a changed DEFAULT; for a maintained table it is inferred. Recorded as a `NOTE:` in `generateMigrationPlan` and in `docs/schema-declarative.md`. No test pins it.
- **"Every plan that changes its order failed before"** still rests on reading the code: the view exists until its drop, and the rename used to run before that drop.
- The skip in `ruleStillReachingReleasedObject` asks only whether a table holds the name, not whether the released object was a view. A released table cannot meet it, because a rename onto a removed table's name is refused.
- A database already damaged by this fault is not repaired, as the ticket states.

# Validation

All green after the last source edit: `yarn build`, `yarn test` (every workspace), `yarn typecheck`, `yarn docs:check`, and the `packages/quereus` lint. In store mode only the logic files numbered 41, 50, 53 and 93 were run (97 passing, the three changed files among them), not the full `yarn test:store`.
