description: A write through a view or an application-schema table that is stored in more than one underlying table can fail part-way inside an open transaction and leave the tables it had already written changed, so a later commit stores half of the statement; such a statement must apply completely or not at all, as it already does outside a transaction.
files:
  - packages/quereus/src/runtime/emit/view-mutation.ts                            # `emitViewMutation` (l.81): `run` (l.236) gets a statement savepoint when the node has more than one base op; `runBody` (l.285) and `drainBaseOps` (l.143) are unchanged
  - packages/quereus/src/runtime/emit/dml-executor.ts                             # NOT changed — `runWithStatementSavepoints` (l.1053) is the pattern to follow (`__stmt_atomic_N`, broadcast helpers); its savepoint stays as the per-base-op one
  - packages/quereus/test/logic/93.7-view-mutation-statement-atomicity.sqllogic   # new
  - packages/quereus/test/logic/93.3-view-mutation-or-clause.sqllogic             # read only: its cases are single-source views (one base op) and must keep passing unchanged
  - docs/runtime-dml.md                                                           # § Statement-Level Atomicity: add the fan-out savepoint
  - docs/view-updateability.md                                                    # l.85 ("executes atomically") and l.195 (per-base-operation `or` clauses) — state what is now true
  - docs/vu-operators.md                                                          # l.80 ("two child operations executed atomically")
  - docs/lens-default-mapper.md                                                   # § INSERT l.103 ("the statement is atomic (a mid-fan-out failure rolls back)") — becomes true; leave the sentence, no edit needed unless wording drifts
difficulty: medium
repro: verified
----

# A view write that touches several base tables is not atomic inside a transaction

Found while working `bug-decomposition-conflict-clause-orphans-member-rows`, which depends on this ticket: its design refuses the conflict clauses that cannot be resolved for a whole logical row and runs every remaining member write under ABORT, and that is only sound if a member write that raises undoes the member writes that ran before it.

## What is wrong

A write through a view can plan more than one base operation: an insert, update or delete through a logical table backed by a decomposition (one operation per member), an insert through a join view (one per side), an update of both sides of a join view, a multi-side delete. `ViewMutationNode` holds those operations and `emitViewMutation` runs them one after another. Each operation is an ordinary DML executor with its own statement savepoint, so each operation is atomic, but nothing spans them. When operation N raises, operations 1..N-1 have already released their savepoints and their rows stay written.

In autocommit this is masked: the failed statement rolls back its implicit transaction. Inside `begin … commit`, or inside a user savepoint, the earlier operations' rows stay in the transaction and the commit stores them. The docs say otherwise (`docs/view-updateability.md` l.85 "executes atomically", `docs/vu-operators.md` l.80, `docs/lens-default-mapper.md` l.103).

## Reproduction (run on the memory module, current `main`)

Every statement below was run on the memory module during research (throwaway mocha specs importing the engine source; they are not kept). The results shown are the observed output.

Decomposition insert (anchor `t_id`, optional member `t_name` with a check):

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
create table t_name (rowId integer primary key, value text null check (value <> 'bad')) with tags (
	"quereus.lens.decomp.logical.d" = 't', "quereus.lens.decomp.role.d" = 'primary-storage',
	"quereus.lens.decomp.anchor.d" = 't_id', "quereus.lens.decomp.presence.d" = 'optional',
	"quereus.lens.decomp.keykind.d" = 'surrogate', "quereus.lens.decomp.key.d" = 'rowId',
	"quereus.lens.decomp.col.d.name" = 'value'
);
declare logical schema appx { table t { id integer primary key, name text null } }
apply schema appx;
insert into appx.t values (1, 'a'), (2, 'b');

begin;
insert into appx.t values (5, 'ok'), (6, 'bad');
-- error: CHECK constraint failed: _check_value (value != 'bad')
commit;
select * from t_id order by rowId;
-- observed: [{"rowId":1,"value":1},{"rowId":2,"value":2},{"rowId":3,"value":5},{"rowId":4,"value":6}]
select * from t_name order by rowId;
-- observed: [{"rowId":1,"value":"a"},{"rowId":2,"value":"b"}]
select * from appx.t order by id;
-- observed: [{"id":1,"name":"a"},{"id":2,"name":"b"},{"id":5,"name":null},{"id":6,"name":null}]
```

The same statement in autocommit leaves both tables unchanged. Wrapped in `savepoint s1 … release s1` inside a transaction it leaves the two anchor rows, as above.

Decomposition delete (continuing; `create table child (cid integer primary key, rid integer references t_id(rowId)); insert into child values (1, 1);`):

```sql
begin;
delete from appx.t where id = 1;
-- error: CHECK constraint failed: _fk_child_rid
commit;
select * from t_name order by rowId;
-- observed: [{"rowId":2,"value":"b"}]      (row 1's name is gone; its anchor row is still there)
select * from appx.t order by id;
-- observed: [{"id":1,"name":null},{"id":2,"name":"b"}]
```

Decomposition update (a fresh database; logical-tuple key, two mandatory members):

```sql
create table T_core (id integer primary key, a integer check (a < 100)) with tags (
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
declare logical schema x { table T { id integer primary key, a integer, b integer } }
apply schema x;
insert into x.T values (1, 10, 100);

begin;
update x.T set a = 500, b = 999 where id = 1;
-- error: CHECK constraint failed: _check_a (a < 100)
commit;
select * from T_core;   -- observed: [{"id":1,"a":10}]
select * from T_b;      -- observed: [{"id":1,"b":999}]
```

Plain join view, no lens:

```sql
create table Core (id integer primary key, name text null);
create table Contact (id integer primary key references Core(id), mail text null check (mail like '%@%'));
create view V as select c.id, c.name, k.mail as email from Core c join Contact k on c.id = k.id;
begin;
insert into V values (1, 'a', 'nope');
-- error: CHECK constraint failed: _check_mail (mail like '%@%')
commit;
select * from Core;      -- observed: [{"id":1,"name":"a"}]
select * from Contact;   -- observed: []
```

Join view update of both sides (a fresh database; `Contact` declared without the foreign key):

```sql
create table Core (id integer primary key, name text null);
create table Contact (id integer primary key, mail text null check (mail like '%@%'));
create view V as select c.id, c.name, k.mail as email from Core c join Contact k on c.id = k.id;
insert into Core values (1, 'a');
insert into Contact values (1, 'a@b');
begin;
update V set name = 'changed', email = 'nope' where id = 1;
-- error: CHECK constraint failed: _check_mail (mail like '%@%')
commit;
select * from Core;      -- observed: [{"id":1,"name":"changed"}]
select * from Contact;   -- observed: [{"id":1,"mail":"a@b"}]
```

## Root cause

`packages/quereus/src/runtime/emit/view-mutation.ts`, `emitViewMutation` (l.81). `run` (l.236) materializes the identity captures and calls `runBody` (l.285), whose every branch calls `drainBaseOps` (l.143) or its inline equivalent (l.308-311). `drainBaseOps` awaits each base op's sub-program in list order and does nothing else. The file contains no savepoint call. The base ops are `DmlExecutorNode` programs, each of which opens and releases its own `__stmt_atomic_N` savepoint in `runWithStatementSavepoints` (`runtime/emit/dml-executor.ts` l.1053-1119), so a completed op's writes are already released when the next op starts.

The transaction layer is not at fault: `Database._executeSingleStatement` (`core/database.ts` l.1125) ensures a transaction for a writing statement and `_finalizeImplicitTransaction` (l.1087) rolls an implicit one back on error, which is why autocommit is atomic.

## Settled design

Open one savepoint around the whole fan-out in `emitViewMutation` when, and only when, the node has more than one base op.

- In `view-mutation.ts` add a module-scope counter and a small helper, for example `runInFanOutSavepoint(rctx, body)`: create `__vm_atomic_<n>` with `rctx.db._createSavepointBroadcast(name)`, await the body, release with `_releaseSavepointBroadcast(name)`; on any throw call `_rollbackAndReleaseSavepointBroadcast(name)` and rethrow the same error. This is the shape `refreshMaintainedTable` uses (`runtime/emit/materialized-view.ts` l.198-211) and the broadcast helpers are the ones the executor uses, so per-connection savepoint stacks stay aligned (`docs/runtime-dml.md` l.94-100).
- `run` becomes: `if (baseOpCount <= 1) return runUnwrapped(rctx, args)` else `return runInFanOutSavepoint(rctx, () => runUnwrapped(rctx, args))`, where `runUnwrapped` is today's `run` body. The savepoint therefore covers the identity captures, the envelope materialization, every base op and the post-mutation RETURNING re-query. Every branch of `runBody` returns either `null` or an iterable over an already collected array (`arrayIterable(rows)`), so no row is produced lazily after the savepoint is released.
- Roll back on every error, including `FailConflictError` and `RollbackConflictError`. The error object is rethrown unchanged, so what the statement runner does with it is unchanged: for `or fail` the implicit transaction still commits (it now contains nothing from the statement), for `or rollback` the whole transaction is still rolled back.
- No `_ensureTransaction()` call: the executor opens its savepoint in the same statement without one, so the precondition already holds on every path that reaches a base op. The prototype called it defensively and it made no difference.

This wrapper was prototyped during research without touching the tree: a throwaway spec re-registered the emitter for `PlanNodeType.ViewMutation` with one that calls the real `emitViewMutation` and, when `plan.baseOps.length > 1`, replaces the returned instruction's `run` with:

```ts
const run = async (rctx, ...args) => {
	const name = `__vm_atomic_${counter++}`;
	await rctx.db._createSavepointBroadcast(name);
	try {
		const result = await inner(rctx, ...args);
		await rctx.db._releaseSavepointBroadcast(name);
		return result;
	} catch (e) {
		await rctx.db._rollbackAndReleaseSavepointBroadcast(name);
		throw e;
	}
};
```

(The prototype also called `rctx.db._ensureTransaction()` first; see the last bullet above.) Observed with the wrapper, on the shapes of the reproduction section: the decomposition insert above inside `begin … commit` leaves nothing of the failed statement while an insert before it and one after it in the same transaction are kept (`t_id` = rows for 1, 2, 7, 8; `t_name` = a, b, seven, eight); the same inside a user savepoint; autocommit failure then success works; the delete fan-out leaves `t_name` row 1 in place; the join-view insert and both-sides update leave `Core` unchanged and a later insert in the same transaction commits; `insert or rollback` inside a transaction still rolls the transaction back; a commit-time lens check queued by a rolled-back fan-out does not fire at commit (the savepoint layer also unwinds the deferred-constraint queue).

Rejected alternatives:

- A savepoint in the statement runner around every writing statement. It would also cover the sibling case noted below (`bug-data-modifying-cte-survives-failed-main-statement-in-transaction`), but it adds a savepoint to every single-table write, which already has one, and it would have to special-case `or fail` (whose contract on a single table is that earlier rows stay) and statements whose rows are pulled lazily after the runner returns.
- Wrapping every `ViewMutationNode`, including single-op ones. A single-source view write is one executor whose own savepoint already gives statement atomicity, and wrapping it would change `insert or fail` through a single-source view from "earlier rows stay" (pinned by `93.3-view-mutation-or-clause.sqllogic`) to "nothing stays".
- Opening the savepoint inside `drainBaseOps`. The RETURNING branch at l.306-312 drains the ops inline, and the envelope row checks run before any op; one wrap at `run` covers all of it with one code path.

## Edge cases & interactions

- `or fail` through a multi-op fan-out: today the first op keeps its earlier rows and later ops never run (join view: `bug-join-view-insert-or-ignore-keeps-half-a-row`; decomposition: `insert or fail into appx.t values (5,'five'),(1,'dup'),(6,'six')` leaves anchor row 5 with no name, in autocommit and in a transaction — run during research). With the savepoint the statement keeps none of its rows and still raises the same error. That is a behaviour change for join views, and it is the sound one: a kept half row is worse than no row. Verified with the prototype for the decomposition statement just quoted, in autocommit and inside `begin … commit`: both member tables were left unchanged. The join-view `or fail` case was not run with the prototype; it follows from the same wrap. The decomposition case is then refused outright by the dependent ticket.
- `or rollback`: verified by the prototype; the inner rollback-and-release happens first, then the runner rolls the transaction back.
- Single base op (single-source view, a decomposition insert that plans only the anchor op, a one-sided join update): not wrapped, behaviour and cost unchanged. Verified by reading: `baseOpCount` is `plan.baseOps.length` (l.83).
- Nesting: a fan-out reached from inside another statement (a referenced data-modifying CTE, a trigger-like cascade) opens a nested savepoint with a unique name from the module counter; the executor's own nested `__stmt_atomic_N` savepoints inside each op are unaffected. Verified by the prototype only for the plain nesting inside a user savepoint.
- Deferred constraints and maintenance queued by an op that is later rolled back: unwound with the savepoint layer (`core/database-transaction.ts` savepoint layers, l.1035-1147). Verified by the prototype for a commit-time lens key check.
- Store and isolation modules: the broadcast helpers are the same ones every executor statement already uses against those modules, so no module-specific work is expected. Not run against the store here; `yarn test:store` over the new sqllogic file is the check.
- Open tickets touching `emitViewMutation`: backlog `0-returning-mutation-effect` … `4-view-returning-set-op-writes` (RETURNING through fan-outs — their result collection must stay inside the savepoint, which the wrap at `run` gives for free). `bug-decomposition-write-skips-whole-row-table-checks` (which also resolves `bug-decomposition-write-skips-whole-row-table-maintenance`) does not touch `emitViewMutation`: a table whose module names a whole-row relation is written as one ordinary table and never fans out. None contradicts this design.
- Sibling, not fixed here: a statement whose `with` clause holds a data-modifying CTE that the main statement does not reference (`with m as (insert into a values (1) returning id) insert into b values (5)`) plans a `SequenceNode`; inside `begin … commit`, when the main insert fails, table `a` keeps its row (run during research). `emitSequence` (`runtime/emit/sequence.ts`) returns the main statement's rows undrained, so it needs a different fix. Tracked as backlog `bug-data-modifying-cte-survives-failed-main-statement-in-transaction`.

## Tests

New file `packages/quereus/test/logic/93.7-view-mutation-statement-atomicity.sqllogic` (lowercase SQL, `pragma nondeterministic_schema = true;` at the top for the surrogate default). Each case seeds, opens a transaction, writes one row that must survive, runs the failing fan-out (`-- error:` with the constraint text), writes one more surviving row, commits, and selects every base table.

- `decomposition insert, later member fails`: the first reproduction. Expected after commit: `t_id` holds only the seeded and the two surviving rows; `t_name` likewise; no row for 5 or 6.
- `decomposition insert inside a user savepoint`: same statement between `savepoint s1` and `release s1`. Expected: as above.
- `decomposition delete, anchor delete fails`: the `child` reproduction. Expected: `t_name` still holds row 1.
- `decomposition update, anchor update fails`: the `T_core` / `T_b` shape above. Expected: `T_b` row 1 unchanged.
- `join view insert, second side fails`: expected `Core` holds no row for the failed statement.
- `join view update of both sides, second op fails`: expected `Core` row unchanged.
- `join view insert or fail keeps nothing`: `insert or fail into V values (2, 'b', 'b@c'), (3, 'c', 'nope')` in autocommit. Expected: error, and neither `Core` nor `Contact` holds row 2 or 3.
- `or rollback through a fan-out rolls the transaction back`: expected the row written earlier in the transaction is gone too.

No new spec file: every case is expressible in sqllogic. `93.3-view-mutation-or-clause.sqllogic` must pass unchanged (single-op views).

## Docs to update

- `docs/runtime-dml.md` § Statement-Level Atomicity: add a paragraph — a view write that plans more than one base op runs them under one `__vm_atomic_N` savepoint opened by `emitViewMutation`; any error, including an `or fail` conflict, rolls the whole fan-out back; a single-op view write relies on its executor's savepoint alone.
- `docs/view-updateability.md` l.85 and l.195: keep "executes atomically" and say how; in the conflict-resolution bullet state that `or fail` through a multi-op write keeps no rows.
- `docs/vu-operators.md` l.80: same one-clause clarification.

## TODO

- Add the module-scope counter and the savepoint helper to `packages/quereus/src/runtime/emit/view-mutation.ts`; split `run` so the wrap applies only when `baseOpCount > 1`.
- Add `packages/quereus/test/logic/93.7-view-mutation-statement-atomicity.sqllogic` with the cases above; confirm each fails before the change and passes after.
- Update the three docs.
- Amend backlog `bug-join-view-insert-or-ignore-keeps-half-a-row` in the same commit: its `or fail` arm changes (no half row is kept; the statement keeps nothing), its "Expected" for `or fail` ("earlier rows keep their changes") no longer matches what a multi-side insert does, and the correction note about `insert` / `or abort` inside a transaction can be dropped because it is then fixed.
- `yarn build`
- `yarn lint`
- `yarn test`
- `yarn test:store` — this ticket changes savepoint use on a path the store module also serves, so the store run is warranted here; the point is the new sqllogic file.
