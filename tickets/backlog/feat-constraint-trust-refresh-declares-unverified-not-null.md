description: A table kept up to date from a query can copy a column whose NOT NULL the source declares but cannot vouch for. If the source column gains that NOT NULL after the derived table already exists, refreshing the derived table fails whenever an old row still has no value, because the refresh insists on checking rows that the design says are allowed to stay.
prereq: declared-vs-verified-shape-checks-compare-declarations
architecture: docs/materialized-views.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`classifyBackingReshape` :2372 — `tightenNotNull` pushed at :2404 and :2446; the post-reconcile ops run after `rebuildBacking`, ~:2764; `reshapeOpToChange` ~:2537)
  - packages/quereus/src/vtab/module.ts (`SchemaChangeInfo` `alterColumn` arm :993-1026 — `setNotNull: true` must throw CONSTRAINT when a row holds NULL)
  - packages/quereus/src/vtab/memory/layer/alter-column.ts (`planTightenNotNull` :242), packages/quereus-store/src/common/store-module-alter-column.ts (:374-410)
tradeoffs: It needs a new way to ask a storage module to declare NOT NULL without scanning, which every module that hosts derived tables must then implement, for a case that today fails loudly and is fixed by dropping and recreating the derived table.
----
# Refresh cannot give a derived column an unverified NOT NULL when rows violate it

## Where this comes from

Filed while planning `declared-vs-verified-shape-checks-compare-declarations`. After that ticket, a maintained table (or a materialized view's backing) declares a copied column NOT NULL whenever its body declares NOT NULL, including when the source cannot verify it over stored rows; the derived column then reads as "declared, unverified" and may hold NULL. Creating such a table works: the create-fill stores rows as given.

## The gap

The derived table exists first, over a source column that is nullable. Then the source column is given NOT NULL by a storage module whose `set not null` does not scan the existing rows and reports the column unverified (Lamina's `alter column … set not null` with no literal default is this). The body's declaration changes from nullable to NOT NULL, so the derived table is marked stale (existing behaviour for a shape change). On `refresh`, the reshape pass plans a `tightenNotNull` step for the backing column, which runs the hosting module's `alterTable` with `setNotNull: true`. That call's contract is to scan and throw if any row holds NULL, and both shipped hosts do. If an old source row has no value, the refresh fails with the module's "contains NULL values" error and the table stays stale. Dropping and recreating the derived table succeeds.

By the first principle of the declared-versus-verified design this should succeed: the derived column should become NOT NULL and unverified, with the violating rows stored.

## Expected behaviour

Refreshing a stale derived table whose body now declares a column NOT NULL without verifying it declares the backing column NOT NULL and keeps every derived row, including ones with no value in that column. A column the body verifies (a source that vouches for its NOT NULL, or a body that filters the NULLs out) is still tightened with the validating scan, as today.

## Notes for whoever plans this

- The reshape knows which case it is in: `BackingShape.unverifiedNotNull` lists the columns the body declares but does not verify.
- The missing piece is a way to tell the hosting module "declare NOT NULL, do not scan": an option on the `alterColumn` arm, or a separate arm. It must be something the memory, store and isolation modules all implement, and a module that does not must fail the reshape as inexpressible, with the existing "alter the table to the new shape and re-attach, or drop and recreate" message.
- A `NOTE:` at the `tightenNotNull` site points here.
