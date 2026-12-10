description: When an application-schema table is stored as several underlying tables, an "insert or ignore", "insert or replace", "insert or fail" or upsert through it, or a conflict rule declared on one of those underlying tables, is applied to one underlying table at a time, which leaves orphaned or half-written rows; these statements are now refused when planned, and every underlying write runs so that any conflict raises and undoes the whole statement.
prereq: bug-view-write-fan-out-is-not-atomic-inside-a-transaction
files:
  - packages/quereus/src/planner/building/view-mutation-builder.ts   # `buildViewMutation` (l.67; reorder l.161/l.167, pass the forced action at l.362), `buildDecompositionInsert` (l.1233; call the new gate first), `buildDecompositionMemberInsert` (l.1413; `onConflict` at l.1455), `buildBaseOp` (l.1814; new parameter); new `fansOutAcrossMembers` and `rejectConflictResolutionOnMemberFanOut`
  - packages/quereus/src/planner/building/update.ts                  # `buildUpdateStmt` (l.37): new optional `onConflict` parameter replacing the hard-coded `undefined` at l.297, l.426, l.435, l.479, l.488 and in `updateWriteSite` (l.504); `displacesRows` at l.309
  - packages/quereus/src/planner/mutation/mutation-diagnostic.ts     # `MutationDiagnosticReason` (l.10): add `'decomposition-conflict-resolution'`
  - packages/quereus/src/parser/ast.ts                               # l.290-293: the two "mutually exclusive" comments on `InsertStmt.onConflict` / `upsertClauses` — true for SQL text, no longer for the synthesized member insert
  - packages/quereus/src/planner/mutation/decomposition.ts           # NOT changed — the materialize inserts at l.1424, l.1563, l.1643, l.1922, l.1978 keep their synthesized `upsertClauses`; the forced action is applied where they are re-planned
  - packages/quereus/src/schema/lens-prover.ts                       # NOT changed — `classifyKeyConstraint` (l.1751) already refuses a logical key declaring replace/ignore over a decomposition at deploy
  - packages/quereus/test/logic/51.1-lens-decomposition-conflict-clauses.sqllogic   # new
  - packages/quereus/test/lens-put-fanout.spec.ts                    # l.1404 flips to a refusal; l.2574 comment and regex name the new gate
  - packages/quereus/test/lens-row-local-null-write.spec.ts          # l.173 and l.562 flip to refusals; l.311-323 splits by clause
  - docs/lens-default-mapper.md                                      # § INSERT (l.103), § UPDATE, § Current limitations
  - docs/lens-constraints.md                                         # l.33, l.40, l.47, § Conflict actions on a logical key (l.51), § Current limitations (l.133)
  - docs/view-updateability.md                                       # l.195
  - docs/sql-dml.md                                                  # § Conflict Resolution (OR clause) (l.43)
difficulty: medium
repro: verified
----

# A conflict clause through a split table acts on one underlying table only

Filed from the lamina board (lamina tickets `lens-anchor-member-declares-its-key-unique` and `bug-lens-upsert-into-occupied-singleton-is-refused`). Lamina needs this fixed or refused before it lets a lens prove its primary key. This ticket closes the corruption by refusal. Resolving the conflict for the whole logical row, which is what Lamina ultimately wants for its singleton tables, is the backlog feature `feat-decomposition-insert-resolves-conflicts-at-the-logical-row`.

## What is wrong

A logical table can be stored as a decomposition: several basis tables (members) sharing a key, one of them the existence anchor. An insert through it runs one insert per member, anchor first, each over all of the statement's rows before the next member starts, and each carrying the statement's `or` clause. An update runs one update or materializing insert per member. A conflict is therefore resolved by one member for that member's row, and the other members' rows for the same logical row are written, kept or left behind regardless. Four ways in, all reproduced:

1. A statement `or ignore` / `or replace` / `or fail` clause.
2. An upsert clause. `buildDecompositionMemberInsert` copies `onConflict` but not `upsertClauses`, so the clause is dropped without notice and the conflict raises.
3. A conflict action declared on a member's own constraint (`unique on conflict replace`, `primary key on conflict ignore`, …) with no clause on the statement. Every engine resolves a conflict as statement clause, else the constraint's declared action, else ABORT, so the member's declaration acts on its row alone.
4. The same declared action on an UPDATE through the logical table. `update or ignore` does not parse in Quereus (`Expected table name.`), so this is the only way a non-ABORT action reaches an update fan-out.

While the logical key is unproved (no member uniqueness covers it), ways 1 and 2 are already refused, as a side effect of the commit-only key check. Once the key is proved, or the key is empty, or the conflict is on some other member constraint, nothing refuses them.

## Reproduction (memory module, `main` at 18e23e4c9)

Every statement below was run during research, in throwaway mocha specs that import the engine source (they are not kept); the results shown are the observed output. Each named shape is a fresh database, and the SQL for each is complete.

### Shape S — surrogate key, anchor `t_id`, optional `t_name` (the lamina shape)

```sql
pragma nondeterministic_schema = true;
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
```

The variants below change only the declaration of `t_id.value` or `t_name.value`; everything else, including the two seed rows, is as above.

Statement clauses and upserts, shape S as written:

```sql
create materialized view main.mm as select id, name from appx.t;   -- ok: key proved

insert or ignore into appx.t values (1, 'ign'), (3, 'c');
select * from t_id order by rowId;
-- observed: [{"rowId":1,"value":1},{"rowId":2,"value":2},{"rowId":4,"value":3}]
select * from t_name order by rowId;
-- observed: [{"rowId":1,"value":"a"},{"rowId":2,"value":"b"},{"rowId":3,"value":"ign"},{"rowId":4,"value":"c"}]   (rowId 3 is an orphan)

insert or replace into appx.t values (2, 'rep');
select * from t_id order by rowId;
-- observed: [{"rowId":1,"value":1},{"rowId":4,"value":3},{"rowId":5,"value":2}]
select * from t_name order by rowId;
-- observed: [{"rowId":1,"value":"a"},{"rowId":2,"value":"b"},{"rowId":3,"value":"ign"},{"rowId":4,"value":"c"},{"rowId":5,"value":"rep"}]   (rowId 2 is now an orphan too)

insert into appx.t values (2, 'ups') on conflict (id) do update set name = excluded.name;
-- error: UNIQUE constraint failed: t_id (value)
insert into appx.t values (2, 'ups') on conflict (id) do nothing;
-- error: UNIQUE constraint failed: t_id (value)
insert into appx.t values (2, 'ups') on conflict do nothing;
-- error: UNIQUE constraint failed: t_id (value)
```

`or fail`, `or rollback`, `or abort`, each on a fresh shape S:

```sql
insert or fail into appx.t values (5, 'five'), (1, 'dup'), (6, 'six');
-- error: UNIQUE constraint failed: t_id (value)
select * from t_id order by rowId;    -- observed: [{"rowId":1,"value":1},{"rowId":2,"value":2},{"rowId":3,"value":5}]
select * from t_name order by rowId;  -- observed: [{"rowId":1,"value":"a"},{"rowId":2,"value":"b"}]
select * from appx.t order by id;     -- observed: [{"id":1,"name":"a"},{"id":2,"name":"b"},{"id":5,"name":null}]
-- identical result when the statement runs between begin and commit
```

```sql
begin;
insert into appx.t values (7, 'seven');
insert or rollback into appx.t values (5, 'five'), (1, 'dup'), (6, 'six');
-- error: UNIQUE constraint failed: t_id (value)
commit;
-- observed: t_id and t_name hold only the two seed rows (the transaction was rolled back) — sound
```

`insert or abort into appx.t values (5, 'five'), (1, 'dup'), (6, 'six')` in autocommit raises the same error and leaves both tables at the two seed rows — sound.

Member-declared action, no clause on the statement. Fresh shape S with the one declaration changed as stated:

| changed declaration | statement | error | `t_id` after (rowId:value) | `t_name` after (rowId:value) | what is wrong |
| --- | --- | --- | --- | --- | --- |
| `t_id.value integer unique on conflict ignore` | `insert into appx.t values (9, 'nine'), (1, 'dup'), (3, 'c')` | none | 1:1, 2:2, 3:9, 5:3 | 1:a, 2:b, 3:nine, 4:dup, 5:c | `t_name` row 4 has no anchor row |
| `t_id.value integer unique on conflict replace` | same | none | 2:2, 3:9, 4:1, 5:3 | 1:a, 2:b, 3:nine, 4:dup, 5:c | `t_name` row 1 is an orphan |
| `t_id.value integer unique on conflict fail` | same | `UNIQUE constraint failed: t_id (value)` | 1:1, 2:2, 3:9 | 1:a, 2:b | logical row 9 written without its name |
| `t_name.value text null unique on conflict ignore` | `insert into appx.t values (9, 'a'), (10, 'z')` | none | 1:1, 2:2, 3:9, 4:10 | 1:a, 2:b, 4:z | logical row 9 reads `name = null` |
| `t_name.value text null unique on conflict replace` | same | none | 1:1, 2:2, 3:9, 4:10 | 2:b, 3:a, 4:z | existing logical row 1 now reads `name = null` |

UPDATE with a member-declared action. Fresh shape S with the declaration changed, then `insert into appx.t values (3, 'c');` and the statement:

| changed declaration | statement | error | `t_id` after | `t_name` after | what is wrong |
| --- | --- | --- | --- | --- | --- |
| `t_id.value … unique on conflict ignore` | `update appx.t set id = 1, name = 'moved' where id = 3` | none | 1:1, 2:2, 3:3 | 1:a, 2:b, 3:moved | name changed, id not |
| `t_id.value … unique on conflict replace` | same | none | 2:2, 3:1 | 1:a, 2:b, 3:moved | anchor row 1 evicted, `t_name` row 1 orphaned |
| `t_id.value … unique on conflict fail` | same | `UNIQUE constraint failed: t_id (value)` | 1:1, 2:2, 3:3 | 1:a, 2:b, 3:moved | statement failed, name change kept (autocommit) |
| `t_name.value … unique on conflict ignore` | `update appx.t set id = 30, name = 'a' where id = 3` | none | 1:1, 2:2, 3:30 | 1:a, 2:b, 3:c | id changed, name not |
| `t_name.value … unique on conflict replace` | same | none | 1:1, 2:2, 3:30 | 2:b, 3:a | existing logical row 1 reads `name = null` |

`update or ignore appx.t set name = 'x' where id = 1` and `update or replace …` are parse errors: `Expected table name. (at line 1, column 8)`.

Unproved key (shape S with `t_id.value integer`, no `unique`, on an empty logical table) — today's refusals, which the new gate replaces for this path:

- `insert or ignore into appx.t values (1, 'a')` (and `or replace`, `or fail`, `or rollback`) → `cannot insert with 'or ignore': the primary key (id) of logical table 'appx.t' (no basis covering structure) is checked only at commit, once the statement's rows are written, but a conflict clause other than ABORT needs each row's verdict before that row is written, when the check cannot yet see it. Use a plain insert or 'insert or abort' (a violation then aborts at commit), or add a basis covering materialized view …`
- `insert or abort into appx.t values (1, 'a')` → ok.
- `insert into appx.t values (2, 'b') on conflict (id) do nothing` (and `on conflict do nothing`) → `cannot upsert (on conflict do …) through lens-backed table 't': its logical unique/primary key has no basis covering structure, so it enforces via an O(n) commit-time scan that no conflict target can match Add a basis covering materialized view (order by the key columns) to upgrade the key to row-time enforcement — a primary key must also declare its columns not null — or use a plain insert (which ABORTs on a duplicate).`

### Shape T — logical-tuple key, anchor `T_core`, mandatory `T_b`, optional `T_c`

```sql
create table T_core (id integer primary key, a integer) with tags (
	"quereus.lens.decomp.logical.d" = 'T', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'T_core', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.id" = 'id', "quereus.lens.decomp.col.d.a" = 'a'
);
create table T_b (id integer primary key, b integer) with tags (
	"quereus.lens.decomp.logical.d" = 'T', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'T_core', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.b" = 'b'
);
create table T_c (id integer primary key, c integer) with tags (
	"quereus.lens.decomp.logical.d" = 'T', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'T_core', "quereus.lens.decomp.presence.d" = 'optional',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.c" = 'c'
);
declare logical schema x { table T { id integer primary key, a integer, b integer, c integer null } }
apply schema x;
insert into main.T_core values (1, 10), (2, 20);
insert into main.T_b values (1, 100), (2, 200);
insert into main.T_c values (1, 1000);
-- x.T reads [{"id":1,"a":10,"b":100,"c":1000},{"id":2,"a":20,"b":200,"c":null}]
```

Each statement on a fresh shape T (this is the shape of `test/lens-put-fanout.spec.ts` l.1404, whose key is proved by the anchor's primary key):

```sql
insert or replace into x.T (id, a, b, c) values (1, 999, 9990, null);
select * from x.T where id = 1;
-- observed: [{"id":1,"a":999,"b":9990,"c":1000}]      expected on one table: c = null
insert or replace into x.T (id, a, b) values (1, 999, 9990);
-- observed: same, c = 1000                             expected: c = null

insert or ignore into x.T (id, a, b, c) values (2, 777, 7770, 77700);
select * from x.T where id = 2;
-- observed: [{"id":2,"a":20,"b":200,"c":77700}]       expected: c = null (row ignored); T_c gained {"id":2,"c":77700}

insert or fail into x.T (id, a, b, c) values (5, 50, 500, 5000), (1, 1, 1, 1);
-- error: UNIQUE constraint failed: T_core PK.
select * from T_core order by id;   -- observed: [{"id":1,"a":10},{"id":2,"a":20},{"id":5,"a":50}]
select * from T_b order by id;      -- observed: [{"id":1,"b":100},{"id":2,"b":200}]   (row 5 has no mandatory T_b row; x.T does not show it)

insert into x.T (id, a, b, c) values (2, 777, 7770, 77700) on conflict (id) do update set a = excluded.a;
-- error: UNIQUE constraint failed: T_core PK.
insert into x.T (id, a, b, c) values (2, 777, 7770, 77700) on conflict do nothing;
-- error: UNIQUE constraint failed: T_core PK.
```

### Shape U — update materialization against a member key that declares an action

```sql
create table T_core (id integer primary key, a integer) with tags (
	"quereus.lens.decomp.logical.d" = 'T', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'T_core', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.id" = 'id', "quereus.lens.decomp.col.d.a" = 'a'
);
create table T_opt (id integer primary key on conflict replace, c1 integer null, c2 integer null) with tags (
	"quereus.lens.decomp.logical.d" = 'T', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'T_core', "quereus.lens.decomp.presence.d" = 'optional',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.c1" = 'c1', "quereus.lens.decomp.col.d.c2" = 'c2'
);
declare logical schema x { table T { id integer primary key, a integer, c1 integer null, c2 integer null } }
apply schema x;
insert into main.T_core values (1, 10), (2, 20);
insert into main.T_opt values (1, 100, 1000);

update x.T set c1 = 7;
select * from T_opt order by id;
-- observed: [{"id":1,"c1":7,"c2":null},{"id":2,"c1":7,"c2":null}]
-- with a plain `id integer primary key`: [{"id":1,"c1":7,"c2":1000},{"id":2,"c1":7,"c2":null}]
```

The materializing insert's `on conflict (id) do nothing` loses to the key's declared replace, and `c2` is wiped. With `T_opt (id integer primary key on conflict ignore, …)` instead, `update x.T set c1 = 7; update x.T set c1 = a + 1;` leaves `T_opt` at `[{"id":1,"c1":7,"c2":1000},{"id":2,"c1":7,"c2":null}]` with no error — the second update's `do update` arm is skipped; with a plain key it gives `c1 = 11` and `21`.

### Shape Z — singleton (logical `primary key ()`), surrogate with a literal anchor default

```sql
create table s_a (rowId integer primary key default 0, value integer) with tags (
	"quereus.lens.decomp.logical.d" = 's', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 's_a', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'surrogate', "quereus.lens.decomp.key.d" = 'rowId',
	"quereus.lens.decomp.col.d.a" = 'value'
);
create table s_b (rowId integer primary key, value text null) with tags (
	"quereus.lens.decomp.logical.d" = 's', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 's_a', "quereus.lens.decomp.presence.d" = 'optional',
	"quereus.lens.decomp.keykind.d" = 'surrogate', "quereus.lens.decomp.key.d" = 'rowId',
	"quereus.lens.decomp.col.d.b" = 'value'
);
declare logical schema appx { table s { a integer, b text null, primary key () } }
apply schema appx;

insert into appx.s values (1, 'a');
insert or replace into appx.s values (2, null);
select * from appx.s;   -- observed: [{"a":2,"b":"a"}]     expected on one table: (2, null)
insert or ignore into appx.s values (3, 'c');
select * from appx.s;   -- observed: [{"a":2,"b":"a"}]     (correct here, because s_b already holds a row and its insert is ignored too)
delete from appx.s;
insert into appx.s values (1, null);
insert or ignore into appx.s values (3, 'c');
select * from appx.s;   -- observed: [{"a":1,"b":"c"}]     expected: (1, null)
insert into appx.s values (4, 'd') on conflict do nothing;
-- error: UNIQUE constraint failed: s_a PK.
insert into appx.s values (4, 'd') on conflict do update set b = excluded.b;
-- error: UNIQUE constraint failed: s_a PK.
insert or fail into appx.s values (4, 'd');
-- error: UNIQUE constraint failed: s_a PK.
```

A logical-tuple singleton (both members declared `primary key ()`, advertised by a test module through `getMappingAdvertisements` with empty `keyColumnsByRelation` entries, since tags cannot express an empty key) behaved the same way: `or ignore` wrote the optional member onto the occupied row, `or replace` with a NULL or omitted optional column kept the old cell, upserts and `or fail` raised `UNIQUE constraint failed: Cfg_a PK.`

### Shape K — control: a single-member decomposition

```sql
create table S_core (id integer primary key, a integer null) with tags (
	"quereus.lens.decomp.logical.d" = 'S', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 'S_core', "quereus.lens.decomp.presence.d" = 'mandatory',
	"quereus.lens.decomp.keykind.d" = 'logical-tuple', "quereus.lens.decomp.key.d" = 'id',
	"quereus.lens.decomp.col.d.id" = 'id', "quereus.lens.decomp.col.d.a" = 'a'
);
declare logical schema x { table S { id integer primary key, a integer null } }
apply schema x;
insert into x.S values (1, 10), (2, 20);
-- the lens slot carries an advertisement with role primary-storage and exactly one member (checked on the schema object)

insert or ignore into x.S values (1, 11), (3, 30);
select * from S_core order by id;   -- observed: [{"id":1,"a":10},{"id":2,"a":20},{"id":3,"a":30}]
insert or replace into x.S values (2, 22);
select * from S_core order by id;   -- observed: [{"id":1,"a":10},{"id":2,"a":22},{"id":3,"a":30}]
insert or fail into x.S values (4, 40), (1, 0), (5, 50);
-- error: UNIQUE constraint failed: S_core PK.
select * from S_core order by id;   -- observed: [{"id":1,"a":10},{"id":2,"a":22},{"id":3,"a":30},{"id":4,"a":40}]
insert into x.S values (2, 99) on conflict (id) do update set a = excluded.a;
-- error: UNIQUE constraint failed: S_core PK.      (the clause is dropped)
insert into x.S values (2, 99) on conflict do nothing;
-- error: UNIQUE constraint failed: S_core PK.
```

The three `or` clauses give exactly what the basis table gives. Only the upserts are wrong.

## Root cause

- `packages/quereus/src/planner/building/view-mutation-builder.ts` l.1455, in `buildDecompositionMemberInsert`: each synthesized member insert gets `onConflict: stmt.onConflict` and no `upsertClauses`. `buildDecompositionInsert` (l.1233) performs no conflict-clause check of its own.
- Same file, `buildViewMutation`: `rejectUpsertOnCommitTimeSetLevelKey` (l.161, defined l.915) refuses an upsert only when the logical key carries a commit-time obligation, and the `or`-clause refusal is `rejectConflictClauseForCommitOnlyChecks` (`constraint-builder.ts` l.337), reached only because the commit-time key check rides the anchor insert. Both key on the key being unproved.
- Member-declared actions: `update.ts` passes `undefined` as the statement action at l.426, l.435, l.479, l.488 and l.504, and the member inserts pass `stmt.onConflict` (undefined for a plain insert), so every engine falls through to the constraint's declared action (`onConflict ?? default ?? ABORT`: memory `resolvePkConflict` / `checkSingleUniqueConstraint`, store `store-table.ts` / `store-table-constraints.ts`, isolation `resolveEffective`, and `pickAction` in `runtime/row-constraints.ts` for CHECK and NOT NULL).
- `packages/quereus/src/runtime/emit/view-mutation.ts`, `drainBaseOps` (l.143): member ops run to completion one after another, so no member can know another member's per-row verdict.

## Settled design

Invariant: a member fan-out never lets a conflict be resolved for one member row alone. Two mechanisms, both in the planner.

### 1. One plan-time gate for conflict resolution on a decomposition insert

New `fansOutAcrossMembers(storage: StorageShape): boolean` in `view-mutation-builder.ts`: `storage.members.length > 1 || storage.members.some(m => m.attributePivot !== undefined)`. It is decided on the storage shape, not on the ops one statement happens to plan, because `insert or replace` supplying only anchor columns plans one op and still leaves the replaced row's other members behind.

New `rejectConflictResolutionOnMemberFanOut(view, storage, stmt)`, called as the first statement of `buildDecompositionInsert`, before `analyzeDecompositionInsert`:

- Any `stmt.upsertClauses` → refuse, for every decomposition including a single-member one (the clause is never carried, so today it is dropped).
- `stmt.onConflict` of IGNORE, REPLACE or FAIL and `fansOutAcrossMembers(storage)` → refuse.
- ABORT, ROLLBACK and no clause pass. A single-member decomposition keeps its `or` clauses: there the module's resolution is the logical row's (shape K above).

Both refusals go through `raiseMutationDiagnostic` with the new reason `'decomposition-conflict-resolution'`, `table: view.name`, and `stmt.loc` for line and column. Exact text (the diagnostic joins message and suggestion with a space; `<schema.table>` is `view.schemaName.view.name`, `<members>` the member basis table names in storage order, comma-separated):

- message: `cannot insert with 'or ignore' into logical table 'appx.t': each of its rows is stored as several basis rows (decomposition t_id, t_name) written one basis table at a time, so the clause would skip, replace or keep one basis table's part of a row and leave the rest of that row written or orphaned.` suggestion: `Use a plain insert or 'insert or abort' (a conflict then undoes the whole statement), or 'insert or rollback'.`
- message: `cannot upsert (on conflict do …) into logical table 'appx.t': it is stored as a decomposition (t_id, t_name) and its member inserts carry no upsert clause, so a conflict would raise instead of running the clause.` suggestion: `Use a plain insert, and update the existing row in a separate statement.`

The opening words match the two existing families (`cannot insert with 'or …'`, `cannot upsert (on conflict do …)`), so a caller matching on them keeps working.

In `buildViewMutation`, move the decomposition insert dispatch (l.163-169) above the `rejectUpsertOnCommitTimeSetLevelKey` call (l.161) so a decomposition insert has exactly one upsert refusal, the new one, whether or not the key is proved. Update the comment block at l.153-160 accordingly. `rejectUpsertOnCommitTimeSetLevelKey` then serves the non-decomposition lens paths only. The commit-only seam in `buildInsertStmt` is untouched; on a decomposition it is now reached only by `or rollback` (unproved key) and by single-member decompositions, where its message is the accurate one.

The gate is defined on the statement being planned as a member fan-out, that is, on reaching `buildDecompositionInsert` through `decompositionStorage(ctx, view)`. A write that another change routes elsewhere (for example through a `rowRelation` on the storage shape) never reaches it.

### 2. Every member write of a fan-out is issued with an explicit ABORT

- Insert: in `buildDecompositionInsert` compute `const memberOnConflict = fansOutAcrossMembers(storage) ? (stmt.onConflict ?? ConflictResolution.ABORT) : stmt.onConflict;` and pass it to `buildDecompositionMemberInsert`, which uses it at l.1455 in place of `stmt.onConflict`. After the gate the value is ABORT or ROLLBACK for a fan-out. `rowCheckOnConflict` (l.1299) keeps `stmt.onConflict`: for a fan-out it can now only be undefined, ABORT or ROLLBACK, and for a single member the row skip under `or ignore` stays.
- Update: `buildBaseOp` (l.1814) gets a fifth parameter `forcedOnConflict?: ConflictResolution`. `buildViewMutation` passes `ConflictResolution.ABORT` at l.362 when `decompStorageShape !== undefined && fansOutAcrossMembers(decompStorageShape)` (l.226 already computes the shape for updates), otherwise `undefined`; `buildSetOpMutation` (l.942) passes `undefined`. In `buildBaseOp`, an insert op is planned from `{ ...stmt, onConflict: forcedOnConflict }` when forced, and an update op calls `buildUpdateStmt(ctx, stmt, extraConstraints, lensRouted, forcedOnConflict)`. Delete ops need nothing.
- `buildUpdateStmt` (l.37) gets a fifth optional parameter `onConflict?: ConflictResolution`, threaded to every place that hard-codes `undefined` today: `getBatchableRestrictFks` (l.297), both `ConstraintCheckNode`s (l.426, l.479), both `DmlExecutorNode`s (l.435, l.488) and `updateWriteSite` (l.504, which gains it as a third parameter and stops hard-coding `onConflict: undefined`). `displacesRows` (l.309) becomes `onConflict === ConflictResolution.REPLACE || (onConflict === undefined && tableDeclaresReplaceConflict(tableReference.tableSchema))`. Reword the comments at l.294-296, l.305 and the four `undefined, // onConflict` lines: an UPDATE has no statement clause in SQL, and the only caller that supplies an action is the decomposition fan-out, which supplies ABORT.
- The update fan-out's materializing inserts keep their synthesized `upsertClauses` and now also carry `onConflict: ABORT`. The parser never produces both on one statement, so amend the comments at `parser/ast.ts` l.290-293: mutually exclusive in SQL text; a synthesized decomposition member insert carries both, the upsert clause deciding its conflict target and ABORT every other constraint.

Why this is enough for ways 3 and 4: run on the memory module during research: an explicit statement action overrides a declared one — `insert or abort` raises on `unique on conflict replace`, on `primary key on conflict ignore`, on `check … on conflict ignore` and on `not null on conflict ignore`. Also run: with the parsed insert statement amended from outside the tree to carry `onConflict: ABORT` next to its `upsertClauses` (SQL text cannot spell both), on plain tables `m (id integer <key>, c1 integer null, c2 integer null)` seeded with `(1, 100, 1000)`, explicit ABORT together with an upsert clause makes `do nothing` and `do update` behave correctly on a table whose key declares `on conflict replace` or `on conflict ignore`, and that a non-target `unique on conflict replace` then raises instead of evicting. Store and isolation resolve with the same `??` chain (read, not run).

The statements behind the first of those claims (plain tables, memory module):

```sql
create table m (id integer primary key, v integer unique on conflict replace);
insert into m values (1, 10);
insert into m values (2, 10);            -- ok: the declared replace acts; m = [{"id":2,"v":10}]
insert or abort into m values (3, 10);   -- error: UNIQUE constraint failed: m (v); m unchanged

create table n (id integer primary key on conflict ignore, v integer);
insert into n values (1, 10);
insert into n values (1, 11);            -- ok, ignored
insert or abort into n values (1, 12);   -- error: UNIQUE constraint failed: n PK.

create table k (id integer primary key, v integer check (v > 0) on conflict ignore, w integer not null on conflict ignore);
insert into k values (1, -1, 1);            -- ok, ignored
insert or abort into k values (2, -1, 1);   -- error: CHECK constraint failed: _check_v (v > 0)
insert into k values (3, 1, null);          -- ok, ignored
insert or abort into k values (4, 1, null); -- error: NOT NULL constraint failed: k.w
```

With the prerequisite ticket in place, a member write that raises under ABORT undoes the member writes that ran before it, in autocommit and inside a transaction.

Consequence to document: a member that declares its own conflict action (for example `unique on conflict replace`) keeps that action for direct writes to the member table, and raises as ABORT for writes through the logical table.

### Conflict actions declared on the logical table: no code change

Traced by running each declaration below during research, over shape S with and without the anchor `unique` (the logical schema line changed as stated, then `apply schema`, then `insert into appx.t values (1, 'a'), (2, 'b'); insert into appx.t values (1, 'bad'), (3, 'c');`):

- logical `primary key on conflict replace` / `ignore` with a non-empty key: refused at `apply schema` with `lens.unenforceable-conflict-action`, in both the proved arm (`rejectBasisGovernedConflictActionForProvedKey`, `lens-prover.ts` l.1998) and the commit-time arm (l.1867). Same for a logical `unique … on conflict replace`.
- logical `primary key on conflict fail`: deploys; a duplicate raises and the statement is undone (acts as ABORT).
- logical `check … on conflict ignore`: deploys; a violation raises `CHECK constraint failed: lens:_check_name (name != 'bad')` (acts as ABORT; `planner/mutation/*` carries no `defaultConflict`).
- singleton `primary key () on conflict replace`: deploys (`classifyKeyConstraint` returns `vacuous` for an empty key before any action check); an insert into the occupied singleton raises `UNIQUE constraint failed: s_a PK.` (acts as ABORT).

No declared logical action reaches the fan-out as anything but ABORT, so there is nothing for a plan-time gate to refuse, and adding a deploy-time refusal for the three accepted forms would break schemas that are sound today. Decision: leave the code, and document that over a decomposition a declared action on an empty key or on a logical check acts as ABORT.

### Rejected alternatives

- Resolving at the logical row now. It needs per-row outcomes from the anchor executor, envelope filtering between members and a logical-row delete for REPLACE; it is the backlog feature.
- Refusing only when the key is proved, or extending the commit-only refusal. The defect does not depend on the logical key: member-declared actions, non-key member constraints and singletons all reach it.
- Keeping `or ignore` for multi-member decompositions because the envelope's row-local check skip is whole-row (two existing tests pin it). The same clause still reaches every member insert, where a member conflict is resolved for that member alone (logical-tuple `or ignore` case above). Allowing the clause for one constraint class and not another cannot be expressed to the user at plan time.
- Carrying `upsertClauses` onto the anchor insert. The anchor would run its `do update` on its own columns while the other members insert fresh rows for the same logical row.
- Gating on the ops planned for the statement instead of the storage shape (see `fansOutAcrossMembers`).
- Forcing ABORT inside the executor or the modules. The planner already owns the statement action; one value threaded from two call sites is the whole change.

## Edge cases & interactions

- Single-member decomposition: `or ignore` / `or replace` / `or fail` unchanged and sound (run, shape K above); upsert refused instead of raising a raw UNIQUE error. Member action is not forced there, so a declared action on the single member keeps acting, as on the bare table.
- EAV pivot member: counted as a fan-out even when it is the only member, because one logical row is several rows of that table. Not run; decided from `DecompositionMember.attributePivot` in `vtab/mapping-advertisement.ts`.
- `or rollback`: allowed and sound on a proved key (run, shape S above); on an unproved key it is still refused by the commit-only seam with today's message.
- `or abort`: allowed in both arms (run).
- Singletons (logical-tuple empty key, and surrogate with a literal default): every non-ABORT clause and both upsert forms refused; a plain insert into an occupied singleton raises the anchor's UNIQUE error and writes nothing (run today for the plain insert; refusals follow from the gate, which does not look at the key).
- Envelope row-local checks: evaluated before any member op and unaffected; under a fan-out they can only see ABORT or ROLLBACK now.
- Update fan-out materialization (`on conflict (<key>) do nothing` / `do update`): unchanged for members without declared actions (`47.6-upsert-do-update-decomposed.sqllogic` must pass unchanged); fixed for members with a declared key action (established in two halves during research: shape U shows the defect, and the amended-statement run described under the settled design shows that explicit ABORT plus the upsert clause gives the plain-key result; the two were not run together because the fan-out's statements are synthesized inside the planner).
- RESTRICT batching and breakable foreign keys on a member update: with explicit ABORT the member table's declared REPLACE no longer displaces rows, which is what `displacesRows` and the batchability gate must now reflect; `insertBreakableForeignKeys` (`insert.ts` l.464) already tests `stmt.onConflict === undefined` and needs no change.
- Join-view inserts (`buildMultiSourceInsert`, l.1044) and set-operation writes: not touched. A side table's declared action or a statement clause still acts per side there; that is backlog `bug-join-view-insert-or-ignore-keeps-half-a-row`, whose second arm records the declared-action case for join views.
- Sibling found, not fixed here: on a plain base table an upsert clause loses to the target key's own declared action — `insert … on conflict (id) do nothing` into a table with `primary key on conflict replace` replaces the row, and `do update` into one with `primary key on conflict ignore` does nothing (run during research). Tracked as backlog `bug-upsert-clause-loses-to-target-keys-declared-conflict-action`.
- Open tickets on the same functions: plan `feat-decomposition-key-update-rederives-the-anchor-surrogate` (touches `update.ts` near l.300), backlog `2-view-returning-decomposition`. None contradicts; expect textual merge conflicts only. Implement `bug-decomposition-write-skips-whole-row-table-checks` (which also resolves `bug-decomposition-write-skips-whole-row-table-maintenance`) touches none of these functions: it adds a branch to the compile loop of `deployLogicalSchema`, so a table whose advertisement names a whole-row relation gets a single-table slot with no advertisement; `decompositionStorage` is then undefined for it and its writes never reach `buildDecompositionInsert` or this gate. No merge conflict expected.
- Store module: the `??` resolution chain was read, not run. `yarn test:store` over the new sqllogic file covers it.

## Tests

New `packages/quereus/test/logic/51.1-lens-decomposition-conflict-clauses.sqllogic`, lowercase SQL, `pragma nondeterministic_schema = true;` first. Refusals assert the message with `-- error:` on a distinguishing substring (`stored as several basis rows`, `member inserts carry no upsert clause`) and then select every member table to show nothing was written.

- Section A, shape S: `insert or ignore`, `or replace`, `or fail`, `on conflict (id) do update`, `on conflict (id) do nothing`, `on conflict do nothing` each refused; members unchanged after each. `insert or abort` with a duplicate in a three-row statement raises `UNIQUE constraint failed` and both members are unchanged. `insert or rollback` inside `begin` with a duplicate rolls the transaction back. `insert or ignore` supplying only `id` is refused too (shape, not ops).
- Section B, shape S with a member-declared action, each inside `begin … commit` after one surviving insert: anchor `unique on conflict replace` and `t_name` `unique on conflict ignore` — the plain multi-row insert and the update from the reproduction each raise `UNIQUE constraint failed`, and both members equal their state before the statement. One direct `insert into t_id …` shows the declared action still acts on the member table itself.
- Section C, shape U (update materialization): optional two-column member with `primary key on conflict replace` — `update x.T set c1 = 7` keeps `c2 = 1000`; with `primary key on conflict ignore` — `update x.T set c1 = a + 1` updates existing rows.
- Section D, shape Z (surrogate singleton with a literal default): `or replace`, `or ignore`, `or fail`, both upsert forms refused; a plain insert into the occupied singleton raises and changes nothing.
- Section E, shape K (single-member decomposition): `or ignore`, `or replace`, `or fail` give the observed results listed under shape K; an upsert is refused with the upsert message.
- Section F, unproved key (shape S without the anchor `unique`): `or ignore` now reports the new message, `or rollback` still reports `checked only at commit`.

Existing tests that change:

- `test/lens-put-fanout.spec.ts` l.1404 `insert or replace composes across every member op`: becomes a refusal test (`/stored as several basis rows/`) asserting row 1 is unchanged. The old assertion only passed because the statement supplied every member's value; the same statement with a NULL or omitted optional column keeps the stale cell.
- `test/lens-put-fanout.spec.ts` l.2574: still passes; rewrite the comment and narrow the regex to the new message.
- `test/lens-row-local-null-write.spec.ts` l.173 and l.562 (`or ignore` skips the whole logical row): become refusal tests asserting nothing was written. The envelope skip itself stays covered by section E's single-member `or ignore` with a row-local check; add that statement there.
- `test/lens-row-local-null-write.spec.ts` l.311-323: `or rollback` keeps `/checked only at commit/i`; `or ignore`, `or fail`, `or replace` expect the new message.

Only these were found by searching the spec and sqllogic files for conflict clauses against decomposition-backed tables; the full suites were not run during research, so `yarn test` may surface others, which get the same treatment.

## Docs to update

- `docs/lens-default-mapper.md` § INSERT (l.103): replace "`on conflict` composes across the member ops" with the rule — upsert clauses and `or ignore` / `or replace` / `or fail` are refused for a multi-member or pivoted decomposition, `or abort` / `or rollback` are allowed, every member insert runs under explicit ABORT. § UPDATE: member ops run under explicit ABORT. § Current limitations: one bullet naming `feat-decomposition-insert-resolves-conflicts-at-the-logical-row`, and one stating that a member's declared conflict action applies to direct writes only and raises as ABORT through the logical table.
- `docs/lens-constraints.md` l.33 ("honoring the statement's conflict clause (`or ignore` skips the whole logical row)") — true only for a single-member decomposition now; l.40 and l.47 where they describe which clauses are refused and why; § Conflict actions on a logical key: add that over a decomposition an empty key's or a logical check's declared action acts as ABORT; § Current limitations: add the refusal next to the join-view bullet.
- `docs/view-updateability.md` l.195: conflict resolution is per base operation for join views; for a decomposition the non-ABORT clauses are refused.
- `docs/sql-dml.md` § Conflict Resolution: one sentence pointing at the lens rule.
- No new entry in `docs/invariants.md` (blocked on `invariant-register-outgrows-word-cap`).

## TODO

- Add `'decomposition-conflict-resolution'` to `MutationDiagnosticReason` with a one-line comment.
- Add `fansOutAcrossMembers` and `rejectConflictResolutionOnMemberFanOut` to `view-mutation-builder.ts`; call the gate first in `buildDecompositionInsert`; move the decomposition insert dispatch above `rejectUpsertOnCommitTimeSetLevelKey` in `buildViewMutation` and fix the comment.
- Thread the member action into `buildDecompositionMemberInsert`.
- Add the `forcedOnConflict` parameter to `buildBaseOp` and pass it from `buildViewMutation` (decomposition update fan-out) and `buildSetOpMutation` (`undefined`).
- Add the `onConflict` parameter to `buildUpdateStmt` and thread it to the six sites; fix `displacesRows` and the comments.
- Amend the two `InsertStmt` comments in `parser/ast.ts`.
- Write `51.1-lens-decomposition-conflict-clauses.sqllogic`; confirm sections A–D fail before the change.
- Flip the four existing spec tests listed above.
- Update the four docs.
- `yarn build`
- `yarn lint`
- `yarn test`
- `yarn test:store` — the forced action reaches the store module's resolution chain, which research only read.
