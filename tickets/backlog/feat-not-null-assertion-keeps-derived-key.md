description: Give query authors a way to say "this column must not be empty here" that stops with an error when it meets an empty value, instead of silently dropping the row the way a `where … is not null` filter does, while still letting a table built from the query keep its derived key.
prereq: filter-narrows-is-not-null-column-type
architecture: docs/types-inference.md
files:
  - packages/quereus/src/func/builtins/  # where a new scalar would be registered (return-types.ts for its announced type)
  - packages/quereus/src/planner/nodes/project-node.ts  # deriveProjectionColumnMap / projectKeys — key lineage through a projection
  - packages/quereus/src/planner/analysis/update-lineage.ts  # write-through lineage for an identity-like expression
  - packages/quereus/src/runtime/row-constraints.ts  # the NOT NULL error text a checked assertion would match
tradeoffs: The per-constraint trust state Lamina asked for as Part 2 may remove most of the need, and this adds a non-standard construct whose evaluation guarantees (when exactly it raises) are hard to state under an optimizer that prunes and reorders.
----
# A checked not-null assertion that keeps the derived key

Requested as "also wanted, after this" with Part 1 (`filter-narrows-is-not-null-column-type`) from Lamina's board, `per-constraint-trust-state-replaces-grandfathering-flags`; not needed first.

## Why

`where x is not null` narrows `x` by dropping rows. Where dropping is wrong — a derived table that must hold every source row — the author wants the opposite: the statement fails when a NULL arrives. `coalesce(x, …)` gives a not-null type but substitutes a value and loses the derived key (measured at v5.8.0: "body derives a 2-column primary key but the table declares 1").

## What a solution needs to decide

- **Spelling.** A scalar function (for example `assert_not_null(x)`), a cast-like form, or something else. A naming decision for the owner when this is planned.
- **Type and key.** It announces `x`'s type with `nullable: false`, and the projection must treat it as the same column as `x` for key derivation (`deriveProjectionColumnMap` today maps only bare column references) and for write-through lineage (its inverse is the identity).
- **When it raises.** An optimizer that prunes unused projections or reorders filters decides which rows the assertion ever sees. State the guarantee, probably "every row the statement returns or writes was checked", and make projection pruning keep an assertion whose column is dropped, or document that it does not.
- **Maintenance.** In a maintained-table body, a source write that would produce a NULL makes the maintenance write fail, which aborts the source statement. That is the "refuse loudly" option in Lamina's open design point 3; confirm it is the wanted behaviour.
- **Error text.** Reuse the NOT NULL message path in `runtime/row-constraints.ts`; `tickets/backlog/feat-not-null-error-never-says-the-not-null-was-implicit` is reshaping that message and the two should agree.
