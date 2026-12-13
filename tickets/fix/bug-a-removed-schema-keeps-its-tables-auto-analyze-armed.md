---
description: When a schema is removed (DETACH, or a host's `removeSchema`), the background statistics refresh already scheduled for its tables stays scheduled. If a schema of the same name is attached again before the timer fires, the refresh scans the new schema's table — a table that never had the drift that armed it — while the table that did never gets its refresh.
architecture: docs/sql-txn.md#95-analyze
files:
  - packages/quereus/src/core/database-auto-analyze.ts   # AutoAnalyzeManager: `entries` keyed by lower-cased `schema.table`; subscribeToSchemaChanges drops an entry only on `table_removed` (~l.241-275, and its own NOTE that DETACH fires no per-table event); dropEntry; the duty-cycle cooldown
  - packages/quereus/src/schema/manager.ts   # removeSchema (~l.780-818): its NOTE "other schema-event listeners (watcher, auto-analyze, cardinality feedback, assertion evaluator) keep per-table state that DETACH also skips; none shown to misbehave. If one does, add a `schema_removed` change event every listener handles"
repro: measured in SiteCAD on 6.1.0 (stack-attributed page reads and a dump of the manager's entries, below); the Quereus-only reproduction below is written but not yet run. Read unchanged at 6.2.0 (`abe766586`).
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-a-statistics-refresh-armed-in-one-scenario-scans-the-next-one-opened`, found 2026-12-12). This is the case the NOTE in `removeSchema` asks for: a listener shown to misbehave.

# What happens

`AutoAnalyzeManager` counts the distinct rows each committed transaction changes per table, keyed by `schema.table` (lower-cased). Past `max(auto_analyze_min_mutations, auto_analyze_ratio × known rows)` it arms a timer that runs `analyze "schema"."table"`; after each refresh the next one for that table is held back by ten times the refresh's own duration. Entries are dropped only on `table_removed`, and `SchemaManager.removeSchema` fires no event, so an entry — and its armed timer — outlives the schema it was counted in.

A host that reuses one schema name for successive stores therefore gets the refresh run against the wrong store. SiteCAD does exactly this: every scenario opens under the schema name `scenario` on one `Database`, and each open removes that schema and re-adds it over the newly opened store's tables. A refresh armed by bulk writes to one scenario fires seconds later against whichever scenario holds the name by then, and under load (longer refresh → longer cooldown) it lands inside the next scenario's open.

# Measured in SiteCAD (Quereus 6.1.0)

- About 1 run in 40 of SiteCAD's open-cost guard read extra pages under load; in the worst, 618 of a 951-read span came from one stack: `AutoAnalyzeManager.refresh` → `Database.exec` → `collectTableStatistics` → `collectStatisticsFromScan`.
- A dump of the manager at each step: after the first store's inserts, `scenario.entityprop` held `changedSinceAnalyze 3500`, `analyzedRowCount 750`, an armed timer and a 2.4 s cooldown. It was still armed after the schema was removed and re-added over the next store, and its refresh then scanned that store's table (about 620 page reads at 4,000 rows).
- The bookkeeping is also wrong in the other direction: the store that took the writes never gets its refresh, and the counter is reset against a table with no such drift.

# Reproduction (Quereus only, not yet run)

Attach schema `s` with table `t`; insert more than `auto_analyze_min_mutations` rows and commit; remove `s` before the debounce fires; re-create `s.t` (empty, or with different rows). Expected: no entry for `s.t` survives the removal. Observed (by reading the code): `db._autoAnalyze.getEntry('s.t')` is still armed and its refresh analyzes the new table.

# Asked

What the NOTE in `removeSchema` proposes: a `schema_removed` schema-change event that `removeSchema` fires, handled by each listener that keeps per-table state. For auto-analyze, drop every entry whose key starts with `<schema>.` and clear its timer. The same NOTE lists the watcher, cardinality feedback and the assertion evaluator as keeping per-table state that DETACH skips; SiteCAD has not measured whether any of them misbehaves the same way, so the fix stage should decide whether they handle the event in the same change.

Not a fix: having the host reach into `db._autoAnalyze` after a removal (an `@internal` surface, and one listener patched from outside), or turning `auto_analyze` off (the planner prices access plans from these statistics).

Nothing persisted is involved: auto-analyze's bookkeeping is in memory only.
