---
description: A rule on an application-facing table that compares columns kept in two different storage tables is accepted when the schema is deployed and then never checked. Only a debug log mentions it, so rows that break the rule are stored.
architecture: docs/lens-constraints.md#current-limitations
files:
  - packages/quereus/src/schema/lens-compiler.ts   # `proveLens` and the acknowledgment step in the per-table loop (229-243); errors thrown together (268)
  - packages/quereus/src/schema/lens-column-owners.ts   # `makeOwningRelationResolver`: which storage table owns a logical column
  - packages/quereus/src/schema/lens-prover.ts   # `LensDiagnosticCode` (~92), `classifyConstraint` (1628), `collectColumnRefNames`
  - packages/quereus/src/planner/building/view-mutation-builder.ts   # `constraintsForOp` (1790); the debug logs at 392 and ~1238 stay
  - docs/lens-constraints.md   # § Current limitations, second and fourth bullet
  - docs/lens-prover.md   # § Coverage checklist, "Constraint realizability"
  - packages/quereus/test/lens-prover.spec.ts
repro: verified for a check over a hand-written join in `bug-cross-relation-check-unenforced-on-a-join-body` (2026-12-11). Foreign keys and unique keys were read in the source at v6.4.0, not run.
severity: wrong-result
likelihood: unusual
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What happens

```sql
declare schema main {
  table orders_core (id integer primary key, placed_on integer null)
  table orders_extra (id integer primary key, shipped_on integer null)
}
declare logical schema app {
  table orders (
    id integer primary key, placed_on integer null, shipped_on integer null,
    constraint ships_after_order check (placed_on <= shipped_on)
  )
}
declare lens for app over main {
  view orders as
    select c.id, c.placed_on, e.shipped_on
    from main.orders_core c join main.orders_extra e on e.id = c.id
}
```

`insert into app.orders values (1, 9, 2)` is accepted.

A write through such a table becomes one write for each storage table. Each rule is attached to the write whose table owns every column the rule reads (`constraintsForOp`). A rule over columns of two tables fits none of them and is dropped.

| Rule | Hand-written join | Join the engine makes from a module's advertisement |
|---|---|---|
| `check` over two tables | dropped | checked, by reading the whole row again |
| foreign key over two tables | dropped | dropped |
| `unique`, or primary key, over two tables, with no covering view | dropped | dropped |

For a unique key the deploy even reports `lens.no-backing-index`, which says that the key "enforces via an O(n) commit-time scan". That is false here.

# Expected

A rule is checked on every write that can break it, or the deploy says that it is not. This ticket does the second. The two open tickets below do the first.

# Direction

A function `unridableRuleDiagnostics(slot, obligations, readOnly, schemaManager)` beside `unenforceableLogicalFkDiagnostics`. It is called in the per-table loop between `proveLens` and `applyAckGovernance`, because a warning has to pass through the acknowledgment step.

- It looks only at rules that need a check at write time: `enforced-row-local` of kind `check`, `enforced-fk`, and `enforced-set-level` with mode `commit-time`. A proved key or a key with a covering view needs none.
- For each rule it takes the logical columns: of a check with `collectColumnRefNames`, of a key and a foreign key from their column lists. It asks `makeOwningRelationResolver` for the owner of each.
- Two or more different owners mean that no write can carry the rule. If one column has no known owner, it says nothing: that is another diagnostic's case, and a false refusal is worse than the log.
- A check on a table whose slot has `decomposition` members is skipped, since it is checked on the whole row. A read-only table is skipped.
- A table with one storage table can never match, so ordinary schemas pay a map lookup for each rule.

**A hand-written join: an error**, `lens.unrealizable-constraint`. Whoever wrote the rule also wrote the mapping and can change either. Text: "lens: check 'ships_after_order' on 'orders' reads columns of two storage tables ('placed_on' in main.orders_core, 'shipped_on' in main.orders_extra), and no single write carries both; the rule cannot be enforced. Keep the columns in one storage table, declare the rule on a storage table that holds both, or remove it."

**A join the engine made: a warning** with a new code, `lens.unenforced-constraint`, the same names, and "is not enforced". Here the storage module chose to split the columns. Its next version may choose otherwise, and the author cannot change it. An error would stop a schema from loading that has loaded until now. The warning appears in `quereus_lens_advisories`, can be acknowledged, and can be made an error for each table with the existing escalation setting. For such a unique key the `lens.no-backing-index` warning is not given, since what it says is not true.

The debug logs at write time stay as they are. Some drops there are right: an update that does not touch a key drops the key's check.

# What this can break

- A schema with a hand-written join and such a rule no longer deploys. `apply schema` fails before it changes anything, so the schema of the last successful deploy stays. An application that declares its schema at every start does not start until the rule is moved or removed. This belongs in the release note. Lenses are in the Beta tier (`docs/stability.md`).
- Rows that already break the rule are not looked at.
- `currentLensVerdict` proves a table again when its storage tables change and only logs errors. It does not need the new function, because which columns a body reads from where does not change then.

No stored format changes and no query gives another result. `BUILTIN_SEMANTICS_EDITION` does not rise.

# Related tickets

- `bug-cross-relation-check-unenforced-on-a-join-body` (backlog): checks the rule on the whole row for a hand-written join. It removes the error for checks.
- `bug-lens-child-side-fk-across-members-unenforced` (backlog): the same for foreign keys. It removes the warning for them, and should cover the hand-written join as well.

# Tests

`lens-prover.spec.ts`, or `55-lens-prover.sqllogic` where only the message matters:

- the example above is refused. The message names both tables. After the refusal the schema deployed before it still answers;
- a foreign key of two columns and a `unique` of two columns over the same join are refused;
- a check over two columns of one side, and a check over one column of each side given as two rules, deploy and are enforced on insert and update;
- a rule over the join column and a column of the other table (`check (id < shipped_on)`, `id` read from `orders_core`) is refused. This is the case a user may find surprising, so the message must say where `id` comes from;
- over an advertised member join: the check deploys and is enforced; the foreign key and the unique key deploy with the new warning and without `lens.no-backing-index`; acknowledged, they are not repeated;
- a table whose join body is read-only deploys.

Then run every `lens` and `view-mutation` test: some declare such rules on purpose to pin the drop. Each of those becomes a test of the refusal or of the warning.

# Not verified

- Whether a lens body that is a union can carry rules, and how they are attached there. If it can, look for the same gap and file it separately.
- `joinBodyColumnOwners` gives both sides of a self-join the same owner. Such a rule is not refused, and by the note there it is checked on each side with that side's own row. That stays.
