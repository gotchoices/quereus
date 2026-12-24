description: A rule that requires another record to exist behaves very differently, when data is copied between machines, from a rule that requires one not to exist. Quereus reports both the same way; have it tell them apart.
architecture: docs/write-scope.md#constraints
files:
  - packages/quereus/src/planner/analysis/write-scope.ts (`WriteConstraint`, `locality`)
  - packages/quereus/src/planner/analysis/write-site-analysis.ts (`checkConstraints`, `childForeignKeys`, `assertionConstraints`)
  - packages/quereus/src/planner/building/constraint-builder.ts (`needsDeferred`)
  - packages/quereus/src/planner/analysis/assertion-classifier.ts
  - docs/write-scope.md
difficulty: hard
tradeoffs: The only known consumer is Optimystic's planned storage for insert-only tables, which waits on a measurement there. If that is dropped, this has no user.
----

# A constraint says whether it needs a row present or absent

**Promote when Optimystic's `debt-concurrent-writer-cost-is-unmeasured` has been answered in favour of building set collections.** Background: `research/scoped-coordination.md` in the Sereus repository.

## The gap

`WriteConstraint.locality` is `row` or `cross-row`. A `cross-row` check can be affected by other rows, but it does not say how. For a host that merges rows from several machines, these two are opposites:

```sql
check (exists (select 1 from Participant P where P.Id = new.ParticipantId))
check (not exists (select 1 from Revocation R where R.StampId = new.StampId))
```

If only inserts can happen, the first can go from false to true and never back. A receiver that finds it false can wait. The second can go from true to false when a row arrives late, so no machine can settle it alone.

## What is wanted

For each constraint, alongside `locality`:

- **How it depends on other rows**, one of:
  - `none`: decided by the row alone.
  - `presence`: adding rows to the tables it reads can only turn it from false to true.
  - `absence`: anything else, including everything the analysis cannot classify.
- **Which tables it reads**, for every kind of constraint. A check reports none today, and an assertion reports only the first.
- For `presence`, **what must stay unchanged** in those tables: that rows are not deleted, and which columns must not be updated. A match on `ParticipantId` depends on `Participant.Id` and not on `Participant.Name`.

The names are suggestions.

## How the common cases classify

| Expression | Class |
| --- | --- |
| Only the row's own columns and deterministic functions | `none` |
| `exists` over filters, joins, `union` | `presence` |
| A foreign key, seen from the child | `presence` |
| `(select count(*) …) >= 3` | `presence` |
| `and` / `or` of `presence` and `none` | `presence` |
| `not` over `presence` | `absence` |
| `not in (select …)`, `except`, an outer join's missing side | `absence` |
| `count(*) = 0`, `count(*) <= 1` | `absence` |
| Reads of `committed.<Table>` | `absence` |
| `primary key`, `unique` | `absence` |
| An assertion of the form `not exists (select 1 from T where …)` where the predicate reads only one row of `T` | `none`; the assertion classifier already recognises this as a per-row check |

## What must hold

- **Conservative.** `presence` and `none` are guarantees. Anything uncertain is `absence`.
- **Three-valued logic is handled.** A check passes on null, so an expression can go from null (passing) to false. `x in (select …)` is null or false depending on what else is in the set, and a scalar subquery goes from null to a value. A shape that can pass, then fail, is `absence`.
- **Duplicates matter for counts.** `count(*)` over an inner join only grows, but over a grouped or limited subquery it may not.
- **Views are read through** to their base tables.
- A `row` constraint is `none`, and existing readers of `locality` see no change.

## Tests that pay for themselves

A table-driven spec over the cases above. A property test: for generated checks classed `presence`, adding random rows never turns a pass into a failure.
