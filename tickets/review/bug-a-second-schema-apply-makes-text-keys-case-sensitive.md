---
description: With the store module, applying the same declared schema a second time silently made text keys case-sensitive. The schema comparison now knows which collation the store gives such a key, so a repeated apply changes nothing.
architecture: docs/schema-declarative.md#omitted-collations
files:
  - packages/quereus/src/schema/create-normalization.ts   # new: `normalizeColumnsForCreate`, the question to the module
  - packages/quereus/src/schema/schema-differ.ts   # `resolveDeclaredCollations`, `collationsAsDeclared`, `declaredColumnToSchema`, `declaredKeyMembers`; the pre-pass in `computeSchemaDiff`; `declaredIndexCanonicalBody`
  - packages/quereus/src/runtime/emit/schema-declarative.ts   # `diffAgainstLive`, used by `diff schema` and `apply schema`
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `normalizeBackingShape` calls the shared function
  - packages/quereus-store/test/apply-schema-key-collation.spec.ts   # new
  - docs/schema-declarative.md
  - docs/module-authoring.md
  - docs/schema.md
  - docs/schema-rename-detection.md
  - docs/store-catalog-persistence.md
repro: verified; 19 of the 23 new tests failed before the change
severity: wrong-result
likelihood: common
difficulty: medium
---

# What was wrong

The store gives a text key column that declares no `collate` its table's key collation (`NOCASE` by default). The schema differ expected the session default (`BINARY`), so the second `apply schema` planned `alter column … set collate BINARY` and re-keyed the table.

# What was built

`normalizeColumnsForCreate(db, table)` asks a module what it would make of a list of columns at create, through the module's existing `normalizeCreateSchema` hook. It is the code that was inside `normalizeBackingShape`, moved out; materialized views and the differ now share it. One small difference from the old code: a column the module leaves alone comes back as the caller's own object, not a copy.

`computeSchemaDiff` takes it as an optional fifth argument, `normalizeColumns`. Without it the differ behaves as before. Both emitters pass it through one helper, `diffAgainstLive`.

`resolveDeclaredCollations` settles each declared column's collation once per table, and the column comparison and the index comparison both read that answer:

- a declared `collate` stands;
- without one, a live column that holds the session default is unchanged;
- otherwise the module's answer is taken, which is the live value in the normal store case, and the value a fresh create would give when the live column holds neither default;
- a `materialized view` item has no declared columns, so its live columns' collations are used.

The module asked is the one the live table is in, with that table's arguments.

# Decisions to check

- A key an earlier version already switched to `BINARY` is left alone, as the ticket asked. This is an accepted-tradeoff `NOTE:` on `resolveDeclaredCollations`, with its revisit condition.
- The applied-state fast path does not record the module's answer. It relies on the hook being a pure function of the schema it is given, which the hook's contract already requires. The docs and the comment at the fast path say so.
- The differ hands the hook a reduced column: name, type, nullability, collation and whether that was declared. It has no default, generated body or tags, and nullability reads as NOT NULL when undeclared, whatever `default_column_nullability` says. The store reads none of these. `docs/module-authoring.md` lists what a probe column carries, but does not mention the nullability detail.
- A column that leaves the key goes from `NOCASE` to `BINARY`, as a fresh create would give. This follows from the "holds neither" rule and is also what happened before. It has no test.

# Tests

`packages/quereus-store/test/apply-schema-key-collation.spec.ts` runs on the bare and on the isolated store:

| Test | Verifies |
|---|---|
| a second apply … plans nothing and keeps the key | the reported bug: empty plan, lookup in another letter case, duplicate refused |
| composite key and all-columns key | every text member, and that a non-key text column stays `BINARY` |
| an index that names no collation | the index comparison uses the same answer |
| a table's own collation argument | `using store (collation = 'BINARY')` under a `NOCASE` session default |
| an index on a materialized view | live columns are used; it was rebuilt at every apply |
| a column added later | keeps the session default inside an all-columns key |
| a renamed key column | the plan is the rename alone |
| a collation neither default would give | removing `collate rtrim` moves the key to `NOCASE` |
| a key already switched (three tests) | left alone; switched back by `collate nocase`; refused on a collision with the rows kept |

One more test, on the bare store only: the apply after a reopen.

Not tested: the reopen on the isolated store, and removing `collate rtrim` when two keys then collide. The second takes the same refusal path as the `collate nocase` collision, which is tested.

# Validation

All passing: the `quereus` suite in memory mode, `logic.spec.ts` and `numeric-canonical.spec.ts` in store mode (the only specs that read that flag), and the tests of every other package. Also `lint` for `quereus`, `typecheck` for `quereus` and `quereus-store`, and `docs:check`. The suites were run in parallel shards; `performance-sentinels.spec.ts` was run by itself. Not run: the full `yarn build`, `bench:gate`, and the `*-strict` test variants.

`docs/module-authoring.md` is 232 words from the docs check's 12,000-word cap.

# Noticed beside it

An index that the declaration moves to another table is not moved. It is already filed, as the fourth row of `bug-a-changed-declared-schema-is-applied-only-in-part`.
