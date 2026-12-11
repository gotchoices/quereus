description: A write through a view or an application-schema table stored in several underlying tables could fail part-way inside an open transaction and leave the tables it had already written changed, so the commit stored half the statement; such a write now applies completely or not at all, as it already did outside a transaction.
architecture: docs/runtime-dml.md#statement-level-atomicity
files:
  - packages/quereus/src/runtime/emit/view-mutation.ts                            # the whole change: `fanOutSavepointCounter` (l.22) + `runInFanOutSavepoint` (l.48, module scope), `run` split into the gate (l.292-301) and `runCaptures` (the old `run` body, unchanged)
  - packages/quereus/test/logic/93.7-view-mutation-statement-atomicity.sqllogic   # new, 8 sections
  - packages/quereus/test/logic/93.3-view-mutation-or-clause.sqllogic             # untouched; passes unchanged (single-source views are one base op and deliberately not wrapped)
  - docs/runtime-dml.md                                                           # § Statement-Level Atomicity: new "A view write that fans out over several base tables" paragraphs
  - docs/view-updateability.md                                                    # "executes atomically" now says how; the `or` clause bullet states the `or fail` change
  - docs/vu-operators.md                                                          # § Inner Join, "two child operations executed atomically" — one clause added
  - tickets/backlog/bug-join-view-insert-or-ignore-keeps-half-a-row.md            # amended: its `or fail` arm landed here; `or ignore` arm is all that is left
----

# A view write that fans out over several base tables is now atomic

## What was wrong

`ViewMutationNode` can hold more than one base operation: a decomposition insert / update / delete (one per member), a join-view insert (one per side), an update of both sides, a multi-side delete. `emitViewMutation` ran them one after another. Each is a `DmlExecutorNode` with its own `__stmt_atomic_N` savepoint, so each operation was atomic, but nothing spanned them: when operation N raised, operations 1..N-1 had already released and their rows stayed written. Autocommit masked it (the failed statement rolls its implicit transaction back); inside `begin … commit`, or inside a user savepoint, the commit stored half of the statement.

## What was built

`packages/quereus/src/runtime/emit/view-mutation.ts`, exactly as the implement ticket's settled design specified — no deviations:

- Module-scope `fanOutSavepointCounter` and `runInFanOutSavepoint(rctx, body)`: `__vm_atomic_<n>` via `_createSavepointBroadcast`, `_releaseSavepointBroadcast` on success, `_rollbackAndReleaseSavepointBroadcast` then rethrow-unchanged on any throw. Same shape as `refreshMaintainedTable` (`runtime/emit/materialized-view.ts`).
- `run` is now a two-line gate: `baseOpCount <= 1` calls the old body (renamed `runCaptures`) directly, otherwise wraps it. So the savepoint covers the identity captures, the envelope materialization and its per-row logical CHECKs, every base op, and the post-mutation RETURNING re-query.
- No `_ensureTransaction()` call (the executor opens its own savepoint in the same statement without one).

Docs state the mechanism and the one behaviour change; `docs/lens-default-mapper.md` l.103 ("the statement is atomic (a mid-fan-out failure rolls back)") was already written as if this were true and needed no edit.

## Behaviour change the reviewer should weigh

**`or fail` through a multi-operation view write now keeps nothing.** The fan-out savepoint rolls back on `FailConflictError` too. On a single table `or fail` keeps the rows before the violating one; a logical row split across base tables has no such boundary, and a kept half row is worse than no row. This is the ticket's settled call, documented in `docs/view-updateability.md` § Interaction with Constraints and pinned by §7 of the new sqllogic file. `or fail` through a **single-source** view is unchanged (one base op, unwrapped) and `93.3-view-mutation-or-clause.sqllogic` still pins it.

`or ignore` is untouched: it raises nothing, so there is nothing for the savepoint to roll back on. That arm stays open as backlog `bug-join-view-insert-or-ignore-keeps-half-a-row` (amended in this commit to drop its now-fixed `or fail` arm and its correction note about `insert` / `or abort` inside a transaction).

## Tests

One new file, `packages/quereus/test/logic/93.7-view-mutation-statement-atomicity.sqllogic` — eight sections, no new spec file (every case is expressible in sqllogic). Each section writes a row that must survive, runs the failing fan-out, writes one more surviving row, commits, and reads every base table.

| § | verifies |
| --- | --- |
| 1 | decomposition insert in a transaction, optional member's CHECK rejects a later row → neither member keeps the failed statement's rows; the inserts bracketing it in the same transaction stay |
| 2 | the same statement between `savepoint s1` / `release s1` → the user savepoint's own earlier write survives, the fan-out's does not |
| 3 | decomposition delete whose anchor delete fails on an inbound FK → the member row the fan-out already deleted comes back |
| 4 | decomposition update assigning both members, anchor CHECK rejects → the other member's write is undone |
| 5 | join-view insert, second side's CHECK rejects → the first side's `Core` row does not survive |
| 6 | join-view update of both sides, second op rejects → `Core2` row unchanged; the single-side update bracketing it (one base op, unwrapped) behaves as before |
| 7 | `insert or fail` through a join view in autocommit keeps **nothing** — the behaviour change above |
| 8 | `insert or rollback` through a fan-out still rolls the whole transaction back, so the row written earlier in it is gone too |

**§8 passes before the change as well** — it is a non-regression guard that the inner rollback-and-release does not swallow the `or rollback`, not a reproduction. §1–§7 all fail before the change; each was confirmed by toggling the gate off and re-running, on a fresh database per case, with these results (memory module):

| § | with the wrap off | with the wrap on |
| --- | --- | --- |
| 1 | `t_id` also holds the failed rows 5 and 6; `t_name` has a gap | neither holds them |
| 2 | same, inside the user savepoint | neither holds them |
| 3 | `t_name` row 1 gone, anchor row still there | `t_name` row 1 intact |
| 4 | `T_b` row 1 = 999 (the failed statement's value) | `T_b` row 1 = 100 |
| 5 | `Core` holds the orphan row 2 | `Core` does not |
| 6 | `Core2` row 1 name = 'changed' | still 'a' |
| 7 | `Core` holds 4 and 5, `Contact` holds 4 | both empty |

## Validation run

- `yarn build` — clean.
- `yarn lint` — clean (only `packages/quereus` has a real lint; the rest are the intentional no-ops).
- `yarn test` — green, every workspace, exit 0.
- `yarn test:store` — 11312 passing, 30 pending, 0 failing. The new file passes in store mode too (checked on its own first).

**Noise ruled out, not a finding:** the store run prints `[TransactionCoordinator] release/rollback-to savepoint depth N out of range (stack size: 0); transaction was committed out from under it`. These are pre-existing and unrelated: attributing each cluster to the file that preceded it gives `10.1.3-ddl-drop-in-transaction`, `41.8-alter-savepoint-staged-rows` and `51.7-maintained-table-attach-detach` — the DDL-commit-clears-the-stack condition `TransactionCoordinator.releaseSavepoint` documents at `packages/quereus-store/src/common/transaction.ts:390`. None involves a multi-base-op view write, and the memory run prints none (the warning lives in `quereus-store`).

## Known gaps — treat this as a starting point

- **Nesting was only verified for the plain case.** A fan-out reached from inside another statement — a referenced data-modifying CTE, an FK cascade that lands on a view-backed table — gets a nested `__vm_atomic_N` from the module counter, which is why the counter is module-scope rather than per-emission. Only nesting inside a *user* savepoint (§2) is actually exercised; nothing in the corpus reaches a view fan-out from inside another write statement, and no test was added for a shape I could not construct.
- **The savepoint releases before the caller iterates the returned rows.** Safe today because every branch of `runBody` returns `null` or `arrayIterable(<already-collected array>)`, so nothing touches a base table after the release. That is stated in a comment on `run`, but it is an invariant of `runBody`, not something the types enforce — the backlog RETURNING-through-fan-out tickets (`0-returning-mutation-effect` … `4-view-returning-set-op-writes`) must keep it.
- **Store-module coverage is the shared corpus only.** The new file runs green in store mode, but no store-specific spec was added; the broadcast helpers are the ones every executor statement already uses, so no module-specific work was expected.
- **Sibling not fixed here:** a `with` clause holding a data-modifying CTE the main statement does not reference plans a `SequenceNode`, not a `ViewMutationNode`, and still survives a failed main statement inside a transaction. Tracked as backlog `bug-data-modifying-cte-survives-failed-main-statement-in-transaction`.
- **Cost not measured.** Every multi-op view write now opens and releases one extra savepoint. No benchmark was run; the design accepted this as bounded (once per statement, not per row).
