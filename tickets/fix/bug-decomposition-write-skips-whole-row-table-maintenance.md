description: When a module stores a table both as a whole table and as per-column pieces that a logical schema writes through, a write through the logical schema does not update materialized views, watches, global assertions or foreign-key actions that depend on the whole table, so a view reads stale rows, an assertion is not checked and a cascade does not run.
files:
  - packages/quereus/src/runtime/emit/view-mutation.ts  # emitViewMutation (~:81) — runs a decomposition's member ops over the materialized envelope; the natural place to report one whole-row change per logical row
  - packages/quereus/src/runtime/emit/dml-executor.ts  # the per-row post-write pipeline a direct write runs: _maintainRowTimeCoveringStructures (~:339), _recordInsert/_recordUpdate/_recordDelete (~:1318-1727), executeForeignKeyActionsAndLens (same lines)
  - packages/quereus/src/core/database.ts  # _maintainRowTimeCoveringStructures (~:3449), the in-statement maintenance seam
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape (~:62) — the optional whole-row relation field (shared with bug-decomposition-write-skips-whole-row-table-checks and feat-sparse-override-may-read-the-whole-row-relation)
  - packages/quereus/src/vtab/table.ts  # UpdateArgs — a per-member-write signal that the engine covered the whole-row relation for this write
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildDecompositionInsert (~:1143), the UPDATE/DELETE decomposition routing (~:219-256)
  - docs/lens.md  # § The module mapping advertisement (~:145), § The `put` fan-out (~:159)
  - docs/mv-ingestion.md  # § Facets — the same three facets, described for the external-ingest seam
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Only a module whose decomposition sits beside a whole-row table that other objects depend on is exposed (Lamina is the one known), and it costs a before-image and an after-image read of that table per logical row written through the lens; a maintainer could instead have the module refuse the combination, which drops lens writes on any table carrying a materialized view, an assertion or a referencing foreign key.
----

# A decomposition write runs none of the whole-row table's maintenance

Filed from the lamina board (lamina ticket `bug-materialized-view-over-a-lens-basis-table-misses-lens-writes`, plan stage, 2026-12-09). Lamina's side is parked in its `blocked/` until a release carries this.

Same root as `bug-decomposition-write-skips-whole-row-table-checks` (backlog): the decomposition write replaces ordinary DML on the table the members present whole, and everything that DML does for that table is lost with it. That ticket covers the CHECKs evaluated before the write; this one covers what a direct write runs after it. Both need the engine to know which relation the members present whole, so they share the advertisement field.

## What goes wrong

Lamina stores a basis table `main.t` as one Lamina table and also registers per-column member relations over the same rows (`t__col_id`, `t__col_email`, each `(rowId, value)`), advertised as the `primary-storage` decomposition of `t`. A write through a lens `app.t` over `main` fans out to DML on the members (`buildDecompositionInsert`, the decomposition UPDATE/DELETE). The DML executor runs its per-row post-write pipeline for the table it writes — the members — and never for `main.t`:

- row-time materialized-view maintenance (`_maintainRowTimeCoveringStructures`) for every maintained table whose body reads `main.t`;
- change capture (`_recordInsert` / `_recordUpdate` / `_recordDelete`), which feeds `Database.watch` dispatch and commit-time global assertions;
- parent-side foreign-key actions (`executeForeignKeyActionsAndLens`): the RESTRICT walk and CASCADE / SET NULL / SET DEFAULT on tables whose foreign keys reference `main.t`.

This is about foreign keys declared on basis tables that reference the whole-row table. Logical foreign keys declared in the logical schema are a different gap (lens RESTRICT / cascade skipped when the parent lens reads several basis tables; tracked on the lamina board as `quereus-lens-restrict-skips-a-decomposition-parent`, reported here 2026-12-01).

## Reproduction (verified 2026-12-09, `@quereus/quereus` 6.0.0, through Lamina with lens writes on)

```sql
create table t (id integer primary key, email text);
create materialized view mv using lamina as select id, email from t;
declare logical schema app { table t { id integer primary key, email text } }
declare lens for app over main { }
apply schema app;
insert into main.t values (1, 'a');
insert into app.t values (3, 'x');
select id from app.t;   -- 1, 3
select id from mv;      -- 1        expected 1, 3
```

Same with `create assertion no_bad check (not exists (select 1 from t where email = 'bad'))`: `insert into main.t values (1, 'bad')` is refused with `Integrity assertion failed: no_bad`, `insert into app.t values (3, 'bad')` is accepted.

Same with `pragma foreign_keys = true; create table c (id integer primary key, tid integer references t(id) on delete cascade)` holding `(10, 1), (20, 2)`: `delete from main.t where id = 1` removes `(10, 1)`; `delete from app.t where id = 2` leaves `(20, 2)` pointing at nothing.

A watch on `main.t` was not run; it rides the same change capture as the assertion. It does not reproduce on the bare engine: no built-in module advertises a decomposition beside a whole-row table.

## Expected

A write through a lens whose `primary-storage` decomposition presents a relation whole runs, for that relation, the post-write pipeline a direct write to it would run, once per logical row it inserts, updates or deletes, with that relation's row images (before and after): materialized views over it are maintained at row time in the same statement (so a later read in the same transaction sees the change, and `rollback to savepoint` undoes it as for a direct write), the change is captured for watches and global assertions, and parent-side foreign-key actions and RESTRICT run as for a direct write under `pragma foreign_keys`.

The module can tell, per member write, that the engine covered the whole-row relation for it, so a module that tracks which writes reached its derivations (Lamina keeps derivation stamps on durable backings) can tell a lens fan-out member write from a direct DML statement on a member relation, which stays uncovered.

## Recommended shape (for the plan stage to confirm or replace)

- **Protocol.** The optional `StorageShape` field naming the whole-row relation, as recommended in `bug-decomposition-write-skips-whole-row-table-checks` (`rowRelation?: BasisRelationRef`; "its column names are the advertisement's `logicalColumn` names"). Whichever of the three tickets lands first adds it.
- **Row images.** In `emitViewMutation`, for a decomposition with a whole-row relation: read each logical row's row from the whole-row relation by its primary key before the first member op touches it, and again after the last, and report the pair as one insert / update / delete change on that relation (on a key change, the old key for the before-image and the new key for the after-image). Reading the relation rather than mapping the logical row through the lens covers columns the lens does not expose and columns the statement did not supply. Over Lamina, `select … from main.t` inside the writing transaction returns rows written through the lens (checked for the CHECK ticket, 2026-12-07); whether that also holds between member ops of one statement is for the plan stage to confirm.
- **Pipeline.** Feed each change to the same per-row calls the DML executor makes for a direct write — `_maintainRowTimeCoveringStructures`, `_record*`, `executeForeignKeyActionsAndLens` — inside the statement, so no exec-mutex re-entry is needed (`ingestExternalRowChanges` is not callable there). Foreign-key actions run as for a local write, not off as on the external-ingest seam, since nothing upstream has already applied them.
- **Signal to the module.** A flag on the member `UpdateArgs` (for example `rowRelationMaintained: true`) set on every member write of a fan-out whose whole-row relation the engine covers.
- **Rejected: a public form of `_maintainRowTimeCoveringStructures` for the module to call.** The module only learns of a logical row one member write at a time, so it would have to assemble whole-row images across member writes it cannot tell apart from direct member DML, and it would cover MV maintenance only — capture and foreign-key actions would still need their own seams.
- **Docs.** `docs/lens.md` § The module mapping advertisement and § The `put` fan-out; `docs/mv-ingestion.md` can point at this as the in-statement counterpart of the external-ingest seam.
