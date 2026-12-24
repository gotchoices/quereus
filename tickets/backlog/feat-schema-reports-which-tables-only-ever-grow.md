description: Some tables are designed so records can be added but never changed or removed. Let a program ask the database which tables those are, and whether any other rule depends on a record being missing from them, so data can be shared between machines more cheaply where that is safe.
prereq: feat-a-constraint-says-whether-it-needs-a-row-present-or-absent
architecture: docs/write-scope.md
files:
  - packages/quereus/src/func/builtins/schema.ts (the `*_info` table functions; `checkConstraintInfoFunc` is the closest)
  - packages/quereus/src/schema/table.ts (`RowConstraintSchema`, `RowOpFlag`)
  - packages/quereus/src/schema/manager.ts
  - packages/quereus/src/planner/analysis/check-extraction.ts
  - docs/functions.md
  - docs/write-scope.md
tradeoffs: The same facts can be worked out by a host that parses constraint text itself, badly. It has one known consumer, and it adds public surface to keep stable.
----

# The schema reports which tables only ever grow

## Why

Write scope describes one prepared statement. A storage module that wants to store an insert-only table differently needs a fact about the **table**: that no statement, now or later, can update or delete its rows, and that no rule elsewhere relies on a row being missing from it.

Optimystic's `feat-table-asks-for-set-storage-by-tag` is the consumer. It adds what only it knows, such as whether a key can collide.

## What is wanted

For each table, from the catalog and without planning a user statement:

- **Can a row be updated? Can one be deleted?** The answer is no when a declared check scoped to that operation can never pass. The common form is `constraint InsertOnly check on update, delete (false)`. Name the constraint that settles it.
- **Which columns can be updated**, where that is decidable. A foreign key needs only the referenced columns to stay fixed, so a table that allows renames can still be a dependable parent. If it cannot be decided, answer "any".
- **Does the primary key cover every column?** If so, two rows with one key are the same row.
- **Every constraint on insert**, with the dependence class and tables from the prerequisite ticket.
- **Who depends on absence from it.** Every check, foreign key and assertion anywhere in the database that is classed `absence` and reads this table, by name.

Offer it both as a typed API and as a table function, so an author can query it.

## What must hold

- **Conservative.** An unknown answer reads as "yes, it can change" or "yes, something depends on its absence".
- **Cascades count.** `on delete cascade` or `on update set null` from a parent changes rows with no statement naming the table. If the table's own rules would refuse the cascade, say so. Check what the engine does today before relying on it.
- **Ways around a check count.** Settle whether `insert or replace`, `on conflict do update`, dropping a column or a disabled pragma can remove or alter a row despite the constraint, and report accordingly.
- **It follows the schema.** Adding or dropping a constraint changes the answer, and a caller can find out that it did.
- **A constraint marked unverified** is still a rule on future writes. Report the state and let the caller decide.
- **Lens tables.** Constraints may be declared on a logical table while storage belongs to the basis table. Decide what is reported for a basis table that can also be written directly. Recommendation: report the basis table's own rules only.

## Tests that pay for themselves

An insert-only table; one that allows a rename; one reached by a cascade; and one that is insert-only but that another table's `not exists` check reads.
