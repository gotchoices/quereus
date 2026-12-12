description: Metadata labels a user attached to an in-memory table after it was created used to vanish the moment anyone added, dropped or renamed a column, and the same defect broke foreign keys after a rename so that every insert into the referring table failed. The in-memory backend now refreshes its own copy of a table whenever the catalog announces a change, so those changes survive.
architecture: docs/module-authoring-schema-changes.md
files:
  - packages/quereus/src/vtab/memory/layer/schema-congruence.ts    # new — `firstLayerVisibleDifference`, the admission test for adoption
  - packages/quereus/src/vtab/memory/layer/manager.ts              # new `adoptRegisteredSchema` + its two private helpers (l.1620-1699); reworded sibling-commit NOTE (l.666-671)
  - packages/quereus/src/vtab/memory/layer/transaction.ts          # new `adoptCatalogState` (l.299-319)
  - packages/quereus/src/vtab/memory/layer/connection.ts           # new `savepointLayers()`
  - packages/quereus/src/vtab/memory/module.ts                     # new `ensureCatalogSubscription` / `onCatalogChange`, called from `create` and `connect`; statistics NOTE replaced
  - packages/quereus/src/vtab/module.ts                            # `alterTable` doc comment
  - packages/quereus/src/schema/constraint-verification.ts         # declined-alternative NOTE reworded
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts # NOTE at the constraint-stripping temporary swap; no behaviour change
  - packages/quereus/test/logic/41.21-alter-keeps-catalog-only-state.sqllogic  # new, 8 cases
  - packages/quereus/test/optimizer/statistics.spec.ts             # new test: statistics survive ADD COLUMN, re-key on RENAME COLUMN
  - packages/quereus/test/optimizer/cardinality-feedback.spec.ts   # comment only
  - packages/quereus-isolation/test/alter-table-conformance.spec.ts # new test: FK target survives through the wrapper
  - docs/module-authoring-schema-changes.md                        # new § The registered record is the authority
  - docs/memory-table.md                                           # new § Catalog-only writes are adopted, not rebuilt
  - docs/sql-alter.md                                              # l.210 parenthetical
  - docs/optimizer-costing.md                                      # RENAME COLUMN statistics sentence
----

# Review: the memory module now refreshes its own copy of a table from the catalog

## What was wrong, in one paragraph

Between structural changes the engine writes some things straight into its catalog without calling the table's module: tags on a table, column, named constraint or index; a foreign key's target rewritten when the table or column it references is renamed; `ANALYZE` statistics; a derivation attached or detached. `MemoryTableModule.alterTable` answered every arm with `manager.tableSchema` — its own copy, which none of those writes ever touched — and the engine registers an `alterTable` answer verbatim. So the first `add column` / `drop column` / `rename` / `alter constraint` / `alter column` after any catalog-only write put the pre-write state back. Tags set after `create table` went to null, tags *removed* after `create table` came back, a renamed foreign-key target reverted to a table or column that no longer exists (so every insert into the referring table failed, valid or not), and `analyze` was silently undone.

## The fix

`MemoryTableModule` subscribes once per `Database` (`ensureCatalogSubscription`, from `create` and `connect` — the instance the `Database` constructor registers never gets `onRegister`). On `table_modified` and the three `materialized_view_*` events it looks the manager up in its own `tables` map, checks `manager.db === db`, reads the record **by name** from `db.schemaManager.getTable`, and calls `MemoryTableManager.adoptRegisteredSchema(record)`.

Adoption is a pure pointer swap — `baseLayer.tableSchema`, `manager.tableSchema`, and `TransactionLayer.adoptCatalogState` on each reachable layer that still holds the previous object. It builds no index and moves no row, and it accepts only a record whose layer-visible shape matches the manager's own (`firstLayerVisibleDifference`); an incongruent record is declined with a `logger.warn` and the table keeps its old behaviour.

## How to exercise it

Memory backend, any of these before a structural ALTER:

```sql
create table t (id integer primary key, d text null) with tags (gone = 'x');
create index ix on t(d);
alter table t set tags (tt = 'T');
alter index ix set tags (k = 'IX');
alter table t add column z integer null;
-- tt = 'T' and k = 'IX' are still there; `gone` is still gone.
```

```sql
pragma foreign_keys = true;
create table p (pid integer primary key);
create table a (id integer primary key, c integer null, constraint fka foreign key (c) references p(pid));
insert into p values (1);
alter table p rename to p2;              -- the engine rewrites fka's target
alter table a add column z integer null;
insert into a (id, c) values (10, 1);    -- used to fail: "referenced table 'main.p' does not exist"
```

## Where to look hardest

**1. The congruence list is a behaviour contract, not a sanity check.** `firstLayerVisibleDifference` compares exactly what `BaseLayer`, `TransactionLayer`, `MemoryIndex`, `utils/primary-key.ts` and the UNIQUE-enforcement paths read: table and schema name, each column's name / `logicalType` / collation, the primary-key definition, each declared index's key shape / uniqueness / partial predicate, and the UNIQUE constraints' names / columns / `derivedFromIndex` / predicate. Adding a field the layers do *not* read is not a tightening — it makes adoption decline records it should accept and reinstates this bug for that table. If you think a field is missing, the test is "does some layer read it", and the answer should come with the reading site. In the whole observed matrix the check never rejected a record, so a warning from it is a defect signal and not a normal path.

**2. Adoption must stay a pointer swap.** `TransactionLayer.adoptSchema` treats any `IndexSchema` object it does not already hold as re-keyed and rebuilds the layer's `MemoryIndex` over its parent's tree; a catalog-only write arrives carrying fresh `IndexSchema` objects with identical content. Case 5 of the new sqllogic file pins this — see the honesty note below for what it actually caught and what it did not.

**3. The identity guard cuts both ways.** `adoptCatalogStateOnLayers` re-points a layer only when `layer.getSchema() === previous`. `commitTransaction` compares schema objects by identity in two places (the snapshot-wrap check at `manager.ts` l.596, the sibling-rebase check at l.668) and uses "carries an out-of-date schema" to *refuse* a stale snapshot into the committed chain. Re-pointing such a layer would launder it into acceptance. The walk itself is wider than `openTransactionLayersOldestFirst` (the DDL connection's chain) on purpose: a catalog-only write is not a DDL statement and can land while any connection holds open work.

**4. Read-by-name, not the event payload.** `materialized_view_removed` carries the *departing* object, which still holds the derivation `drop maintained` has just removed. Case 4 of the new file is the guard and it does discriminate (verified below).

## Tests added

| Test | What it verifies |
| --- | --- |
| `test/logic/41.21-…sqllogic` case 1 | Tags set on table, two columns, three named constraints, an auto-named CHECK, a plain index and an exposed implicit index, plus one tag *dropped*, all survive `add column`; the dropped key stays dropped and the reserved key beside it stays. |
| case 2 | The same, through an arm that rebuilds index structures (`alter column … set collate` on the indexed column), and the rebuilt index still answers a `NOCASE` lookup. |
| case 3 | A foreign-key target rewritten by `rename to`, by `rename column`, and for a self-referential key: `foreign_key_info` reports the new target, a satisfied reference is accepted, an orphan still rejects. |
| case 4 | `drop maintained` then `add column` then an insert: the row lands. Pins read-by-name — fails with payload-only adoption. |
| case 5 | A catalog-only write with a committed layer still ahead of the base, in-transaction and after two successive commits: ordering and per-value index lookups stay complete while `count(*)` would not notice. Pins the pointer swap — fails if adoption calls `adoptSchema`. |
| case 6 | Tag writes inside a transaction, after a `rollback` (DDL is non-transactional here, so they persist — commented as `feat-transactional-ddl-native-backends`'s to change), and around `rollback to savepoint`, with the row ledger asserted. |
| case 7 | A failed `add column` reverts the catalog to the pre-statement record; the tags are still there and survive the next `add column`. |
| case 8 | `add column` with two inline constraints (each installed by its own module call): every tag kept, and both new constraints enforce. |
| `test/optimizer/statistics.spec.ts` — `keeps ANALYZE statistics across ADD COLUMN on the memory backend` | `statistics` survives `add column` with `rowCount` and all four column entries, and `rename column` re-keys the entry. No SQL surface, hence a spec. |
| `quereus-isolation/test/alter-table-conformance.spec.ts` — `a child ALTER after a parent column rename keeps the foreign key target` | The same repair through the isolation wrapper over memory, where the wrapper forwards nothing for this. |

No test was added for: the MV-reshape interaction, two `Database`s sharing one module instance, the `alterTags` hook, or listener ordering. Each is argued by inspection in the implement ticket and none has a cheap SQL surface; if the reviewer disagrees about any of them, that is a real finding.

## Honesty notes

- **Case 5 did not catch what the implement ticket said it would, in the shape the ticket described.** The ticket's scenario (a catalog-only write *inside* the second transaction, with a published committed head below the pending layer) passes under *both* naive variants I could construct — `adoptSchema` in place of `adoptCatalogState`, and the prototype's own `adoptSchemaOnOpenLayers` — because at that moment the head's parent base still holds every row the head inherited. I found the shape that does discriminate and used it: **two successive commits, then the catalog-only write in autocommit.** The second commit publishes a head whose inherited rows were copied from the *first* head, which the publish cut out of the chain, so rebuilding its index over the base loses the first transaction's row — `count(*)` reports 4 while `where d = 'h'` returns nothing, exactly the symptom the ticket describes. Verified both ways: the case fails with `adoptSchema` and passes with `adoptCatalogState`. The in-transaction form is kept in the file too, as a cheap assertion, but it is not the discriminating one.
- **Case 4 confirmed as predicted.** With payload-only adoption the file fails at case 4 (`Row count mismatch. Expected 3, got 2`).
- **The import gap reproduced.** `importCatalog(['create index ix_email on t(email)'])` onto an already-created memory table, then `alter table t add column z` → `index_info('t')` goes from one row to none, silently. Filed as `tickets/backlog/bug-imported-index-vanishes-on-the-next-alter.md` (`repro: verified`). One correction to the implement ticket's prediction: the import announces *nothing*, so adoption never runs at import time and the decline is not reached there. The decline is reachable — a tag edit after such an import logs `Declining the catalog's record … (index ix_email added)` — but the index loss itself is untouched by this ticket either way.
- **The invariant entry was held back for room, as instructed.** `docs/invariants.md` measured 11,986 words (`wc -w`) and is unchanged; the drafted entry is appended to `tickets/blocked/invariant-register-outgrows-word-cap.md` under `## Module-copy invariant drafted but held back for room`.
- **One pre-existing test failure was observed and not re-reported.** `test/fuzz.spec.ts` → `Grammar-Based SQL Fuzzing > SELECT results are deterministic` failed on one run with `Determinism violation at row 0  SQL: select * from t2 cross join t3 …`. That matches the `in-flight` entry in `tickets/.pre-existing-known.md` (a `select *` over a join; root cause `bug-join-reordering-permutes-select-star-columns`) and its confirm protocol, so nothing was written to `.pre-existing-error.md`. It did not recur on later runs — the seed is random per run.

## Validation run

All from `C:\Projects\quereus`.

```
yarn workspace @quereus/quereus test --grep "41.21-alter-keeps-catalog-only-state"   # 1 passing
yarn workspace @quereus/quereus test:store --grep "41.21-alter-keeps-catalog-only-state"  # 1 passing
yarn workspace @quereus/quereus test --grep "keeps ANALYZE statistics across ADD COLUMN"  # 1 passing
yarn workspace @quereus/quereus build
node --import ./packages/quereus-isolation/register.mjs node_modules/mocha/bin/mocha.js packages/quereus-isolation/test/alter-table-conformance.spec.ts --grep "keeps the foreign key target"  # 1 passing
yarn workspace @quereus/quereus test            # 11348 passing, 23 pending, 0 failing
yarn workspace @quereus/quereus test:store      # 11341 passing, 30 pending, 0 failing
yarn workspace @quereus/isolation run test      # 484 passing
yarn workspace @quereus/quereus run typecheck   # clean
yarn lint                                       # clean (repo-wide fan-out)
```

The new sqllogic file declares `-- requires-capability: standalone-index-ddl`; without it `logic-capabilities.spec.ts` fails the corpus check.

## Docs changed

- `docs/module-authoring-schema-changes.md` — new `## The registered record is the authority` stating the rule, naming the catalog-only writes, naming both bundled modules as subscribers, and saying to read the record by name. Pointers added at the verification-state paragraph and at the `alterTags` hook's "Change only tags." bullet. 4,505 words (cap 12,000).
- `docs/memory-table.md` — new `**Catalog-only writes are adopted, not rebuilt.**` after the `RENAME TO` adopt paragraphs: the subscription, the congruence list, why adoption re-points instead of calling `adoptSchema` (with the published-committed-head reason), and the identity-guarded walk. 10,464 words.
- `docs/sql-alter.md` l.210 — the parenthetical now says both bundled modules refresh their copy from `table_modified`, and that the store additionally persists it.
- `docs/optimizer-costing.md` — the `RENAME COLUMN` statistics sentence now says both backends return the measurements stranded under the old name, so the re-key repairs both the same way.
- `tickets/backlog/debt-catalog-aliases-caller-ast.md` — one sentence recording that the memory module no longer blocks making rename propagation non-mutating.
