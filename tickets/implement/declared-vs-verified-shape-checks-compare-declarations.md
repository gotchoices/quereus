description: A table that is kept up to date from a query must today declare a copied column as optional whenever the storage module underneath might hold an old row that breaks the column's NOT NULL, so the declaration stops saying what should hold. Compare the table's declaration against what the source declares instead, accept `not null`, and have the derived table inherit the doubt so no query answer changes.
prereq: declared-vs-verified-third-nullability-state
architecture: docs/materialized-views.md
difficulty: hard
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`BackingShape` :67; `deriveBackingShapeUnguarded` :128, column build :148-171; `buildTableDerivation` :586; `describeAttachShapeMismatch` :821; `backingNotNullMatches` :1847; `tryRecompileMaterializedViewLive` :2207; reshape site :2745-2749; `classifyBackingReshape` :2372, tighten at :2404; `adoptShapeSources` :3279; `detachMaintainedDerivation` :1552)
  - packages/quereus/src/schema/derivation.ts (`TableDerivation` — runtime fields `stale`, `sourceScope`, `bodyFunctions` are the precedent)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` :228)
  - packages/quereus/src/vtab/memory/module.ts (`findBestAccessPlan` — `col?.notNull` proofs at :672 and :754)
  - packages/quereus/src/core/derived-row-validator.ts (`NEW` image typed from the declaration at :246)
  - packages/quereus/src/core/database-materialized-views.ts (`postApplyBackingChanges` ~:807), core/database-materialized-views-apply.ts (`validateDerivedChanges` :157)
  - packages/quereus/src/runtime/emit/alter-table.ts (`runDropMaintained` :2289)
  - packages/quereus/src/runtime/strict-flags.ts (`REPR_STRICT`)
  - packages/quereus/src/vtab/backing-host.ts (contract § Constraint validation :62-94)
  - packages/quereus/test/logic/51.7-maintained-table-attach-detach.sqllogic (:72-75 — the one existing pin on the nullability arm of the shape check)
  - docs/materialized-views.md, docs/mv-backing-host.md, docs/sql-alter.md, docs/module-capabilities.md
----
Second step of "keep declared apart from verified" (request from Lamina's board; direction decided by Nathan Allan, 2026-12-01). The model and helper names (`declaresNotNull`, `isUnverifiedNotNull`) are in `declared-vs-verified-third-nullability-state`. Line numbers are at v5.8.0. This is the change Lamina needs first: with it a host declares `not null` on a maintained table over a module whose every NOT NULL is unverified.

## What is wrong today (measured 2026-12-01 on the built v5.8.0 package)

With `fmem` = the memory module plus `permitsGrandfatheredNotNullViolators: true`:

```sql
create table src (id integer primary key, v text) using fmem;
create table mt (id integer primary key, v text) maintained as select id, v from src;
-- error: cannot create maintained table 'main.mt': column 'id': body derives nullable but the table declares not null
create table mt2 (id integer null primary key, v text null) maintained as select id, v from src;   -- accepted
create materialized view mv as select id, v from src;   -- accepted; table_info('mv') shows notnull = 0 for both columns
```

Over the plain memory module the first statement is accepted and the second is refused (`body derives not null but the table declares nullable`), so one declaration cannot serve both modules. The shape check compares the table's declaration with the body's read type, and the read type of an unverified NOT NULL column is "nullable".

## Design

### The shape check compares obligations

`deriveBackingShapeUnguarded` builds each backing column with `notNull: c.type.nullable === false`. Change it to `notNull: declaresNotNull(c.type)`, and record on the shape which columns are declared but unverified:

```ts
interface BackingShape {
	…
	/** Indices of columns whose NOT NULL the body declares but does not verify
	 *  (`isUnverifiedNotNull` of the body's output type). Empty for a body over verified sources. */
	unverifiedNotNull: ReadonlyArray<number>;
}
```

Every comparison of a table against a shape (`describeAttachShapeMismatch`, `describeBackingShapeMismatch`, `backingColumnsStructurallyMatch`, `classifyBackingReshape`, the adopt gate `backingShapeMatches`) goes through `backingNotNullMatches`, which compares the two `notNull` values; with the shape's `notNull` now the obligation, all of them compare declarations with no further change. The check stays exact in both directions: a column declared `null` over a body that declares NOT NULL is refused, verified or not.

A materialized view written without a column list (`create materialized view mv as …`) gets its backing columns from the same shape, so its backing column is created NOT NULL when the body declares NOT NULL. The obligation then continues through a chain of derived tables instead of stopping at the first one.

### The derived table inherits the doubt

A maintained table's rows are its body's rows. Whether its own NOT NULL holds over stored rows is therefore a fact about the body, and it lives with the other facts derived from the body:

```ts
interface TableDerivation {
	…
	/** Column indices whose declared NOT NULL the body does not verify. Runtime state,
	 *  re-derived wherever `logicalKey` is, never serialized. */
	unverifiedNotNull?: ReadonlyArray<number>;
}
```

Set it from `shape.unverifiedNotNull` at every site that holds a freshly derived shape for a derivation: `buildTableDerivation` (create, import, adopt, attach), the reshape site that assigns `logicalKey` / `coarsenedKey` / `ordering` (:2745), every caller of `adoptShapeSources`, and `tryRecompileMaterializedViewLive` before it re-registers. Put the assignment in one helper beside `adoptShapeSources` so the sites cannot drift.

`columnNeverNullOnRead(table, i, module)` gains one clause: false when `table.derivation?.unverifiedNotNull` includes `i`. Every planner consumer already goes through it or through `tableColumnReadType`, so a read of the derived column is typed "declared, unverified", no conclusion is drawn from its NOT NULL, and the state flows on to anything built over the derived table. A stale maintained table is read by re-planning its body, which yields the same types.

Three sites read the derived table's declared NOT NULL as a fact about its rows and must change:

- `vtab/memory/module.ts` `findBestAccessPlan`: "`IS NULL` on a NOT NULL column is empty" (:672) and "`IS NOT NULL` on a NOT NULL column is handled" (:754) read `col.notNull`. Use `columnNeverNullOnRead(tableInfo, columnIndex)`. (`tableInfo` is the catalog record the planner holds, so it carries the derivation. This also fixes the same proof for a memory subclass that declares the flag.)
- `core/derived-row-validator.ts` types the `NEW` image of a derived row from the declaration (:246). Use `tableColumnReadType(mv, i)`, or a declared CHECK such as `check (v is not null or …)` is folded over a row that holds NULL.
- Grep `\.notNull` in `core/database-materialized-views*.ts`, `core/derived-row-validator.ts` and `runtime/emit/materialized-view-helpers.ts` and classify each read: a comparison of declarations stays; a statement about what a stored derived row holds goes through `columnNeverNullOnRead`. The 5.6 review judged these "the MV's own backing table (native module); correct as is" — that premise ends here. List the classification in the handoff.

### Decision: the violating row is stored, and the derived column is unverified

When an unverified source hands maintenance a NULL for a column the derived table declares NOT NULL, the row is written as given. Options considered:

- **Store it, with the derived column unverified (chosen).** Both shipped backing hosts already do this: neither the memory host (`applyMaintenanceToLayer`, `replaceBaseLayer`) nor the store host (`applyMaintenance`, `replaceContents` in `quereus-store/src/common/backing-host.ts`) reads `notNull` on a maintenance write, and the host contract in `vtab/backing-host.ts` assigns hosts no value validation beyond key identity and secondary UNIQUE. Measured on the memory host: a NULL reported for a NOT NULL source column through `ingestExternalRowChanges` is stored in the maintained table's NOT NULL column and reads back (`select count(*), count(v)` → 2, 1). A NULL in a primary-key member is an ordinary key value on both hosts (docs/schema.md § Primary-key nullability). This keeps the table equal to its body, which the read-side rewrite depends on (`query-rewrite-matcher.ts`: a non-stale backing is read in place of the body).
- **Leave the row out (rejected).** The table would no longer equal its body, so a query rewritten to read the backing returns fewer rows than the same query over the source. An author who wants that writes `where v is not null` in the body.
- **Refuse the maintenance write (rejected).** The refusal surfaces as a failure of the source write, or after it when the source row arrived through a seam that cannot refuse (a replicated row already durable in the source module). It also makes a derived table stricter than the table it copies.

What makes "store it" sound is the inheritance above: the planner never concludes NOT NULL from the derived column while its body is unverified. Make the host side explicit in `docs/mv-backing-host.md`: a backing host stores derived rows as given and must not add a NOT NULL check on the maintenance path.

### Keys are not obligations

The derived primary key is physical identity, so it is still taken from keys proved over verified facts (`keysOf` — UNIQUE is promoted to a key only when `columnNeverNullOnRead` holds). A maintained table that declares as its key a column the source declares `not null unique` but does not verify is refused as today (`body derives a N-column primary key but the table declares M`): UNIQUE admits several NULL rows, and a primary key would merge them. This is not a declaration being weakened; the author keys the table on the source's primary key.

### Detach

`alter table … drop maintained` turns the table into an ordinary one, whose NOT NULL the planner trusts and whose module has no place to record doubt yet (that arrives with `constraint-trust-check-and-foreign-key-state`). So before detaching, for each column in `derivation.unverifiedNotNull`, run `select 1 from <table> where <col> is null limit 1`. While the derivation is attached the column reads as unverified, so the scan is not folded away. If no column holds a NULL, detach as today; the table's declarations are then true of its rows. If one does, refuse:

`cannot drop maintained on '<table>': column '<col>' is declared not null but holds rows with no value, copied from a source whose NOT NULL is not verified; remove those rows from the source, or filter them out in the body, before detaching`

`detachMaintainedDerivation` stays synchronous and catalog-only; the scan belongs in `runDropMaintained`, which is already async. Other callers of `detachMaintainedDerivation` (grep them) detach as part of dropping or replacing the table and need no scan.

### Backstop for wrong inference

Ticket `declared-vs-verified-outer-join-reference-keeps-not-null` was a body whose type said NOT NULL while its rows held NULL; the row was stored and reads were folded. Add the boundary check that would have caught it: under `REPR_STRICT` only, where derived changes are validated after a maintenance write (`validateDerivedChanges` / `postApplyBackingChanges`), assert that no inserted or updated derived row holds NULL in a column that is declared NOT NULL and not listed in `derivation.unverifiedNotNull`. Throw the lane's `RepresentationError`. Zero cost outside the strict lane.

## Design constraints

- Compare declarations. Do NOT accept a `null` column over a body that declares NOT NULL, and do NOT accept "either" for an unverified column: a declaration must keep saying what should hold.
- Carry the derived table's doubt on `TableDerivation`. Do NOT add a field to the backing table's `ColumnSchema` here: the hosting module rebuilds its column objects on every in-place reshape and would drop it, and the fact is derived, not stored.
- Do NOT add a NOT NULL check to any maintenance path or to `BackingHost`.
- Do NOT derive a key from an unverified NOT NULL, and do NOT let `shape.unverifiedNotNull` influence `computeBackingPrimaryKey`.
- Do NOT change what a write through the maintained table or to its sources enforces.
- Use `columnNeverNullOnRead` for every "does this stored column hold NULL" question; do NOT add another reader of `permitsGrandfatheredNotNullViolators` or of `derivation.unverifiedNotNull`.

## Edge cases & interactions

- **Body over verified sources only** — `unverifiedNotNull` is empty and nothing changes: same shape, same types, same plans. The existing suite passing unchanged verifies it; `51.7-maintained-table-attach-detach.sqllogic` :72-75 (declared `null` over a NOT NULL body is refused) must pass unmodified.
- **Violating row arrives** — stored; `where v is null` finds it; `count(v) < count(*)`. Test.
- **Derived table over a derived table** — the second body reads the first table's column as unverified, so the second inherits it. Test (one extra statement in the main test).
- **Expression columns** — `declared-vs-verified-expressions-carry-declared-nullability` has landed: a computed column that can be NULL only through an unverified input (`v || 'x'`) now derives declared-unverified, so it falls under the same rule as a pass-through unverified column; one that can be NULL regardless (`nullif(v, '')`) is plainly nullable and must still be declared `null`. Do not test it here.
- **Narrowing by filter** (ticket `filter-narrows-is-not-null-column-type`, which lands before the prereq) — with `where v is not null` in the body, the body derives verified NOT NULL, the column is not in `unverifiedNotNull`, and the violating rows are absent by the body's own text. That ticket does not edit `deriveBackingShapeUnguarded`; it changes what `root.getType()` returns there. One test line: over `fmem`, `create table mt4 (id integer primary key, v text) maintained as select id, v from src where v is not null and id is not null` is accepted and `select v from mt4` announces `nullable: false`.
- **Plain `alter table t set maintained as <body>`** — today it loosens `t`'s declared NOT NULL when the body derives nullable (`strictMismatchReshape`, :1250). Over an unverified source there is no longer a mismatch, so it attaches without loosening. By inspection plus the main test's attach variant.
- **Secondary UNIQUE on a derived unverified column** — not promoted to a key (already via `columnNeverNullOnRead`); the host's UNIQUE enforcement admits several NULLs. By inspection.
- **Source `alter column … set not null` on a flag-declaring module after the derived table exists** — the body's obligation changes from nullable to NOT NULL, the derived table goes stale (existing behaviour for a shape change), and the next refresh tightens the backing column with the module's validating `setNotNull`. If violating rows exist that refresh fails with the module's "contains NULL" error and the table stays stale; dropping and recreating it succeeds. Loud, not wrong; the non-validating tighten is ticket `feat-constraint-trust-refresh-declares-unverified-not-null` in backlog. Put a `NOTE:` at the `tightenNotNull` push (:2404) naming that ticket's condition.
- **Source `drop not null`** — obligation goes away, derived table goes stale, refresh loosens in place: unchanged (see also backlog `feat-mv-drop-not-null-loosens-backing-in-place`).
- **Catalogs persisted before this change** — a store-hosted materialized view over a flag-declaring source was persisted with a nullable backing column; on reopen the adopt gate (`backingShapeMatches`) no longer matches and the existing refill path rebuilds it once. A `create table … maintained` table persisted with `null` columns over such a source now fails its shape check on import with `body derives not null but the table declares nullable`; the host changes the declaration to `not null`. Both are intended; state them in the release notes section of the handoff.
- **Recompile after a source change** (`tryRecompileMaterializedViewLive`) — refresh `derivation.unverifiedNotNull` from the re-derived shape before re-registering. In this ticket the set cannot change without the obligation changing too (which goes stale instead), so no plan invalidation is needed; `constraint-trust-not-null-state-per-column` adds it.
- **Detach with and without a stored violator** — test both.
- **`QUEREUS_REPR_STRICT`** — the new assertion must not fire anywhere in the existing suite; run `yarn test:repr-strict`. If it fires, that is a real inference defect: report it per the pre-existing-failure rule, do not weaken the assertion.
- **Store host** — behaviour is the same by reading (`coordinator.put(key, serializeRow(op.row))`, no `notNull` read); run `yarn test:store` for the maintained-table logic files.

## Tests

One spec, `packages/quereus/test/maintained-table-declared-nullability.spec.ts`, with `fmem` as above:

- `create table mt (id integer primary key, v text) maintained as select id, v from src` succeeds; `table_info('mt')` reports `notnull = 1` for both; `select id, v from mt` announces `nullable: true, declaredNotNull: true` for both. A second table maintained from `mt` announces the same.
- Report a violating source row (`db.ingestExternalRowChanges([{ tableName: 'src', change: { op: 'insert', newRow: [2, null] } }])`, which drives row-time maintenance without re-validating): `select id from mt where v is null` returns id 2 and `select count(*), count(v) from mt` returns 2, 1. Before this ticket the setup is refused; with the memory-module proofs left unfixed the first query returns nothing.
- `create table mt3 (id integer primary key, v text null) maintained as select id, v from src` fails matching `/body derives not null but the table declares nullable/`.
- `create materialized view mv as select id, v from src`: `table_info('mv')` reports `notnull = 1`; reads announce unverified.
- `alter table mt drop maintained` with the violating row present fails matching `/holds rows with no value/`; on a maintained table with no violator it succeeds and the column then announces `nullable: false`.

No test for the strict-lane assertion beyond the lane staying green.

## Docs and invariants

- `docs/materialized-views.md` — the declared-shape passage (~:186) and "Loosening a key column" (~:219): the shape check compares declarations; a derived column over an unverified source is declared NOT NULL and reads as unverified; the stored-row decision with its two rejected alternatives; the detach rule.
- `docs/mv-backing-host.md` — the host stores derived rows as given, NULL in a NOT NULL column included, and adds no NOT NULL check.
- `docs/sql-alter.md` (~:224, "The body must derive the table's exact declared shape") — "declared" is the obligation; `drop maintained` may refuse.
- `docs/module-capabilities.md` — `permitsGrandfatheredNotNullViolators` row: a table derived from this module's tables declares what the source declares.
- Register entry, drafted (13 words of room in `docs/invariants.md`; if the split in `tickets/blocked/invariant-register-outgrows-word-cap.md` has not landed, append the draft to that ticket's held-back list and keep the rule in `materialized-views.md`): **A derived table declares what its body declares and verifies only what its body verifies.** code: `packages/quereus/src/runtime/emit/materialized-view-helpers.ts` — `deriveBackingShapeUnguarded`, and `packages/quereus/src/vtab/capabilities.ts` — `columnNeverNullOnRead`. guard: `packages/quereus/test/maintained-table-declared-nullability.spec.ts` — the violating-row test. doc: `materialized-views.md#<section>`. Body: a maintained table's column is NOT NULL exactly when the body's output declares NOT NULL, whether or not stored source rows are verified against it; the table's declaration never depends on verification. A column the body declares but does not verify is listed in `derivation.unverifiedNotNull`, reads as nullable to every planner conclusion, and may hold NULL: maintenance stores derived rows as given. Keys are derived from verified facts only.

## TODO

- `BackingShape.unverifiedNotNull`; `notNull: declaresNotNull(...)` in `deriveBackingShapeUnguarded`.
- `TableDerivation.unverifiedNotNull` and the one helper that sets it; call it at every shape-adopting site.
- `columnNeverNullOnRead` reads the derivation; widen its `Pick` parameter type.
- Memory module proofs and derived-row validator image; classify the remaining `.notNull` reads.
- Detach scan and refusal in `runDropMaintained`.
- Strict-lane assertion.
- `NOTE:` at the tighten site.
- Spec; `yarn lint`, `yarn test`, `yarn test:repr-strict`, `yarn test:store` (maintained-table and materialized-view logic files).
- Docs; register draft per the precedent; `yarn docs:check`.
