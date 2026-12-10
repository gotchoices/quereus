description: An "insert or ignore", "insert or replace" or upsert into an application-schema table that is stored as several underlying tables is refused today; it should instead skip, replace or update the whole existing row, giving the same result the statement gives on an ordinary single table.
prereq: bug-decomposition-conflict-clause-orphans-member-rows
files:
  - packages/quereus/src/planner/building/view-mutation-builder.ts   # `rejectConflictResolutionOnMemberFanOut` (the gate this feature relaxes), `buildDecompositionInsert`, `buildDecompositionMemberInsert`
  - packages/quereus/src/planner/nodes/view-mutation-node.ts         # `MutationEnvelope` gains the per-row outcome channel; `ViewMutationNode` gains the displaced-row delete ops and the deferred `do update`
  - packages/quereus/src/runtime/emit/view-mutation.ts               # `emitViewMutation`: run the anchor first, filter the envelope, delete displaced rows, then run the other members
  - packages/quereus/src/runtime/emit/dml-executor.ts                # `processInsertRow` (l.1394): report written / skipped / displaced per produced row
  - packages/quereus/src/planner/nodes/dml-executor-node.ts          # carries the outcome sink reference
  - packages/quereus/src/planner/mutation/decomposition.ts           # the per-member delete by shared key and the logical-row update reused for REPLACE and `do update`
  - packages/quereus/src/common/types.ts                             # `UpdateResult` (l.220): `replacedRow`, `evictedRows`, `existingRow` — the inputs; no change expected
  - docs/lens-default-mapper.md                                      # § INSERT, § Current limitations
  - docs/lens-constraints.md                                         # § Conflict actions on a logical key
difficulty: hard
tradeoffs: Refusing these statements is safe and is all Quereus's own tests need, and the one known caller (Lamina, for its one-row tables) no longer reaches the fan-out once it names its whole-row relation, where all eight oracle statements already give the required result; resolving them costs a per-row outcome channel through the insert executor and a restructured fan-out, on a path with several other open tickets.
----

# Resolve an insert's conflict for the whole logical row of a decomposition

Filed from the lamina board (lamina tickets `lens-anchor-member-declares-its-key-unique` and `bug-lens-upsert-into-occupied-singleton-is-refused`). `bug-decomposition-conflict-clause-orphans-member-rows` closed the corruption by refusing `or ignore` / `or replace` / `or fail` and every upsert clause on an insert into a logical table whose rows are stored across several member tables, and by running every member write under explicit ABORT. This ticket is the other half of that ticket's "Expected": make the clauses work, per logical row, in statement order.

Update 2026-12-09: `bug-decomposition-write-skips-whole-row-table-checks` makes a lens write to a table whose module names its whole-row relation ordinary DML on that relation. Such a table never reaches the fan-out, and the eight singleton statements of the oracle below, run through a name-matched lens over a `primary key ()` table, all gave the required result. This ticket therefore concerns only decompositions that name no whole-row relation (every tag-declared one).

## Specification

A conflict clause on an insert through a decomposition acts on the logical row.

- `or ignore`: when the anchor's insert of a produced row reports a conflict, no member is written for that row.
- `or replace`: the conflicting logical row is deleted from every member by its shared key, then the new row is inserted. A column the new row leaves NULL or omits reads NULL afterwards; no cell of the old row survives.
- An upsert whose target is the logical key (or a target-less clause) matches the anchor conflict that backs that key. `do nothing` is the `or ignore` outcome. `do update` updates the existing logical row.
- Resolution is per produced row in statement order: an earlier row of the same statement is an existing row for a later one.
- The anchor's report is the trigger, not a declared uniqueness: a module may return `{ status: 'constraint', constraint: 'unique', existingRow }` from its anchor insert with nothing declared (Lamina will, for an occupied singleton). Member relations may serve no seek by value, so the design must not probe the anchor for the conflicting key by scanning; it uses the anchor insert's own result.

Oracle: for every statement, the logical table must read as a single ordinary table with the same columns and key would after the same statement. From the fix ticket's second arm, a singleton (`primary key ()`) holding `(1, 'a')`, where `a` is the anchor's column and `b` is a nullable column on an optional member:

| statement | required result |
| --- | --- |
| `insert or replace … values (2, 'b')` | `(2, 'b')` |
| `insert or replace … values (2, null)` | `(2, null)` — the old `b` cell is removed, though the fan-out plans no `b` insert for a NULL |
| `insert or replace … (a) values (3)` | `(3, null)` |
| `insert or replace … values (1, 'a'), (2, null)` into an EMPTY singleton | `(2, null)` |
| `insert or ignore … values (2, 'b')` (also over `(1, null)`) | unchanged — no `b` cell materialized |
| `insert or ignore … values (1, null), (2, 'b')` into an EMPTY singleton | `(1, null)` |
| `insert … values (3, 'c') on conflict do nothing` | unchanged |
| `insert … values (3, 'c') on conflict do update set b = excluded.b` | `(1, 'c')` |

And from its first arm (surrogate key, anchor `t_id(rowId, value unique)`, optional `t_name(rowId, value)`, logical `t(id primary key, name)` holding `(1, 'a')`, `(2, 'b')`): `insert or ignore into appx.t values (1, 'ign'), (3, 'c')` leaves `t_name` with rows for 1, 2 and the new row only; `insert or replace into appx.t values (2, 'rep')` leaves exactly one `t_name` row for logical row 2; `insert into appx.t values (2, 'ups') on conflict (id) do update set name = excluded.name` leaves `(2, 'ups')`. After each, every member row's shared key has an anchor row. The setup SQL for both shapes, and what these statements did before they were refused, are in the completed ticket `bug-decomposition-conflict-clause-orphans-member-rows`.

`or fail` stays refused: "keep the rows before the failing one, stop there" needs a per-row undo across members, which this design does not provide.

## Design sketch (starting point, not settled)

1. The anchor insert runs first and is the only member op given the statement's clause. Every other member op stays under explicit ABORT, as today.
2. The anchor's executor reports, for each produced row it receives, one outcome: written, skipped, or written and displaced existing rows (from the module result's `replacedRow` and `evictedRows`, `common/types.ts` l.220). It reports into a statement-scoped sink indexed by the row's arrival ordinal. After the anchor op finishes, the emitter asserts that the outcome count equals the envelope row count; a mismatch is an internal error, not a silent fallback.
3. `emitViewMutation` filters the envelope before any other member runs: a skipped row is dropped; a displaced key that belongs to an earlier row of the same statement drops that earlier row; a displaced key of a row that existed before the statement is deleted from every other member by shared key, before those members' inserts run. The delete ops are planned once and are not run when the displaced set is empty.
4. `do nothing` maps to skip. `do update` is a logical-row update of the conflicting row, applied after the surviving rows are fully written, through the existing decomposition update path. It may not assign a logical key column.
5. The whole fan-out already runs inside one savepoint (`bug-view-write-fan-out-is-not-atomic-inside-a-transaction`), so a failure anywhere undoes the anchor's resolution too.

## Hard parts to settle in the plan stage

- A conflict reported by a non-anchor member (a unique constraint on a member column that is not the logical key). The anchor has already written the row. Either add a per-row undo across members or keep such a conflict as ABORT and document that only anchor-reported conflicts are resolved.
- RETURNING through the fan-out (backlog `2-view-returning-decomposition`): which rows a skipped, replaced or updated row returns.
- Member relations that cannot seek by value or by key: the displaced-row delete by shared key becomes a scan of each member. Decide whether that cost is acceptable or whether the member op must batch the displaced keys into one pass.
- The arrival ordinal: the anchor op reads the envelope through a projection and, for an optional anchor column, possibly a filter; the outcome index must be the envelope ordinal, not the executor's own row count.
- An EAV pivot member stores one logical row as several rows; deleting a displaced logical row from it is a delete by entity, and the anchor can itself never be a pivot — confirm against `StorageShape`.
- Constraint-level actions declared on the logical key (`primary key on conflict replace`): today refused at deploy for a non-empty key over a decomposition and treated as ABORT for an empty key. Once the statement clause is resolved per logical row, the declared action can be honoured the same way; decide whether that is in scope.
- Lens set-level obligations riding the anchor op (the commit-only key check when the key is unproved): the existing commit-only refusal still applies there and must keep firing before this path.
- The join-view counterpart (backlog `bug-join-view-insert-or-ignore-keeps-half-a-row`) wants the same per-row outcome channel; design it once.
