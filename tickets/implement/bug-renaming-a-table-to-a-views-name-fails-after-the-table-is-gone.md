---
description: `alter table t rename to v` is refused when `v` is a view, but only after the table has been taken out of the catalog and its storage moved. With a stored database the rows are found under the view's name after a reopen, and the view does not load.
architecture: docs/sql-alter.md
files:
  - packages/quereus/src/runtime/emit/alter-table.ts   # `runRenameTable` (259): the name check (~268) looks at tables only; `schema.addTable` (352) finds the view
  - packages/quereus/src/schema/schema-differ.ts   # `generateMigrationPlan` (3667): renames come before every `DROP VIEW`; `UndoRenderer` (4215)
  - packages/quereus/src/runtime/emit/schema-declarative.ts   # `ruleStillReachingReleasedObject` (986)
  - docs/schema-declarative.md, docs/schema-undo-plan.md, docs/sql-alter.md
repro: read in the source at v6.4.0. Nothing was run.
severity: corruption
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
create table orders_old (id integer primary key);
create view orders as select id from orders_old;
alter table orders_old rename to orders;   -- error, as it should be
select * from orders_old;                  -- the table is gone
```

- In the same session `orders_old` no longer exists.
- With a persistent store, after a reopen `orders_old` is empty, `orders` is a table with its rows, and the view fails to load.

`apply schema` gets there when a new version removes a view and gives its name to a renamed table (`quereus.previous_name`). The apply fails and reports the schema as partially migrated.

# Why

Tables and views share one set of names. `runRenameTable` checks the new name against tables. The view is found by `Schema.addTable`, which runs after the module has moved the storage and the old entry was removed.

`generateMigrationPlan` puts every table rename before every `DROP VIEW`.

# Expected

A rename to a name in use is refused before anything changes. A declaration that replaces a view by a renamed table applies.

# Direction

**`runRenameTable`** also asks `schema.getView(newName)`, before the first side effect.

**`generateMigrationPlan`.** When a table rename takes the name of a view the plan drops, the plan starts with all `DROP ASSERTION`, then all `DROP MAINTAINED`, then all `DROP VIEW`, then the renames. Any other plan keeps its order and its text. Every plan that changes its order failed before.

- Assertions go first, because a view that an assertion reads cannot be dropped.
- All views and detaches move, not only the one. The undo runs in reverse. A body that reads the view has to come back after the rename is undone; otherwise undoing the rename rewrites it to read the table.
- These steps run before the renames, so they and their undo steps use the old table names.
- Constraint drops do not move.

**`ruleStillReachingReleasedObject`** skips a removed view whose name a table holds now. Otherwise a check in another schema that follows the renamed table would fail the apply.

# Edge cases

- The view's name differs in case only: refused.
- A table and a view exchange their names in one declaration: works.
- A view that stays and reads the name reads the table afterwards. A maintained table that stays and reads the name is stale until it is refreshed, as after any view that was defined anew.
- A check that reads the view and stays as written is refused at `DROP VIEW`, as documented. So is an assertion that reaches the view through a view that stays. Both come before any rename, so no rows are at risk.
- **Known limit.** If the apply fails after the rename and something that stays reads the replaced view, the apply reports the schema as partially migrated. The rows are kept. Note it at `generateMigrationPlan`.
- A rename onto the name of a table or maintained table that the same declaration removes is still refused before any change. That is not part of this ticket.

# Formats

No stored format changes and no query result does; `BUILTIN_SEMANTICS_EDITION` does not rise. A database that this fault already damaged is not repaired: the rows are in the table that has the view's name, and the old name can be given back by hand.

# Tests

- `test/logic/41-alter-table.sqllogic` § 4: refused, table and view unchanged, and the rename works once the view is dropped. Fails today.
- `test/logic/50.2-declare-schema-renames.sqllogic` § 30: order of the steps, rows kept, a view that stays, a check in another schema, exchanged names.
- `test/logic/50.4-declare-schema-apply-restore.sqllogic` § 23: a later step fails and everything is restored.
- `test/schema/differ-undo-plan.spec.ts`: order of the steps, undo text, round trip.
- `packages/quereus-store/test/view-mv-persistence.spec.ts`: after the refusal, rows and view survive a reopen.

# Related

`bug-apply-schema-drops-parent-before-new-foreign-key-to-it-fails` (backlog) also changes the order of steps in `generateMigrationPlan`, for another pair. The two can land in either order; the second one keeps the first one's tests.

# Not verified

- That a plan with a rename onto a dropped view's name never succeeded before. It follows from the fixed order of the steps.
