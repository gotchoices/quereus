---
description: A commit no longer puts back old values of columns its transaction did not change. When another connection or a sync process changed a different column of the same row in the meantime, that change now survives.
architecture: docs/design-isolation-layer.md
files:
  - packages/quereus/src/vtab/table.ts   # `UpdateArgs.changedColumns`
  - packages/quereus/src/runtime/emit/dml-executor.ts   # `changedColumnNames`
  - packages/quereus-isolation/src/changed-columns.ts   # what a staged row stores, and the merge
  - packages/quereus-isolation/src/flush.ts   # `planLiveWrites`, the write order, `assertMergedWriteOk`
  - packages/quereus-isolation/src/isolated-table.ts, packages/quereus-isolation/src/isolation-module.ts, packages/quereus-isolation/src/alter-migration.ts
  - packages/quereus-isolation/test/commit-changed-columns.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts
  - docs/design-isolation-layer.md, docs/module-authoring-mutations.md, docs/mv-ingestion.md
---

# What was built

- **Engine.** Every `update` call to a module carries `changedColumns`, the names of the columns whose value the statement changed. Absent means "take every column as changed".
- **Isolation layer, while the transaction is open.** Each staged row keeps that list in a second private column after the deletion marker, as column ids. Later updates of the row add to it. NULL means "every column".
- **Isolation layer, at commit.** A row with a list is written as the committed row found at that moment, with only the listed columns replaced. If another connection deleted the row, nothing is written. Rows without a list are written whole.
- **Unique keys.** If the merge altered a column that a unique constraint reads, the row is written last with the module's own check on, and a conflict fails the commit with an error that names the other connection.

The design and its limits are in `docs/design-isolation-layer.md` § Changed columns. What a storage module should do with the list is in `docs/module-authoring-mutations.md` § Changed columns.

# Review findings

**Checked:** the whole implement diff; every branch of `IsolatedTable.update` that stores a list or NULL; `planLiveWrites`, `mergeOntoCommitted` and the write order; the lifetime of the column ids across commit, savepoint rollback, table rename, early commit and each kind of `alter table`; the unique-check gates of the memory and store modules; the tests; and the documents the change touches.

**Found, already an accepted tradeoff, documented more exactly.** The second unique check has a gap. The module skips it when the merged row's unique columns equal the committed row's. If this transaction stages `email = 'c'` on row 2 and only a note on row 1, while another connection commits `email = 'c'` on row 1, the commit succeeds and both rows hold `'c'`. I reproduced this over the store with a temporary test, since removed. Before this change that sequence left no duplicate, because the commit put row 1's old email back.

- Not fixed here: the same duplicate arises when the transaction never touched row 1, which the `NOTE:` at `IsolatedTable.committedRowOwesUniqueCheck` already accepts ("two connections can each commit one side of a duplicate"). A check for the merged row alone would make the outcome depend on whether an unrelated column was edited.
- The documentation promised more than that. The limit is now stated in `docs/design-isolation-layer.md` § Changed columns and in a `NOTE:` at `LiveWrite.owesUniqueCheck` in `flush.ts`, which also names what would close all such cases: checking every staged row against the newest committed rows at commit.

**Minor, fixed:**

- `docs/mv-ingestion.md` described a view that lacks the other writer's column, but not the case where the other writer deleted the row and the transaction's own maintenance wrote the view's row again. Added. This follows from reading the code; I did not run it.
- Three over-long comment or document lines rewrapped.

**Tripwires:** none new. The two the implementer left are sound and stay where they are: two merged rows that collide in passing (`flush.ts`), and a mid-transaction column with a value computed per row (`changed-columns.ts`).

**Tests:** none added or cut. The sixteen table-driven cases each hold a different rule of the list, and the others cover the cascade, the unique failures and the module contract.

**No new tickets.** The one follow-up defect, exchanging unique values over an isolated memory table, was filed by the implement stage and its cause matches the code.

# Validation

- Passing: `yarn build` including the three bundled apps, lint, `docs:check`, and the isolation and store typechecks.
- Passing: the tests of every workspace package (`shared-ui` has no test files).
- Passing for the engine: `test:store` (run in two complementary parts), `test:fork-strict`, `test:context-strict` and `test:repr-strict`. The last three had not been run before.
- Not run again: `test:columns-strict` and `bench:gate`. The implement stage ran both after its last code change, and this review changed only comments and documents.
