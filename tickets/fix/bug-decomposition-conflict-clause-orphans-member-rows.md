----
description: |
  When an application-schema table is split across several underlying tables that share a hidden row number, and its key is made provably unique by a uniqueness rule on the underlying table holding the key column, an `insert or ignore` or `insert or replace` that hits an existing key skips or replaces only the key's own underlying row and still writes the other underlying tables, leaving orphaned rows behind; an upsert on that key fails instead of updating.
files:
  - packages/quereus/src/planner/building/view-mutation-builder.ts # `buildDecompositionInsert` (~1143) / `buildDecompositionMemberInsert` (~1326) — each member insert carries the statement's `onConflict` (~1368)
  - packages/quereus/src/schema/lens-prover.ts # `classifyKeyConstraint` — a multi-source body proves the key through the anchor member's UNIQUE and governs no basis key, so no conflict-action check fires
  - packages/quereus/src/planner/mutation/lens-enforcement.ts # `hasCommitTimeSetLevelObligation` — the guard that refuses these clauses today only while the key is unproved
  - docs/lens.md # § Constraint Attachment
difficulty: hard
repro: verified
severity: corruption
likelihood: unusual
tradeoffs: |
  No surrogate-keyed decomposition in Quereus's own corpus declares a UNIQUE on its anchor's key column, so nobody hits this today; the cheap fix (refuse the clauses at plan time, as for an unproved key) keeps that true, and a maintainer may prefer it over resolving the conflict for the whole logical row.
----

# A conflict clause through a split table acts on one underlying table only

Filed from the lamina board (lamina ticket `lens-anchor-member-declares-its-key-unique`, which needs this fixed or refused before Lamina can let a lens prove its primary key).

## What happens

A logical table can be backed by a *decomposition*: several basis tables (members) that share a surrogate key (`keykind = 'surrogate'`), one of which is the existence anchor. When the anchor declares `unique` on the column that backs the logical primary key, the lens prover proves the key from the get-body (the anchor's UNIQUE survives the outer join on the shared key), so the key reaches the optimizer and a materialized view over the logical table can be created. That part is right.

On the write side the decomposition insert fans the statement out as one insert per member, each carrying the statement's `onConflict`. A logical-key conflict surfaces only on the anchor's insert (its UNIQUE), so the clause is applied to that one member row:

- `insert or ignore` skips the anchor row, but the other members' rows for the same produced row are still inserted under the threaded surrogate — orphan member rows no logical row reads.
- `insert or replace` deletes the conflicting anchor row and inserts the new one under a new surrogate; the old row's other members are left behind, and the new row's are added beside them.
- `insert … on conflict (id) do update …` fails with `UNIQUE constraint failed: t_id (value)` — the conflict target `id` is not matched to the anchor's UNIQUE.

While the key is unproved (no member UNIQUE) all three are refused up front (`cannot insert with 'or ignore' …`, `cannot upsert …`), so the defect appears only once the key is proved this way.

## Reproduction (memory module, `@quereus/quereus` 5.9.0)

```sql
-- with db option nondeterministic_schema = true (the surrogate default reads max(rowId))
create table t_id (
	rowId integer primary key default ((select coalesce(max(rowId), 0) from t_id) + mutation_ordinal()),
	value integer unique
) with tags (
	"quereus.lens.decomp.logical.d" = 't', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 't_id', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'surrogate', "quereus.lens.decomp.key.d" = 'rowId',
	"quereus.lens.decomp.col.d.id" = 'value'
);
create table t_name (rowId integer primary key, value text null) with tags (
	"quereus.lens.decomp.logical.d" = 't', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 't_id', "quereus.lens.decomp.presence.d" = 'optional',
	"quereus.lens.decomp.keykind.d" = 'surrogate', "quereus.lens.decomp.key.d" = 'rowId',
	"quereus.lens.decomp.col.d.name" = 'value'
);
declare logical schema appx { table t { id integer primary key, name text null } }
apply schema appx;
insert into appx.t values (1, 'a'), (2, 'b');
create materialized view main.mm as select id, name from appx.t;   -- ok: key proved

insert or ignore into appx.t values (1, 'ign'), (3, 'c');
select * from t_name order by rowId;
-- [{1,'a'},{2,'b'},{3,'ign'},{4,'c'}]   ← rowId 3 is an orphan: t_id has no rowId 3

insert or replace into appx.t values (2, 'rep');
select * from t_name order by rowId;
-- [{1,'a'},{2,'b'},{3,'ign'},{4,'c'},{5,'rep'}]   ← rowId 2 ('b') is now an orphan too

insert into appx.t values (2, 'ups') on conflict (id) do update set name = excluded.name;
-- error: UNIQUE constraint failed: t_id (value)
```

Reads through `appx.t` look right (`[{1,'a'},{2,'rep'},{3,'c'}]`); the damage is in the members.

## Expected

A conflict clause on a logical-table write acts on the logical row. Either of these is acceptable; the first is preferred:

- **Resolve at the logical row.** When the anchor's insert reports a conflict on the key, `or ignore` skips every member insert for that produced row; `or replace` deletes the conflicting logical row through the decomposition's delete (every member, by the shared key of the anchor's `existingRow`) before inserting; an upsert whose target is the logical key matches the anchor UNIQUE that backs it and updates the logical row. This is the same per-row verdict a single-source lens gets from its basis key.
- **Refuse what cannot be resolved.** Until that exists, a proved logical key over a multi-source body that no single basis key governs keeps the plan-time refusal it gets today while unproved — `or ignore` / `or replace` / `or fail` / `or rollback` and an upsert on that key — so nothing is written half-way.

Constraint-level `on conflict replace/ignore` declared on the logical key needs the same treatment as the statement-level clause.

## Notes

- Lamina is the module that needs this: its lens members are `(rowId, value)` relations with a surrogate shared key, and its next step is to declare `unique` on the anchor's `value` when the table's primary key is that one column, so a lens over a Lamina table proves its key as one over a memory table does. Lamina will not declare it until a published Quereus release does one of the above.
- Member relations may serve no seek by value (Lamina's members are full-scan only), so a logical-row resolution that probes the anchor for the conflicting key by scanning it would be O(n) per written row; resolving from the anchor insert's own conflict result (`existingRow`) avoids that.

## Second arm: an empty-key (singleton) logical table, and upsert clauses are dropped

Appended from the lamina board (lamina ticket `bug-lens-upsert-into-occupied-singleton-is-refused`). Measured against `@quereus/quereus` 5.9.0 on 2026-12-03.

A logical table with `primary key ()` holds at most one row. Lamina backs it with the same surrogate-keyed decomposition, but every produced row gets the same fixed surrogate (the anchor's `rowId` default is a literal), so every insert into an occupied singleton conflicts on the anchor's insert. No conflict clause is refused at plan time for it (the empty key raises no commit-time set-level obligation), so the clauses reach execution and hit the per-member behaviour above. What a direct insert into the basis table gives, and what the lens must give:

| statement on a singleton holding `(1, 'a')` (`a` first column = anchor, `b` nullable) | direct basis result |
| --- | --- |
| `insert or replace … values (2, 'b')` | `(2, 'b')` |
| `insert or replace … values (2, null)` | `(2, null)` — `b`'s old cell removed, though the lens plans no `b` member insert for a NULL (presence gate) |
| `insert or replace … (a) values (3)` | `(3, null)` |
| `insert or replace … values (1, 'a'), (2, null)` into an EMPTY singleton | `(2, null)` |
| `insert or ignore … values (2, 'b')` (also over `(1, null)`) | unchanged — no `b` cell materialized |
| `insert or ignore … values (1, null), (2, 'b')` into an EMPTY singleton | `(1, null)` |
| `insert … values (3, 'c') on conflict do nothing` | unchanged |
| `insert … values (3, 'c') on conflict do update set b = excluded.b` | `(1, 'c')` |

Two things make this need the engine rather than the module:

- **Upsert clauses never reach a member.** `buildDecompositionMemberInsert` copies `onConflict` onto each member insert but not `upsertClauses`, so `on conflict do nothing` / `do update` through a decomposition is silently dropped. Measured: with Lamina's anchor temporarily changed to RETURN `{ status: 'constraint', constraint: 'unique', existingRow }` for the occupied singleton, the anchor member's `update()` was called with `onConflict` undefined and the executor raised the returned violation — no clause matched because none was planned. This applies to every decomposition insert, not only singletons; it is the "upsert fails instead of updating" symptom in the first arm.
- **The fan-out runs member-major and gates optional members, so a module cannot resolve IGNORE/REPLACE per member consistently.** `ViewMutation`'s `drainBaseOps` drains the anchor insert over every envelope row before the next member's insert starts, and an optional member's insert sees only rows whose value is non-NULL. In the multi-row rows above, the `b` member receives `'b'` from row 2 with no way to tell that the anchor kept row 1 (IGNORE) or that row 2's own `b` was NULL (REPLACE); and under REPLACE a NULL `b` plans no `b` write at all, so only a whole-row delete removes the old cell.

The first arm's preferred fix covers this if it keys on the anchor insert's conflict result rather than on a declared UNIQUE: for a singleton Lamina's anchor will report the occupied row as `{ status: 'constraint', constraint: 'unique', existingRow: [rowId, …anchor cells] }` (it throws today; it switches to returning once a release resolves at the logical row). A target-less upsert clause must match that conflict (the logical key is empty, so there is no target to name). Resolution must be per logical row in statement order, so the two multi-row rows above come out as the direct insert does.
