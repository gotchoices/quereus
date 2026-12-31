# Runtime DML Execution

> **Stability: Internal** — see [Stability Tiers](stability.md#tiers).

What the DML executor (`runtime/emit/dml-executor.ts`) does around each row of an `INSERT`,
`UPDATE` or `DELETE`: statement-level atomicity and its savepoint modes, the read/write
separation that avoids the physical Halloween hazard, the per-row post-write pipeline, and
batched parent-side RESTRICT and foreign-key actions. The flat OLD/NEW row these sections refer to is defined in
[Mutation Operations](runtime.md#mutation-operations-always-present-oldnew-model). A satellite of
[Quereus Runtime](runtime.md).

## Statement-Level Atomicity

Unless a violation resolves to FAIL, a multi-row `INSERT`/`UPDATE`/`DELETE` is
atomic at the statement level: either all of its row effects apply or none do,
mirroring SQLite's implicit-savepoint-per-statement semantics. In autocommit this is masked because
`_finalizeImplicitTransaction` rolls back the whole implicit transaction on
error; inside an explicit `begin … rollback` the guarantee comes from a
statement-scope savepoint instead.

All three DML generators route through one shared higher-order async generator,
`runWithStatementSavepoints` (`runtime/emit/dml-executor.ts`), which owns the
savepoint lifecycle and calls back a per-row `processRow` closure for the
operation-specific body. It runs in one of three modes (`DmlSavepointMode`):

- **`statement`** (ABORT default / IGNORE / REPLACE / ROLLBACK): a single
  statement-scope savepoint (`__stmt_atomic_N`) is opened before the row loop,
  released after it completes (or the consumer stops reading — see below), and
  rolled-back-and-released on **any** throw
  escaping the loop — whether from the source iterator (a `ConstraintCheckNode`
  above the executor raising NOT NULL / CHECK / parent-side FK RESTRICT before a
  row is yielded) or from `processRow` (a vtab-returned constraint, or the
  runtime RESTRICT pre-check). This is what reverts rows 1..N-1 when row N fails.
- **`row`** (`or fail`): deliberately *skips* the statement wrap (FAIL keeps prior
  rows) and instead opens a per-row savepoint (`__or_fail_N`), released on success
  and rolled back on throw, so only the failing row's partial work (including a
  row-time MV backing write that landed before a later maintenance throw) is
  undone. Under a [work limit](runtime-work-limit.md) it opens the statement
  savepoint as well, and passing the limit rolls that back: FAIL is about constraint
  violations, and kept rows would still owe their deferred MV maintenance, which a
  spent limit cannot pay for.
- **`statementAndRow`** (no `or` clause, and the table declares `on conflict fail`
  on any constraint): opens both, because another constraint on the table may
  resolve to ABORT and which action applies is only known when a row fails. A
  `FailConflictError` keeps the earlier rows: the per-row savepoint has undone the
  failing row, and the statement savepoint is released rather than rolled back. Any
  other error rolls the statement savepoint back. A NOT NULL or CHECK violation
  raised by the source iterator arrives with no per-row savepoint open, but that row
  has written nothing. A statement with an `or` clause overrides the declared action,
  so it uses one of the other two modes.

An UPDATE or DELETE on a module without per-scan snapshot isolation drains its source
before writing (see the read/write separation section below), so in
`statementAndRow` mode an error during that drain is held back: the rows read before
it are applied first, then it is raised from the loop. Every failure therefore takes
effect at its own row's position, as it does when streaming, and the rows a declared
FAIL keeps exist on every module.

A row undone by a FAIL must leave nothing for later checks to find. The source queues
a row's deferred checks as the row is pulled, before its savepoint opens, so in
`statementAndRow` mode `RowScopedDeferredChecks` sets them aside and queues them once
the savepoint is open; otherwise COMMIT would evaluate a check for a row that was never
written. A row adds its keys to the batched RESTRICT probe and the batched FK actions only
after it completes, so the probe does not report, and the actions do not rewrite, children of
a parent key the row failed to move.

At the **end-of-statement boundary** — after the row loop completes and **before**
any statement savepoint releases — the generator runs the batched RESTRICT probe
(see [Batched RESTRICT](#batched-restrict)), then the batched FK actions (see [Batched FK
actions](#batched-fk-actions)), then drains its per-statement deferred
materialized-view work (the residual key batch and the full-rebuild set) via
`Database._flushDeferredMaintenance`. The `'inverse-projection'` arm applies per row
inside `processRow`; each source row that touched a deferred MV recorded its keys or
marked it dirty, and the flush maintains each such MV once.
Inside the statement savepoint, a failed flush rolls the whole statement back, and
a statement that aborts mid-loop never reaches the flush (so a dirtied-then-aborted
MV leaves its backing untouched). FAIL mode still runs the flush after the loop, but
having no statement savepoint (unless there is a work limit), a flush failure there does
not unwind the already-applied rows — consistent with FAIL's keep-prior-rows semantics. When a FAIL
stops the loop, `row` and `statementAndRow` both run the flush before raising the
error, so an MV does not lag the surviving rows. `statementAndRow` still has its
statement savepoint at that point, so a flush failure there rolls the whole statement
back and supersedes the FAIL. See `docs/incremental-maintenance.md` § end-of-statement
flush.

**An abandoned statement keeps the rows it processed.** When the consumer of a
`… returning` statement stops reading (a `for await` that `break`s calls the
generator's `return()`), every row yielded so far is complete: `processRow` has
returned and its per-row savepoint, if any, is released. The generator then runs the
same end-of-statement work over those rows — RESTRICT probe, FK actions, deferred
maintenance, statement savepoint release — before it finishes. If that work fails, the statement
savepoint rolls back and the error surfaces from `return()`, so the consumer's `break`
raises it and an autocommit statement's implicit transaction rolls back. Without this,
the implicit transaction would commit rows that skipped their RESTRICT probe or their
cascades and leave deferred materialized views lagging their sources.

The savepoint helpers used are always the broadcast variants
(`_createSavepointBroadcast` / `_releaseSavepointBroadcast` /
`_rollbackAndReleaseSavepointBroadcast`) so per-connection savepoint stacks stay
in lockstep with the `TransactionManager`'s stack. This covers the row-time MV
backing connection, which registers lazily on the first maintenance call:
`Database.registerConnection` replays the active savepoint depth (already including
the statement savepoint) onto it, so the backing write participates in the same
rollback/release.

**A view write that fans out over several base tables** gets a second savepoint, one
layer up. A write through a view can plan more than one base operation: an insert,
update or delete through a logical table backed by a decomposition (one operation per
member), an insert through a join view (one per side), an update of both sides, a
multi-side delete. Each base operation is an ordinary DML executor with its own
`__stmt_atomic_N` savepoint, so each is atomic on its own, but nothing spans them: when
operation N raises, operations 1..N-1 have already released and their rows stay written.
So `emitViewMutation` (`runtime/emit/view-mutation.ts`) opens one `__vm_atomic_N`
savepoint around the whole fan-out whenever the node has more than one base operation.
It covers everything that node does — the up-front identity captures, the
shared-surrogate envelope materialization and its per-row logical CHECKs, every base
operation in order, and the post-mutation `returning` re-query — and any error rolls it
back and is rethrown unchanged, so what the statement runner then does with the error is
unaffected.

That includes a `FailConflictError`: **`or fail` through a multi-operation view write
keeps no rows**, unlike `or fail` on a single table. The fan-out runs **op-major**, not
row-major: base operation 1 writes every row before operation 2 starts, so when operation
2 rejects row N, operation 1 has already written rows 1..N and no prefix of logical rows
is complete. `or fail`'s "keep the rows before the violating one" has no referent here, so
the statement keeps nothing rather than a set of half rows. `or rollback` still rolls the
whole transaction back, after this inner rollback-and-release.

A view write with exactly **one** base operation is deliberately left unwrapped: that
operation's own statement savepoint already makes the statement atomic, and wrapping it
would change `insert or fail` through a single-source view from "earlier rows stay" to
"nothing stays". Pinned by `test/logic/93.7-view-mutation-statement-atomicity.sqllogic`
(the fan-out) and `test/logic/93.3-view-mutation-or-clause.sqllogic` (the single-source
`or` clauses, unchanged).

## DML executor: read/write phase separation (physical Halloween)

A predicate `DELETE`/`UPDATE` reads its target table (the source scan) and writes
it (the per-row `vtab.update()`). Streaming those two phases on one live cursor —
pull a source row, apply its mutation inline, pull the next — is the classic
**physical Halloween hazard**: the write mutates the very structure the scan
cursor is still walking. A backing store whose scan cursor caches a path into a
shared b-tree has that path invalidated by the first write and the next
`cursor.next()` throws (e.g. `Path is invalid due to mutation of the tree`).

Whether streaming is safe is a **module property**, so it is gated on a module
capability flag, `VirtualTableModule.scanSnapshotIsolation` (default **false**):

- **Snapshot-isolated (`true`)** — a `query()` iterator sees a stable snapshot
  even if `update()` mutates the same table mid-scan. The memory module qualifies
  (it captures an immutable layer at `query()` entry and writes a fresh child
  layer), so `runUpdate`/`runDelete` **stream** the source, paying no buffering
  cost. This is the common path. The flag covers only scans already open; see
  [Scans opened after the first write](#scans-opened-after-the-first-write).
- **Not snapshot-isolated (default)** — `runUpdate`/`runDelete` fully **drain**
  the source match set into an array (`drainBeforeWriting`), closing the scan cursor,
  **before** applying any write. The read phase now precedes the write phase in
  full, matching SQLite's "figure out which rows to change, then change them". The
  drain runs on the row loop's first pull, inside the statement savepoint, because
  reading a row queues its deferred checks and those must roll back with the statement.

The false default is correctness-first: any durable / third-party store is correct
out of the box (it buffers) and opts into streaming only once it can prove per-scan
snapshot isolation. Buffering costs O(match-set) memory for such a store (a
`DELETE big WHERE rare` matching millions materializes them all) — the accepted
price of correctness, since such a store cannot safely stream-delete anyway. The
drain feeds the same `runWithStatementSavepoints` loop, so savepoint / FAIL-mode /
RETURNING semantics are unchanged (RETURNING still streams per row after the
drain). An FK cascade issues its own child `DELETE`/`UPDATE` through a fresh
executor call, which makes its own drain-or-stream decision from the *child*
module's flag.

**Boundary — INSERT-source Halloween is out of scope here.** An
`INSERT … SELECT` reading the same table it inserts into is a *different* Halloween
shape (the insert node, `runInsert`), not addressed by this read/write split; it
relies on the memory savepoint snapshot plus the existing CTE/Halloween machinery.

### Scans opened after the first write

The condition and the new values of an `UPDATE` or `DELETE` are computed from the data as it was before the statement. Earlier statements of the same transaction stay visible. `scanSnapshotIsolation` does not give this on its own: a correlated subquery, or a join input that is reopened per outer row, opens a **new** scan, and a new scan sees what the transaction has written so far, this statement's rows included.

So `emitUpdate` and `emitDelete` wrap their `run` in `separateReadPhase` (`runtime/emit/dml-read-phase.ts`). It walks the plan below the node, assignment values included, and computes every row before passing on the first when the plan holds either:

- **a second table reference**, to any table. The statement also writes the materialized views over its target and, through foreign keys, child tables, and the optimizer may answer a subquery on the target from such a view;
- **a relational node with two or more relational inputs**, because the target may be the input that is reopened.

A plain condition on the target has neither and still streams. A statement that reads ahead holds its matching rows in memory.

The buffer sits **below the constraint checks**, which keep running one row at a time between the writes: a self-referencing `on delete restrict` has to see that the statement already deleted a row's children. An error while reading row N is held back until the rows before it were passed on, so it takes effect at its own row, as when streaming; a declared `on conflict fail` depends on this. The executor's own drain for modules without the flag is separate and unchanged, so such a statement buffers the same row arrays twice.

These reads are **not** covered and can still see rows the statement has written:

- a correlated subquery on the target in the source of an `insert into t select … from t`. An insert never reads ahead, on any module, and its column defaults may depend on running row by row (`mutation_ordinal()`). One kind of row is read before it is written: under `or ignore`, `or fail` or `or rollback`, a row whose parent is missing from its own table is held until the source has ended (`admitWithRetry` in `runtime/emit/constraint-check.ts`; [SQL DML § Conflict Resolution](sql-dml.md#conflict-resolution-or-clause));
- a subquery on the target in the `set` or `where` of `on conflict do update`;
- a subquery in `returning`;
- a function that reads tables through a statement of its own, since those reads are not in the plan.

## Per-row post-write pipeline and internal evictions

After each successful `vtab.update()`, the executor's `processRow` body runs one
**post-write pipeline** for the row: change-tracking (`_recordInsert` /
`_recordUpdate` / `_recordDelete`, consumed by `Database.watch` / change-scope and
the `DeltaExecutor`), row-time materialized-view backing maintenance
(`maintainRowTimeStructures`), foreign-key `ON DELETE` / `ON UPDATE` actions
(`executeForeignKeyActions`), and — for modules without native event support — a
data-change auto-event. This pipeline has exactly one home; substrates do not drive
any of it themselves.

The FK actions are the one step that may leave the row: when the statement batches them
([Batched FK actions](#batched-fk-actions)), the row only adds its parent keys to the batch,
and the child statements run once the statement's own rows are done. The order of observable
effects is then: every parent row's change tracking, row-time MV maintenance and auto-event,
in row order; then, key by key, the child statements, each with its own pipeline for the child
rows. A parent row's own maintenance still runs before any cascade touches its children, as it
does per row, so a view joining parent and child sees the same deltas either way; only the
child rows' tracking, events and maintenance move from between the parent rows to after them.
Per row the cascade ran before the parent's own auto-event, so a listener used to see the
child events first; batched, it sees every parent event first.

**Raw flows down, stored flows back up.** Coercion to the declared logical type
happens *inside* `vtab.update()` (`coerceRowToSchema` in the memory manager and the
store table; the overlay's own coercion in the isolation layer), so the row the
executor hands **down** still carries the statement's un-converted input — a `json`
column's `'{"a":2}'` is TEXT there, an `integer`-affinity column's `'7'` still a
string — while a subsequent `select` reads back the coerced one. Every post-write
consumer must therefore see the **stored** row, reported as `UpdateResult.row`: the
executor recovers it via `storedRowOrRaw` and feeds it to change-tracking, row-time
MV maintenance, the FK cascade, the changed-column comparison, the auto-event, and
the row yielded downstream to `RETURNING` (`withStoredNewSection` swaps the NEW half
of the flat OLD/NEW row). Nothing is coerced *before* the write, so the row is
coerced exactly once and non-idempotent parses are never re-entered.

`UpdateResult.row` carries two signals, and all four arms read the first. Its
**presence** means a row really was written or removed; every arm short-circuits and
returns nothing downstream when it is absent, which is how a key-not-found
UPDATE/DELETE and a module-resolved IGNORE conflict are reported. Its **contents**
are the stored row, read only by INSERT/UPDATE: `storedRowOrRaw` falls back to the
raw row when the reported row's width is not the table's column count, covering a
minimal test/sample module that echoes its input (raw *is* stored for one that never
coerces). DELETE reads only the presence — its OLD image comes from the source scan
and is already a stored row, and the isolation layer returns a synthetic PK-only
placeholder there. See `bug-dml-downstream-uses-uncoerced-row`.

A REPLACE conflict resolved inside `vtab.update()` can delete rows the executor
never asked it to touch. Two channels on the `ok` `UpdateResult` report them so the
pipeline still runs uniformly (`internal-eviction-reporting`):

- **`replacedRow`** — the row displaced at the *same PK* by a PK-collision REPLACE,
  modeled as an update-in-place of that PK slot (FK fired as a delete of the old
  image).
- **`evictedRows`** — rows at *other PKs* removed because REPLACE resolved a non-PK
  UNIQUE conflict for this same call. The executor runs the **full delete pipeline**
  for each (a shared `processEvictions` helper: `_recordDelete` +
  `maintainRowTimeStructures({op:'delete'})` + `executeForeignKeyActions('delete')` +
  a delete auto-event), fired **before** the writing row's own bookkeeping so the
  evict-then-write order the substrate journaled is preserved. This is what makes a
  secondary-UNIQUE REPLACE eviction fire FK cascades, change subscriptions, events,
  and covering-MV backing maintenance — uniformly across the memory, store, and
  isolation substrates, none of which re-drive the pipeline themselves.

The two channels co-occur: a PK-collision REPLACE does not exempt the write from the
table's other UNIQUE constraints. Each substrate still checks every secondary UNIQUE
under its own action (statement OR > constraint default > ABORT) — so
`insert or replace` into `(id pk, v unique)` can displace the row at its PK
(`replacedRow`) *and* evict another row holding the same `v` (`evictedRows`), while a
PK-level `on conflict replace` with a plain `unique` column fails with the UNIQUE error,
as in SQLite.

`processEvictions` enforces FK `RESTRICT` / `NO ACTION` for the eviction's would-be
delete alongside the FK *actions* (`CASCADE` / `SET NULL` / `SET DEFAULT`). The substrate
has already physically removed the evicted row inside `vtab.update()`, so there is no
pre-mutation point at which to block; instead the helper runs the transitive RESTRICT scan
(`assertTransitiveRestrictsForParentMutation`) **post-eviction** — the child rows the scan
keys off remain, so `select 1 from child where fk = ?` still answers correctly — and throws
on a violation. `runWithStatementSavepoints` then rolls back the statement-scope savepoint
(`__stmt_atomic_N`, opened before the row loop), unwinding both the substrate's eviction and
the writing row. (Evictions only occur under REPLACE resolution, which an `or fail`
statement never has, so the statement savepoint is always open, and the RESTRICT error is
never a `FailConflictError`.) The surfaced error is the
`FOREIGN KEY constraint failed: DELETE on '<parent>' violates RESTRICT from '<child>'`
form — not the plan-time `CHECK constraint failed: _fk_...` form — since the plan-time
parent-side FK check is absent for internal evictions. Enforced on the key-based memory,
direct-store, and isolation-wrapped substrates. Rowid-chained backends (lamina) are out of
scope: the transitive recursion reads children at call time and, post-eviction, the parent
value is gone, so a deeper cascade may not resolve — mirroring the documented SET-DEFAULT
recursion gap.

**Internal statement cache.** The per-row FK/DDL enforcement statements — the RESTRICT
existence probe (`assertNoRestrictedChildrenForParentMutation` and its lens dual), the
transitive cascade pre-walk child scan (only when a RESTRICT key is reachable; see
[Batched RESTRICT](#batched-restrict)), the cascade DML (`executeSingleFKAction`'s and
`issueLensFkAction`'s `DELETE`/`UPDATE`, and the batched actions' chunked form), and the drop-referencing check
(`SchemaManager.assertNoReferencingChildrenForDrop`) — run through a per-`Database` LRU pool
of compiled statements keyed by exact SQL text (`InternalStatementCache`) rather than a fresh
`prepare`/`finalize` per affected row (the engine has no plan cache, so each fresh prepare
pays a full parse + plan + emit). Each fixed shape compiles once and rebinds; a bulk cascade
over N parents runs a couple of compiles, not 2N. Correctness rides existing `Statement`
behavior: the compiled statement subscribes to schema-change notifications and lazily
recompiles across intervening DDL, and a cascade re-entering with the same SQL text while
that statement is mid-iteration falls back to a fresh one-shot statement (the busy-guard)
rather than sharing a live cursor. Internal probes are prepared type-agnostically, so a
loose-affinity FK column binding an integer key on one row and a text key on another under
one SQL shape is neither rejected nor served a first-use-frozen plan. Deliberately internal —
not a public statement-cache feature. The batched RESTRICT flush is a handful of compiles per
statement, not per row, so it stays on the plain `prepare` path. The batched actions use the
cache because their statements run once per statement: a workload of single-row DELETEs would
otherwise compile a child statement per DELETE. Their key lists are padded to a power of two
(1, 2, 4, …, 512 keys), so each key has at most ten shapes and a run of single-row statements
rebinds one compiled statement, as the per-row action did.

## Batched RESTRICT

Parent-side RESTRICT enforcement normally costs **two** probes per mutated parent row per
inbound FK: the plan-time synthesized `NOT EXISTS(select 1 from child where fk = OLD.pk)`
constraint (compiled once, evaluated per row by `ConstraintCheckNode`) and the runtime
transitive pre-walk (`assertTransitiveRestrictsForParentMutation` inside
`processDeleteRow` / `processUpdateRow`). On a high-latency store each probe is a storage
round-trip, so a bulk parent DELETE costs O(rows × FKs) round-trips even when nothing
references the deleted keys.

For statement shapes where it is provably equivalent, both per-row probes are replaced by
**one chunked probe per inbound FK at the end-of-statement boundary**. The shared
batchability gate, `getBatchableRestrictFks` (`planner/building/foreign-key-builder.ts`),
is consulted by both the plan builders (`buildDeleteStmt` / `buildUpdateStmt` skip the
per-row `NOT EXISTS` checks) and the DML executor (`runDelete` / `runUpdate` skip the
per-row pre-walk), so the two sides cannot disagree. A DELETE/UPDATE batches iff it is
not lens-routed, its effective conflict resolution is default/ABORT or ROLLBACK, and
**every** inbound FK is a non-self-referential `restrict` for the op:

- **FAIL / IGNORE / REPLACE** have per-row keep/skip semantics a statement-end check
  cannot honor (`or fail` keeps prior rows; the gate excludes it, so the flush always
  runs under the statement-scope savepoint). The gate reads only the statement's `or`
  clause, so a table that declares `on conflict fail` still batches: its `statementAndRow`
  mode has the statement savepoint, and the flush also runs when a declared FAIL stops the
  row loop, so the rows that FAIL would keep cannot skip the probe. A violation found there
  is an ABORT, which undoes those rows.
- **Any cascading / set-null / set-default inbound FK** forces the per-row transitive
  pre-walk: a cascade could delete a RESTRICT child's rows, so the probe cannot be a plain
  key check on the parent's direct children. When the statement batches its actions too
  ([Batched FK actions](#batched-fk-actions)), each row's pre-walk runs before any cascade of
  the statement, so it may see rows an earlier row's cascade would remove by the end.
  Batching the pre-walk itself is parked as `feat-fk-batched-transitive-restrict-prewalk`.
  The pre-walk reads nothing, though, when the schema
  shows no `restrict` key (or `no action`, which parses to it) reachable from the written
  table through the propagating keys: `restrictReachable` (`schema/fk-propagation.ts`)
  walks the graph of `(table, operation)` pairs — `on delete cascade` carries a delete to
  the child, every other propagating action an update — and the pre-walk returns at entry
  when it answers false, and skips each propagating key whose child branch reaches no
  `restrict`. The walk over-reports on purpose (it ignores the UPDATE unchanged-column
  short-circuit and follows `set default`, where the pre-walk stops), so it can only leave
  a pre-walk running, never skip a needed one. Basis-direct writes only: a lens-routed
  write adds logical RESTRICT checks the basis graph does not see, so it always runs the
  full pre-walk. The answer is memoized per `schema.table|operation` on `SchemaManager`
  and reset together with the reverse FK index (`invalidateReverseFkIndex`), on every
  catalog change that can add, drop or retarget a key.
- **A self-referential FK**'s check outcome depends on which rows of the same table the
  statement has already deleted, so it stays per-row.

The gate takes the `Database`, not a bare `SchemaManager`, because it answers two questions
that must not be split across callers: it reports "not batchable" whenever `pragma
foreign_keys` is off (nothing is enforced on either route, so the executor builds no batch),
and it **raises** on an inbound FK whose child column count does not match the parent key it
references (see [Constraints § 7.6 FOREIGN KEY](sql-constraints.md#76-foreign-key-constraint)) — the
batch is that FK's only enforcement on this route, so skipping it would leave the key
unenforced here alone. The executor calls the gate on every DELETE/UPDATE and has no other
pragma check in front of it.

During the row loop the executor accumulates each affected row's OLD referenced-key tuple
into per-execution, per-FK state (`createParentRestrictBatch` /
`accumulateFkBatchKeys`, `runtime/fk-statement-batch.ts`) — deduplicated on an
injective serialization, skipping tuples containing NULL (MATCH SIMPLE) and UPDATE rows
that change no referenced column. "Change" means the value the column will actually
**store** differs, not that the UPDATE text differs: both rows arrive in stored form (the DML
emitters convert NEW to the declared column types before the pre-checks run), so rewriting a
key as an equivalent-but-differently-spelled value (`1` as the text `'1'`, a JSON object with
reordered keys) is not a change. Value identity is widened only by the key's own collation —
the one resolved over the child and parent column ([Constraints § 7.6 FOREIGN
KEY](sql-constraints.md#76-foreign-key-constraint), *Collation*): under a NOCASE key a
case-only re-key is not a change, since every child that matched the old key still matches.
The same test (`referencedKeyValueChanged`) backs the per-row pre-walk, the cascade actions,
the lens pre-check and the plan-time `NOT EXISTS` skip in `runtime/row-constraints.ts`, so
every enforcement site agrees. The state is per execution (never on the emit
closure), so a re-run prepared statement starts empty. `flushParentRestrictBatch` fires in
`runWithStatementSavepoints` after the row loop, **before** the batched FK actions and the
deferred-maintenance flush (fail fast — skip wasted MV work) and before the statement savepoint releases, probing
each FK's child table in ~500-key chunks (`fkcol in (?, …)`, or OR-of-conjunctions for a
composite FK — plain SQL `=`/`IN` against the child column, plus an explicit `collate` when
the key's collation differs from the child column's own, since a bound parameter carries
none — so the probe compares exactly as the per-row `NOT EXISTS` does). A composite FK's OR
seeks a child index on its columns as a list of key tuples on both bundled modules (unless a
column carries `collate`), but planning a 500-key OR costs about 200 ms on the memory module
and each chunk is prepared afresh, so a 1,000-key composite RESTRICT delete spends most of its
time planning (backlog `debt-fk-restrict-composite-probe-planning-cost`). A hit throws the same
`FOREIGN KEY constraint failed: DELETE on '<parent>' violates RESTRICT from '<child>'`
error and the statement savepoint unwinds every row — the same final state and error class
as a per-row abort. The REPLACE-eviction path (`processEvictions`) always stays per-row.

The one observable divergence: a consumer streaming `RETURNING` rows sees **all** rows
yielded before the violation aborts the statement, instead of only the rows preceding the
violating one — transient output before an error that voids the statement either way.
A consumer that stops reading early still gets the probe, over the rows processed before
it stopped (see [Statement-Level Atomicity](#statement-level-atomicity)).

## Batched FK actions

A parent `DELETE`/`UPDATE` normally runs each inbound `cascade` / `set null` / `set default`
key's child statement once per parent row (`executeForeignKeyActions`): a 500-row delete on a
table with six such keys issues 3,000 child statements. For the statement shapes the action
gate admits, each key's action instead runs **once per statement**, over every parent key the
statement removed or re-keyed. Code: `runtime/fk-statement-batch.ts`, wired in
`runtime/emit/dml-executor.ts` beside the RESTRICT batch.

**Statement-level semantics.** A batched statement first applies every row it matched, then
runs each key's action over the collected parent keys — the SQL standard's ordering, where
referential actions follow the statement's own row effects. The set of rows changed is the
same as per row, short of the ON UPDATE CASCADE overlap below; see [Constraints § 7.6 FOREIGN
KEY](sql-constraints.md#76-foreign-key-constraint) for what a user can observe.

**The gate**, `getBatchableFkActions`, is runtime-only: the plan builds nothing per row for
actions, so there is no plan side to agree with. It returns the propagating keys to batch,
an empty list when there are none, or `undefined` to keep **every** action of the statement on
the per-row path. All or nothing per statement, like the RESTRICT gate. It answers `undefined`
when:

- `pragma foreign_keys` is off;
- the write is lens-routed — the lens walker and the divergent-key suppression decide per row
  (a tripwire `NOTE:` at the gate covers batching the lens walker if bulk lens deletes show up
  as slow);
- the statement's conflict resolution is not default/ABORT/ROLLBACK (shared with the RESTRICT
  gate, `conflictAdmitsStatementEndFkWork`; an authored UPDATE or DELETE has no `or` clause, and
  the one lowered shape that supplies one — a decomposition UPDATE fan-out's forced ABORT, see
  [lens-default-mapper.md § UPDATE](lens-default-mapper.md#update) — admits batching exactly as
  the default does, so this guards future shapes);
- **UPDATE only**, the table declares `on conflict replace` on its primary key, a column or a
  UNIQUE constraint (`tableDeclaresReplaceConflict`): a REPLACE eviction runs its delete cascade
  per row immediately (`processEvictions`, the `replacedRow` arm), and two rows of one
  statement colliding could then interleave with the deferred update actions differently;
- **UPDATE only**, the propagating keys lead back to the table itself (`propagationReaches`,
  `schema/fk-propagation.ts`) — a self-referencing `on update set null`, or two tables
  referencing each other. A deferred action could rewrite a row the statement already wrote,
  where per row the statement's own write lands last. A self-referencing `on update cascade`
  stays per row for the same reason.

DELETE batches self-referencing and cyclic keys: a row the statement deleted is simply gone, so
no deferred action can contradict it. The gate resolves each key's referenced columns, so a
malformed key (column-count mismatch) raises even for a statement that matches no rows, as the
RESTRICT gate does.

**Collection.** The RESTRICT batch's accumulator (`accumulateFkBatchKeys`) serves both
batches: per key, OLD referenced-key tuples deduplicated by an injective serialization, tuples
containing NULL skipped (MATCH SIMPLE), and on UPDATE rows that change no referenced column
skipped. For an `on update cascade` key it also keeps, under each OLD tuple, the NEW tuple from
the row's stored NEW image (`FkKeyBatchEntry.newKeys`). The serialization is byte-exact, so two
old keys equal only under a looser foreign-key collation stay two entries, in row order; the
first parent row to contribute an OLD tuple supplies its NEW tuple. The executor accumulates
after the row's own bookkeeping, so a row a declared FAIL reverts leaves no key behind, and it
skips the row's per-row action call (`executeForeignKeyActionsAndLens`) — the gate guarantees
there are no lens actions and, for UPDATE, no evictions. The upsert `do update` arm, `processEvictions` and the `replacedRow`
arms keep their per-row calls, as do the parent-side actions materialized-view maintenance and
external-change ingestion fire.

**Flush.** `flushFkActionBatch` runs in `runWithStatementSavepoints` after the RESTRICT flush
and before the deferred-maintenance flush and the statement savepoint release — maintenance
last, so a full-rebuild view over parent and child rebuilds once, against the post-cascade
state. It re-checks `foreign_keys` (off: it marks the keys it skips unverified and stops — [module-capabilities.md § Constraint verification state](module-capabilities.md#constraint-verification-state)), then for each key with collected keys, in the order
`getReferencingForeignKeys` lists them, issues the statement the per-row action issues
(`fkChildWriteHead`: `DELETE FROM child`, `UPDATE child SET fk = NULL`, or `SET fk =
(<default>)`) with the per-row `where` replaced by the RESTRICT probe's batched one —
`<child operand> in (?, …)` for a one-column key, an OR of `(a = ? and b = ?)` for a composite
key, the operand carrying `collate` when the key's collation differs from the child column's
and each `?` spelled `cast(? as <parent type>)` when the two columns' types differ (a scalar
child of a JSON parent also casts the operand to `json`, so the object-valued key is not
rejected as a scalar comparand; `FkColumnMatch` in `runtime/fk-column-match.ts`; see sql-constraints.md § 7.6 *Column types*).
Keys go in chunks, each padded to a power of two by repeating its last key (see the internal
statement cache above), of a size `actionKeysPerStatement` picks per key. A one-column key's go
up to 512: the `in (…)` seeks on an index of the child column, including one where the child
column leads a composite index (one prefix group per key). A composite key's go up to 16. The
constraint extractor collapses its OR into one list of key tuples (`TUPLE_IN`, see
[module-authoring.md](module-authoring.md)), which a child index on the key columns seeks one key
at a time; an index on only a leading part of the key (`(a)` for a key `(a, b)`) seeks the keys'
leading values and re-checks the OR on every row it fetches; an unindexed child is scanned once
per chunk instead of once per key. The chunk stays small because a wide OR costs more where a
set does not: planning it (about 300 ms at 512 keys on the memory module, once per statement
shape) and that per-row re-check. Cascading 1,000 composite keys into a 40,000-row child took
152 ms at one key per statement and 111 ms at 16 with the child indexed on `(a, b)`, 155 and
138 ms with it indexed on `(a)` (LevelDB: 1,408 → 1,063 ms and 1,401 → 1,110 ms); at 512 keys
the `(a)` case took 3,099 ms. A composite key with a column whose match does not compare the
bare child column — it carries `collate`, or the type routing converts the child side
(`FkColumnMatch.comparesBareChildColumn`) — goes one key per statement: its OR does not
collapse, so a chunk would scan the child, while the per-key statement still seeks an index on
the key's bare leading columns. Every statement is wrapped in `withFkCascadeReentry`, with a
cancellation check between chunks and the statement's signal passed to the child statements.

**ON UPDATE CASCADE** maps each child from its own parent's old key to that parent's new key
(`flushCascadeUpdate`, statement text from `fkCascadeUpdateHead`, which the per-row action
shares). Quereus has no `update … from`, so the mapping is a CASE per child key column,
evaluated against the child row's old values, under the same batched `where`:

```sql
-- one-column key
update child set fk = case <fk op> when ? then ? when ? then ? … else fk end
 where <fk op> in (?, ?, …)
-- composite key, overlap fallback only (see below)
update child set a = case when <a op> = ? and <b op> = ? then ? … else a end,
                 b = case when <a op> = ? and <b op> = ? then ? … else b end
 where (<a op> = ? and <b op> = ?) or …
```

The CASE uses the `where`'s operands, so every selected row takes a branch (the first that
matches) and the `else` only guards. A one-column key uses the simple CASE form, which compares
as `<op> = ?` does and measured about four times cheaper per branch tried than the searched form
(roughly 21 ns against 93 ns per branch per child row on the memory module). Every matched child
row tries branches until one matches, so a one-column key's moves go at most 64 per statement
(`cascadeMovesPerStatement`), not 512: re-keying 2,000 parents of an indexed child, 64 cut the
cascade's own cost against per-row statements by 57% with one child per parent and 37% with
five, 512 by 46% and 22%, and a searched CASE at 512 cost more than per-row statements with five
children. A composite key's moves go one per statement, where the mapping is the per-row
`set a = ?, b = ?`: its `where` would seek as a key list, but several moves need the searched
CASE.

Within one statement the mapping is simultaneous. Chunks run in order, though, so a chunk whose
OLD key equals — under the key's equality, `FkColumnMatch.keyEquality` — the NEW key of an
earlier chunk would match the children that chunk just moved and move them again.
`chunkedMovesRematch` looks for such a pair (OLD keys sorted under the key's comparison, each
NEW key binary-searched; the reverse direction is harmless, since those children have already
left) and, when one exists, sends the whole mapping as one statement. A parent that checks its
key's uniqueness row by row cannot produce such a pair under the key's own comparison: the
earlier row would have collided with the later row's key, still in place. It takes a referenced
key that is not unique, or a foreign key that compares more loosely than the parent's
uniqueness (a NOCASE key over a BINARY unique column). The one statement costs O(children × N)
comparisons for N moves; a tripwire `NOTE:` in `flushCascadeUpdate` covers the two-pass
alternative.

Each child statement is itself a multi-row DELETE/UPDATE and batches its own keys, so depth
costs one statement per chunk per key per level, and a self-referencing tree ends when a level
matches no rows. A self-referencing cascade re-enters the same SQL text while the outer level's
statement is still running; the cache's busy-guard gives that level a one-shot statement.

**Accepted divergences from the per-row path.**

- *Self-referencing DELETE credits every matched row.* Per row, a matched row that an earlier
  row's cascade already removed is found missing when the statement reaches it, so it is absent
  from `returning` and from the change count. Batched, the statement deletes and reports every
  row its `where` matched, and the cascade removes the rest.
- *RESTRICT below a cascade is order-independent and can only be stricter.* When a RESTRICT key
  is reachable, the per-row pre-walk still runs per row, before any of the statement's
  cascades, so it sees child rows that an earlier row's cascade would by then have removed. Per
  row the outcome depended on row order; batched it rejects. It never accepts a write the
  per-row path rejects.
- *A cascade failure undoes the whole statement.* The flush runs under the statement savepoint,
  so a child's constraint error — a `FailConflictError` from a child that declares `on conflict
  fail` included — rolls back every row. Per row, on a parent that declares FAIL
  (`statementAndRow` mode), a FAIL raised inside a cascade kept the earlier parent rows. An
  accepted-tradeoff `NOTE:` sits at the flush call.
- *ON UPDATE CASCADE moves each child once.* Per row, a child moved to one parent's new key could
  be matched again by a later row's old key and moved on, when that later key equals the new one
  under the foreign key's comparison (only possible through the non-unique or looser-collation
  keys above). Batched, each child follows its own parent's re-key exactly once. Otherwise the
  two give the same child rows.
- *Order of observable effects* — see [the post-write pipeline](#per-row-post-write-pipeline-and-internal-evictions).
- *Streaming `RETURNING`.* A consumer sees every parent row before any cascade runs; one that
  stops reading early still gets the cascades for the rows processed so far
  ([Statement-Level Atomicity](#statement-level-atomicity)).

The two batches never both apply to one statement today — the RESTRICT gate needs every inbound
key to be RESTRICT, the action gate at least one propagating key — but the flush order
(RESTRICT, then actions) is fixed regardless. The sync apply path's RESTRICT suppression
(`_isFkRestrictSuppressed`) does not touch actions; they still run, batched.
