description: When a module stores a table both as a whole table and as a set of per-column pieces that a logical schema writes through, a write through the logical schema checks none of the CHECK rules declared on the whole table, so it stores rows a direct insert into that table refuses.
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape (~:62) — names only the member relations; nothing names the table the decomposition presents whole
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildDecompositionInsert (~:1143) and buildDecompositionRowLocalChecks (~:831) — the INSERT logical-row seam; lensRowLocalDecompositionUpdateConstraints (~:698) — the UPDATE seam
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # synthesizeLensRowLocalDeferredConstraint — the deferred re-read form
  - packages/quereus/src/planner/mutation/propagate.ts  # decompositionStorage (~:192) — the gate that routes a lens write to the decomposition instead of ordinary DML
  - docs/lens.md  # § The module mapping advertisement; § Constraint Attachment → Double-enforcement and redundancy elision ("the re-planned basis write's own check fires too" — false on the decomposition path)
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Only a module whose decomposition sits beside a whole-row table carrying its own CHECKs is exposed (Lamina is the one known), and fixing it extends the advertisement protocol, so a maintainer may prefer the module to refuse such CHECKs itself; but the module has no way to evaluate an SQL CHECK during a write without re-entering the engine.
----

# A decomposition write skips the CHECKs of the table it decomposes

Filed from the lamina board (lamina ticket `bug-lens-writes-skip-basis-table-checks`, plan stage, 2026-12-07).

## What goes wrong

Lamina stores a basis table `store.t` as one Lamina table and also registers per-column member relations over the same rows (`t__col_id`, `t__col_v`, …, each `(rowId, value)`). Its `getMappingAdvertisements` hook returns a `primary-storage` advertisement whose members are those per-column relations. A lens `app.t` over `store` then compiles to a join over the members, and a write through `app.t` fans out to member writes (`buildDecompositionInsert`, `decomposeDecompositionUpdate`).

The CHECKs declared on `store.t` live on `store.t`'s `TableSchema.checkConstraints`. The members declare none (a single-column relation cannot carry a CHECK over two columns, and a member write may not happen at all for a NULL value). The decomposition path adds the logical table's row-local rules (`buildDecompositionRowLocalChecks`, the deferred logical-row re-read on UPDATE) and nothing else. So a CHECK on `store.t` is never evaluated for a write through `app.t`. A direct `insert into store.t` evaluates it, so the same row is refused one way and stored the other.

Nothing in the advertisement tells Quereus that `store.t` is the table the members present whole: `StorageShape` names only the members. The decomposition replaces ordinary DML on `store.t`, and the CHECKs that DML would have evaluated are lost with it.

For a generic module (memory, store) that advertises through `quereus.lens.decomp.*` tags, the members are real tables written with ordinary DML, so each member's own CHECKs fire and there is no whole-row table to lose. The gap needs a module that keeps both forms, which is what a columnar store that also serves row-shaped reads does.

## Reproduction (verified 2026-12-07, `@quereus/quereus` 6.0.0, through Lamina)

```sql
declare schema store { table t { id integer primary key, v integer, w integer null,
	constraint v_pos check (v > 0), constraint vw check (w is null or w > v) } }
apply schema store;
declare logical schema app { table t { id integer primary key, v integer, w integer null } }
declare lens for app over store { }
apply schema app;
insert into app.t (id, v) values (1, -1);        -- accepted; expected CHECK constraint failed: v_pos
insert into app.t (id, v, w) values (2, 5, 1);   -- accepted; expected CHECK constraint failed: vw
insert into store.t (id, v) values (4, -1);      -- refused: CHECK constraint failed: v_pos (v > 0)
update app.t set v = -1 where id = 2;            -- accepted (lamina test lens-row-local-check-null-write-e2e.test.ts)
```

`select id, v, w from store.t` then returns `(1, -1, null), (2, 5, 1)`. It does not reproduce on the bare engine: no built-in module advertises a decomposition beside a whole-row table.

## Expected

A write through a lens whose `primary-storage` decomposition presents a table whole (INSERT and UPDATE; also the member DELETE an UPDATE to NULL lowers to, since removing a cell can break `check (w is not null)`) evaluates that table's declared CHECKs against the row the write leaves in it, as a direct write to that table would, and refuses with `CHECK constraint failed: <name>` the same way, leaving nothing written. "The row the write leaves" includes columns the statement did not supply (their stored value on UPDATE, their default on INSERT) and columns the lens does not expose. The CHECK's own operation mask and its `defaultConflict` behave as on a direct write; so does the determinism gate (`validateDeterministicConstraint` unless `nondeterministic_schema`).

An UPDATE of an unrelated column of a stored row that already violates one of these CHECKs is refused, as the direct `update store.t …` is (the post-write row violates). Reads and deploys are unchanged: a stored violator stays readable.

## Recommended shape (for the plan stage to confirm or replace)

- **Protocol.** An optional `StorageShape` field naming the whole-row relation, e.g. `rowRelation?: BasisRelationRef`, documented as "a relation in the basis schema presenting this decomposition's rows whole; its column names are the advertisement's `logicalColumn` names; a lens write through this storage shape enforces its declared CHECK constraints once per logical row". The engine reads `checkConstraints` from that relation's live `TableSchema` at plan time, so an `alter table … add constraint … check` or a drop on it reaches the next write plan with no re-advertisement. Lamina would set it to the basis table each advertisement is built from.
  - Rejected: copying the CHECK expressions into the advertisement (`rowChecks`). They go stale after an ALTER on the table until the advertisement is pulled again, and they duplicate the catalog.
  - Rejected: finding the table by name (a basis table whose name equals `advertisement.logicalTable`). Implicit, and a generic module could hold an unrelated table of that name.
  - Shared: `feat-sparse-override-may-read-the-whole-row-relation` (backlog) needs the same field, to let a sparse override read that relation. Whichever lands first adds it; the other reuses it. `bug-decomposition-write-skips-whole-row-table-maintenance` (backlog) needs it too, to run the relation's materialized-view maintenance, change capture and foreign-key actions on a decomposition write.
- **Evaluation.** Ride the existing logical-row seams, which already solve "a member write may not happen" — the envelope check on INSERT (row time, honors the OR clause), the deferred re-read on UPDATE and for subquery-bearing checks. The open question is the terms the rule is evaluated in: the CHECK is written over the whole-row relation's columns, the envelope and the logical view carry logical columns. Two candidates: (a) map each referenced column through the lens (pass-through columns map by name; a column the lens renames maps through the override; a column the lens does not expose takes that relation's column default on INSERT and its stored value on UPDATE), or (b) re-read the row from the whole-row relation itself by its primary key at commit, evaluating the CHECK there in its own terms — no mapping, every column covered, but always deferred, so it inherits the conflict-clause refusal `rejectRowLocalDeferredConflictResolution` applies. Over Lamina, (b) reads `store.t` inside the writing transaction; checked 2026-12-07: inside an open transaction, `select … from store.t` after a lens insert, and again after a lens update, returns the row as written.
- **Docs.** `docs/lens.md` § Double-enforcement says the basis write's own check "fires too"; on a decomposition it fires only through this mechanism. Update that and § The module mapping advertisement.

Related, possibly a second arm at the same seam: the whole-row table's NOT NULL columns are likewise not checked on a decomposition write (a lens INSERT omitting a column the basis declares NOT NULL leaves the cell absent). Tracked on SiteCAD's board as `bug-lens-writes-store-null-in-a-not-null-column-the-planner-trusts`; whether this mechanism should cover NOT NULL too is for the plan stage to decide.

## What Lamina does until then

Each member write withdraws trust in the basis table's CHECKs (Lamina `ConstraintTrust.withdrawChecksForLensWrite`), so no query answer depends on a CHECK a stored row now breaks; the rule itself stays unenforced. Lamina removes that once a release enforces the CHECKs (lamina ticket `bug-lens-writes-skip-basis-table-checks`, parked in lamina's `blocked/` until then).
