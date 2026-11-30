----
description: Under the isolation layer, every insert, and the first update of each row in a transaction, on a table whose uniqueness rule was written in the table definition reads the entire stored table to look for a duplicate, so each write costs time proportional to the table's size. The same rule created as a unique index does not have this cost.
architecture: docs/design-isolation-layer.md#non-pk-unique-conflict-checkmergeduniqueconstraints
files:
  - packages/quereus-isolation/src/isolated-table.ts (`canSeekForConstraint`: allows a seek only for a rule that came from `create unique index`; `findUnderlyingUniqueConflict`: the scan, and its overlay lookup per committed row)
  - packages/quereus-isolation/src/filter-info.ts (`makeSecondaryIndexEqSeekFilter`: builds the seek request)
  - packages/quereus/src/schema/catalog.ts (`implicitIndexName`: the one rule naming a declared rule's hidden structure, `uc.name ?? _uc_<columns>`)
  - packages/quereus/src/vtab/memory/layer/manager.ts (`ensureUniqueConstraintIndexes`: memory builds the hidden structure)
  - packages/quereus-store/src/common/implicit-unique-index.ts (`withImplicitUniqueIndexes`: the store builds it too, privately)
  - packages/quereus-store/src/common/store-table-scan.ts (`resolveIndexFromIdxStr`: resolves a seek's index name against the engine-facing index list only, so the hidden structure's name is not found and the read becomes a full scan)
  - docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict; § Trade-offs, which records this scan as accepted)
----

# Isolation: a uniqueness rule written in the table definition scans the committed table on every write

Found while measuring the SiteCAD report behind the siblings `fk-cascade-actions-batch-per-statement` and `isolation-non-primary-merge-reads-use-an-overlay-index`; not part of that report. Measured at 5.7.1.

## What happens

When a row is written through the isolation layer, the layer checks each uniqueness rule against the committed table itself (`findUnderlyingUniqueConflict`), because the transaction's own staged rows and the committed rows live in different places. For a rule created with `create unique index`, it asks the committed table for the matching rows through that index. For a rule written in the table definition — `u integer unique`, or a table-level `unique (a, b)` — it reads every committed row, and for each one also looks up that row's primary key among the transaction's staged rows.

The reason is in `canSeekForConstraint` and docs/design-isolation-layer.md § Non-PK UNIQUE Conflict: such a rule "has no index in the engine-facing schema at all", so "there is nothing to name in a seek". Both built-in backends do keep a hidden index for it (memory in `ensureUniqueConstraintIndexes`, the store in `withImplicitUniqueIndexes`), under one shared naming rule (`implicitIndexName`); the isolation layer just has no way to ask for it. § Trade-offs records the scan as a known cost. This ticket is the measurement that says the cost is too high to leave.

The check runs on every insert and on the first update of each row in a transaction, including an update that changes no constrained column: only an update of a row already staged is skipped when no constrained column changed (the `uniqueColumnsChanged` gate).

## Measurements

Table `T (id integer primary key, g integer, u integer unique, v text)`, C committed rows, then single-row inserts in one transaction. ms per insert, single runs, wall-clock:

| | C = 500 | 2,000 | 8,000 | no uniqueness rule |
|---|---|---|---|---|
| isolation over memory | 1.5 | 5.3–10 | 21–26 | 0.03 |
| isolation over LevelDB | 2.8 | 10–14 | 39–51 | 0.11 |
| memory, no isolation | | | 0.02 | |

Ranges are the spread across repeated runs. The first update of an untouched row by primary key, changing only `v`, cost the same as an insert at each size measured.

**Prototype**, as a runtime patch: have `canSeekForConstraint` return a seek on the hidden structure's shared name for a rule that did not come from an index.

- Isolation over memory: 0.12 ms per insert at C = 2,000 and at 8,000 (flat). The memory table served the seek.
- Isolation over LevelDB: 4.6 ms at C = 2,000 and 18.3 ms at 8,000 — halved, still growing with C. The store did not serve the seek: it resolves the name against the index list the engine sees, which does not include the hidden structure, and falls back to a full scan. The halving is probably the store filtering the scanned rows by the requested values, which removes the per-row lookup among staged rows; not confirmed.
- With the patch on, on both backends: a duplicate of a committed value was rejected, a duplicate of a value staged earlier in the transaction was rejected, an update onto a committed value was rejected, and a value freed by a delete or by an update earlier in the transaction was accepted for reuse.

## What is wanted

A write under isolation to a table with a declared uniqueness rule should find a committed duplicate through the backend's own structure for that rule, in time that does not grow with the table, on both built-in backends. A backend that has no such structure, or cannot serve the request, must still get a correct answer (today's scan).

To settle in the plan:

- **How the isolation layer asks.** Options: request a seek by the shared hidden name and have each built-in backend resolve it (the prototype; the store needs to resolve names against its own structures, not only the engine-facing list); put the structure in the engine-facing schema so the existing index path applies (it is deliberately hidden today — see the `quereus.expose_implicit_index` tag and `exposedImplicitIndexes`); or give modules an optional "find a row with these values in these columns" call. A third-party backend given a name it does not know must not raise; the current rule is that a seek request may be answered with any superset of the rows, and the per-row match in `findUnderlyingUniqueConflict` stays in place for that reason.
- **Collation.** The seek replaces the scan, so a structure keyed under a different collation than the rule is enforced under would miss a real duplicate. `canSeekForConstraint` already answers this per column for index-derived rules; the same test must apply here.
- **A rule that reuses a user index.** Both backends skip building the hidden structure when a matching user index exists (`debt-memory-unique-index-reuse-after-create-index` in backlog covers a gap in memory's version of that decision). The request has to reach whichever structure actually enforces the rule.
- **A rule limited by a `where` condition**, NULL in a constrained column, and multi-column rules.
- **The lookup per committed row among staged rows.** It stays for rows the seek returns; it should no longer run once per row of the table.
- **An update of a not-yet-staged row that changes no constrained column.** It runs the full check today. Decide whether it can be skipped as the already-staged case is, which would remove the cost from bulk updates of other columns regardless of how the seek question is settled.

## Until this lands

Declaring the rule with `create unique index` instead of in the table definition avoids the scan of the committed table. Each write then still reads the transaction's own staged rows, which is the sibling ticket `isolation-non-primary-merge-reads-use-an-overlay-index`.

## Related

`debt-iso-store-unique-seek-rowcount` (backlog) asks for a test proving the existing index-derived seek really happens on the store. The path added here needs the same proof, and the prototype above shows why: the store answered a seek it could not serve with a correct full scan, and nothing but timing revealed it.

## TODO

- Reproduce the table above and record the baseline.
- Settle how the layer asks and what each built-in backend must do to answer; write the implement ticket(s) with an `## Edge cases & interactions` section.
- Target: per-write time under isolation flat in the committed table's size for a declared uniqueness rule, on memory and on the store, with a row-count test on each proving the committed side is not scanned.
- Update docs/design-isolation-layer.md (§ Non-PK UNIQUE Conflict, "When Phase 2 may seek", and § Trade-offs).
