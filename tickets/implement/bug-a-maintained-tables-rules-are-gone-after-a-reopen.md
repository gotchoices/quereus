---
description: `create table … maintained as` can declare checks, unique rules and foreign keys. After the database is closed and opened again, the table has none of them, and rows that break them are stored without an error.
architecture: docs/view-persistence.md
files:
  - packages/quereus/src/schema/manager.ts   # `maintainedImportFromTableStmt` (~196), `importMaterializedView` (3656), `tryAdoptPreExistingBacking` (3797)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts   # `buildBackingTableSchema` (333; empty constraints at 374), `materializeView` (686), `adoptMaterializedView` (785), `assertDerivedRowsAreSet` (1074)
  - packages/quereus-store/src/common/store-module-schema-sync.ts   # `table_modified` (473)
  - packages/quereus-store/src/common/store-module-catalog.ts
  - docs/view-persistence.md, docs/mv-constraints.md, docs/schema.md
repro: read in the source at v6.4.0. Nothing was run.
severity: corruption
likelihood: unusual
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

> **Check first what is left (added 2026-12-29).** `bug-reopen-drops-declared-rules-of-maintained-tables` has since fixed the example below for tables hosted in the store: they keep their rules, indexes, column defaults and column tags at a reopen, and a table with rules is refilled in place, never dropped. `bug-reopen-drops-rules-of-maintained-tables-kept-in-memory` covers tables hosted in memory, and the rewrite of the maintained entry on `table_modified`. The direction below was written before both and differs from what was built: an adopted table's rules are trusted, a UNIQUE rule does not force a refill, and a table whose rows break a rule is kept as a plain table with an error and its CHECKs and foreign keys unverified. If nothing remains once the memory ticket lands, close this one as a duplicate.

# What happens

```sql
create table src (id integer primary key, qty integer) using store;
create table t (id integer primary key, qty integer, check (qty > 0))
	using store maintained as select id, qty from src;
insert into src values (1, -5);   -- refused, as it should be
```

Close, open, `rehydrateCatalog`. The same insert is accepted, and `t` holds a row that breaks its rule. There is no warning. It happens after a clean close and after a crash. Unique rules and foreign keys are lost in the same way. After `refresh materialized view t` they are gone from the saved definition too.

# Why

`importDDL` reduces a `create table … maintained as` to the fields of a `create materialized view`, which has no place for a rule. `buildBackingTableSchema` then builds the table without any. Both ways of importing use it: keeping the stored rows, and filling them again.

# Expected

A maintained table has the same rules after a reopen as before it.

# Direction

**Engine**

- The import keeps the declared columns and constraints of the statement. One function, `resolveImportedConstraints`, returns the constraints to register. They come from the table's own catalog entry when it has any, otherwise from the maintained statement. Columns are matched by name with the shape the body gives now.
- **Checks and foreign keys come back as `unverified`.** They are enforced on new writes, and the planner draws nothing from them. Rows that break them can be stored already. Refusing to load would lose the table; trusting the rule would make queries skip those rows.
- **A table with a unique rule is always filled again.** The planner takes a unique rule for a key, and it has no unverified state. An earlier session can have stored duplicates and left the index behind. The filled rows are checked for duplicates first (`assertDerivedRowsAreSet`, once for each rule, rows with NULL left out). A duplicate fails that table with an error that names it.
- When such a table is filled again and another table's foreign key points to it, the drop does not refuse. The key is marked unverified afterwards, also when the fill fails.
- Keeping the rows registers a new record without an event, so the two caches of foreign keys are invalidated there.

**Store**

- `table_modified` on a maintained table also rewrites its maintained entry, if there is one. Today a renamed parent table of a foreign key is changed only in the table entry. If there is none, none is written: the event also fires while a create is still running.

A maintained table refuses `alter table … add constraint` and `drop constraint`, so a rule that is in one entry and missing in the other was lost and not dropped.

# Edge cases

- **A stored row breaks a check or a foreign key:** the table loads, and queries still see the row.
- **The body no longer gives a column that a rule uses:** the unique rule or foreign key is left out with a warning in the log. A check that names the column fails that table's import.
- **A check reads a table that is not there after the reopen,** or calls a non-deterministic function while `nondeterministic_schema` is off: that table's import fails with a message. Before, it loaded without the check. Say so in the release notes.
- **Cost.** A table with a unique rule is filled at every reopen, and so are tables maintained from it. If it is tagged to replicate, it publishes its rows each time.
- **Sync.** Filling again drops and creates the table, and the store announces both. For a table with a unique rule this now happens after a clean close too. A host that connects sync before `rehydrateCatalog` could send the drop to its peers. Document the order: rehydrate first.

# Formats

No stored format changes. Old and new versions read each other's files. If both entries of a table were already written without its rules, they are gone from the disk, and the table must be declared again. No query gives another result over the same rows, so `BUILTIN_SEMANTICS_EDITION` does not rise.

# Not part of this ticket

- The import also drops the table's indexes (`create unique index` included, which is a rule), the defaults and tags of its columns, and the conflict action of its primary key. File a ticket for these when this one lands. When indexes come back they must be built again, because an older version can have left them behind.
- After `drop maintained` and another reopen, the table is an ordinary one and its rules count as verified, even if an old row breaks them. The decision about databases without trust state (`constraint-trust-foreign-keys-of-databases-written-before-trust-state`, blocked) covers it.

# Tests

- `packages/quereus-store/test/mv-rehydrate-adopt.spec.ts`: clean close (the example; fails today), crash, refresh and then reopen, rules missing from the table entry, a stored row that breaks the check, a renamed parent, a unique rule kept, a unique rule broken by the source, a filled table that another table points to.
- `packages/quereus/test/maintained-table-attach-detach.spec.ts`: a table with all three kinds gives the same DDL after `importCatalog` and still refuses bad rows.

# Related

`bug-materialized-view-reload-runs-nested-write` (backlog) and `bug-the-key-value-store-keeps-view-rows-an-older-engine-computed` change `importMaterializedView` and the reopen as well. No order is needed, but not two at the same time.

# Not verified

- That a fill at every reopen is bearable for a large table with a unique rule. If not, keep its rows after a check for duplicates and build the index again.
- `docs/invariants.md` is two words below its limit.
