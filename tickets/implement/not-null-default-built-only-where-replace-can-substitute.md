description: A storage table whose non-null column gets its value from a formula written in the logical table's own column names cannot be written at all today — every insert and update on it fails while being planned, with a message about a column that does not exist. The engine should only prepare that formula for the statements that can actually use it, which leaves the write working.
architecture: docs/lens-default-mapper.md#insert
files:
  - packages/quereus/src/planner/building/constraint-builder.ts  # buildNotNullDefaults (~261) — builds EVERY NOT NULL column's DEFAULT unconditionally; the accepted-tradeoff NOTE at ~317 is the one to narrow
  - packages/quereus/src/planner/building/update.ts  # ~327 the call site; `onConflict` is already in scope and is passed verbatim to ConstraintCheckNode (~441) and again at ~494
  - packages/quereus/src/planner/building/insert.ts  # ~1041 the INSERT call site (passes `stmt.onConflict` to the node at ~1068); ~552 inside buildUpsertUpdateValidation (called at ~1092, where `stmt` is in scope); ~230 the row-expansion default build, deliberately untouched
  - packages/quereus/src/runtime/row-constraints.ts  # pickAction (~127) — the precedence rule to share; the only consumer of notNullDefaults is the `action === REPLACE` branch of checkNotNullConstraints (~262)
  - packages/quereus/src/common/constants.ts  # ConflictResolution (~54) — proposed home for the shared precedence helper
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildKeyDefault (~1503) builds the surrogate default in the envelope's LOGICAL-name scope; buildBaseOp (~1792) is the fan-out UPDATE path that reaches buildUpdateStmt
  - packages/quereus/src/planner/mutation/decomposition.ts  # ~990 the shared-key UPDATE rejection — site for the accepted-tradeoff NOTE
  - packages/quereus/test/optimizer/dml-child-exposure.spec.ts  # ~53 `w integer not null default 0` — the anti-vacuity fixture that needs `on conflict replace`
  - packages/quereus/test/lens-put-fanout.spec.ts  # ~1423 surrogateAd/setupSurrogate — the fixture pattern the new test follows
  - docs/lens-default-mapper.md  # the INSERT and UPDATE sections
----
## What is wrong

A decomposition's shared key can be a hidden surrogate whose value comes from the anchor key column's declared `default` (docs/lens-default-mapper.md, the INSERT section). That default is built by `buildKeyDefault` (`view-mutation-builder.ts` ~1503) against a scope containing **only the supplied logical columns** — `rowScope` is built from `suppliedColumns` and nothing else. So the surrogate default is necessarily written in the *logical table's* vocabulary, and logical names are the only names that resolve in it.

Every other DML path builds that same column's default in a different vocabulary. `buildNotNullDefaults` (`constraint-builder.ts` ~261) registers `new.<col>` for the **member base table's own** columns and builds the expression for **every** NOT NULL column that declares a default, on **every** INSERT and UPDATE of that table. When the surrogate default names a logical column the base table does not carry, that build throws `new.<col> isn't a column` at plan time — and takes the whole statement with it.

Measured against `src` with a fixture reproducing the shape from the originating report: anchor `Profile_core(rid integer not null primary key default (select h.rid from Users_core as h where h.uid = new.userId), uid integer)` backing logical `Profile { userId integer primary key, bio text null }`, optional member `Profile_bio(prid, bio)`.

| statement | today |
| --- | --- |
| `insert into x.Profile (userId, bio) values (1, 'a-bio')` | ok (the fan-out's envelope scope) |
| `update x.Profile set bio = 'z' where userId = 1` | ok (routes to the optional member; the anchor's defaults are never built) |
| `update x.Profile set userId = 2 where userId = 1` | **`new.userId isn't a column`** — `buildUpdateStmt` to `buildNotNullDefaults`, reached from the fan-out's `buildBaseOp` |
| `update main.Profile_core set uid = 2 where uid = 1` | **`new.userId isn't a column`** — same site, non-lens spelling |
| `insert into main.Profile_core values (10, 1)` | **`new.userId isn't a column`** — `buildInsertStmt` to `buildNotNullDefaults`, even though every column is supplied |
| `delete from main.Profile_core where uid = 99` | ok (DELETE builds no defaults) |

So the member relation is unwritable by any direct INSERT or UPDATE, and the fan-out's own anchor-member UPDATE is unplannable. A surrogate default with no column reference at all (`coalesce((select max(sid) from Doc_core), 0) + mutation_ordinal()`, the existing `setupSurrogate` fixture) resolves in both vocabularies and is unaffected — the failure needs a column-referencing default.

## Why gating the build is the whole fix

`notNullDefaults` has exactly one consumer: the `action === ConflictResolution.REPLACE` branch of `checkNotNullConstraints` (`row-constraints.ts` ~262), which substitutes a NOT NULL column's DEFAULT for a NULL the statement supplied. `action` is `pickAction(stmtOR, column.defaultConflict)` = `stmtOR ?? column.defaultConflict ?? ABORT` (~127). Both inputs are static at plan time: `stmtOR` is `plan.onConflict`, which each builder passes to its `ConstraintCheckNode` / `DmlExecutorNode` verbatim, and `defaultConflict` is the column's own declared action. So the planner can decide, per column and exactly, whether a default could ever be substituted — and skip building the ones that could not.

Nothing else reads the list, and no other site on the UPDATE path builds a column default (`update.ts` builds assignment values, the WHERE, generated columns and RETURNING — nothing else).

Verified empirically: with the anchor's key column declared nullable so `buildNotNullDefaults` skips it (`if (!column.notNull) continue`) — the same effect the gate produces for the real NOT NULL column — the fixture above gives

```
update x.Profile set userId = 2 where userId = 1    -- ok
select rid, uid from main.Profile_core              -- rid 10, uid 2   (surrogate untouched)
select * from x.Profile                             -- {userId: 2, bio: 'a-bio'}
```

PutGet holds: the decomposition stays internally consistent and the logical table reads back the written value.

## Why the update lands in place, and does not re-derive the surrogate

The originating report asked for more: re-evaluate the anchor key column's default for the post-update row and, when the recomputed value differs from the stored surrogate, move the row — delete its member rows at the old key and re-insert the logical row at the new one. This ticket deliberately does **not** do that.

The engine's contract for the surrogate is an **insert-time** value source: `default` is what fills a column when a row is created, which is what `buildKeyDefault` implements (once per produced row, at the envelope) and what `default` means everywhere else in SQL. Re-deriving it on UPDATE would make the column behave like a generated column — a different declaration with different rules — and would make the outcome depend on whether the write arrived through the lens or directly at the basis, since a direct member UPDATE can never do the move. The move also needs the statement-wide all-deletes-before-all-inserts ordering that the fan-out's Current limitations section already defers onto absent snapshot-consistent multi-member execution; a within-statement key swap cannot be made correct by per-row ordering.

What is given up: a module that reads the surrogate as a *derivation invariant* ("a row stored at this id extends that parent") sees a row whose stored key no longer satisfies the formula, and a later insert deriving that key is refused as a duplicate (observed in the fixture: `UNIQUE constraint failed: Profile_core PK.`). That invariant is the module's, not the engine's — nothing in the lens contract says a stored surrogate must continue to satisfy its default — and a module that needs it has two declarable routes: a CHECK on the member relation, or `StorageShape.rowRelation`, which makes such a write ordinary DML on one table where, in the doc's own words, a shared-key update is just DML on one table. The move itself is parked with its evidence as `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate` in `backlog/`.

## The change

Thread the statement's conflict action into `buildNotNullDefaults` and build a column's default only when it could be substituted:

```ts
// constraint-builder.ts
for (…) {
  const column = tableSchema.columns[columnIndex];
  if (!column.notNull) continue;
  // Only a REPLACE substitutes a DEFAULT for a supplied NULL (runtime/row-constraints.ts,
  // checkNotNullConstraints), and the precedence is decided from two values both known
  // here — so a default no statement could reach is not built.
  if (resolveConflictAction(stmtOnConflict, column.defaultConflict) !== ConflictResolution.REPLACE) continue;
  …
}
```

`resolveConflictAction(stmtOR, constraintDefault)` is `pickAction`'s body, lifted so the plan-time gate and the runtime decision are **one function with two callers** rather than two copies that can drift. Proposed home: `src/common/constants.ts`, beside the `ConflictResolution` enum whose values it ranks (the base layer both the planner and the runtime already import); `row-constraints.ts`'s private `pickAction` then calls it.

The gate must be **per column**, not a statement-level "can this statement REPLACE" boolean: `not null on conflict replace default <expr>` with no statement OR clause is a real, tested shape (`test/logic/40.2-check-extras.sqllogic:735`, `test/logic/47.5-upsert-do-update-constraints.sqllogic:213`).

## Edge cases & interactions

- **Column-declared REPLACE, no statement clause** (`not null on conflict replace default 500`) — must still build. *Covered by existing `test/logic/40.2-check-extras.sqllogic` and `47.5-upsert-do-update-constraints.sqllogic`; run them.*
- **Statement REPLACE** (`insert or replace`) — builds every NOT NULL defaulted column, since any of them may be the one substituted. *Covered by `test/logic/03.4-defaults.sqllogic`, the NOT NULL default attribution block (c1 / c2 / c_ord).*
- **IGNORE, FAIL, ROLLBACK, ABORT** — skipped. Each of those branches in `checkNotNullConstraints` is reached without ever reading the default list, so the verdict and the message are unchanged. *Covered by the `insert or ignore` arms of `03.4-defaults.sqllogic` and by `47.3-engine-or-fail.sqllogic`; the plain-ABORT arms of `03.4` (`insert into c1 (id, b) values (1, null)`) exercise precisely the "skipped and still correct" case.*
- **Plan-time and runtime must agree on the action.** `onConflict` reaches `ConstraintCheckNode` / `DmlExecutorNode` verbatim from all three build sites, and both runtime consumers read it back as `plan.onConflict` (`runtime/emit/constraint-check.ts` ~29, `runtime/emit/dml-executor.ts` ~815). *Verified by inspection; the shared `resolveConflictAction` is what keeps it true — do not re-implement the precedence at the call site.*
- **The upsert DO UPDATE arm.** `buildUpsertUpdateValidation` (`insert.ts` ~488) threads **no** `defaultRowContextScope`, so a synthesized member insert carrying a `do update` clause would build that member's NOT NULL defaults in the base vocabulary. The gate skips it (the fan-out forces ABORT — `forcedMemberOnConflict`), closing a latent hole rather than opening one. Authored upserts arrive with `stmt.onConflict` undefined (the parser rejects `insert or … on conflict …`), so their defaults build if and only if the **column** declares REPLACE — which is what `47.5` asserts. *Verified by the `47.5` run.*
- **The `rejectColumnBodyWrites` backstop narrows.** `buildNotNullDefaults` runs it on each built default, backing up the declaration-time gate for a body loaded through `importCatalog` (`reject-stored-body-writes.ts` ~95). A skipped default is no longer checked there — but it is also never evaluated, so the nested write still cannot run; only the *loudness* is lost, and the primary declaration gate and the row-expansion build (`insert.ts` ~230) are untouched. The one write-time test for this (`test/schema/declaration-determinism-import.spec.ts` ~61) uses a **nullable** default and refuses through row expansion, so it is unaffected. *Update the accepted-tradeoff NOTE at `constraint-builder.ts` ~317 to record the narrowed scope and its revisit condition; run that spec.*
- **Child-exposure counts change** for a statement that no longer builds a default. `test/optimizer/dml-child-exposure.spec.ts` asserts `notNullDefaults.length === 1` as a deliberate anti-vacuity guard on the child-slot bounds (an unbounded default-slice would swallow the context tail). Its fixture is `w integer not null default 0` with `stmt.onConflict` undefined, so the slot would go empty. *Fix the fixture — `w integer not null on conflict replace default 0` — keeping the guard meaningful; do not relax the assertion.*
- **A direct INSERT into the anchor member that omits the key column** still cannot evaluate the default: row expansion (`insert.ts` ~230) has no envelope scope either, so it still fails with `new.<col> isn't a column`. That stays — the statement genuinely needs a value only the fan-out can produce — and `03.4-defaults.sqllogic` already documents `isn't a column` as the row-expansion error for this shape. *By inspection; no new test.*
- **`alter table … add column <c> not null default (new.<sibling>)`** backfill (`03.4-defaults.sqllogic` ~350, ~475) does not route through `buildNotNullDefaults`. *Confirm by running that file.*
- **A surrogate default with no column reference** resolves in both vocabularies and is unaffected; the existing `setupSurrogate` fixture seeds `main.Doc_core` directly today and must keep working. *Covered by the existing `lens-put-fanout.spec.ts` surrogate suite.*
- **Store mode.** The change is entirely plan-time and touches no module surface, so `yarn test:store` is not expected to move. *Not run in this ticket; `yarn test` is the gate.*

## Tests

One new test, the reproduction, at the layer that reproduces it — in `packages/quereus/test/lens-put-fanout.spec.ts` beside the surrogate fixtures. A decomposition whose anchor surrogate default reads a **logical** column of the row (the `Profile_core` / `Profile_bio` shape above), asserting in one arm:

- the lens INSERT sources the surrogate from the default (`rid` is the derived parent id);
- `update x.Profile set userId = 2 where userId = 1` plans and commits, leaving `rid` unchanged and `uid` equal to 2 — the insert-time-surrogate rule this ticket pins;
- `select * from x.Profile` reads back `userId = 2` (PutGet);
- `update main.Profile_core set uid = 2 where uid = 1`, the non-lens spelling of the same plan-time failure, also plans.

Everything else above is covered by an existing test or settled by inspection — no new tests for those.

## TODO

- Lift `pickAction`'s precedence rule out of `runtime/row-constraints.ts` into a shared `resolveConflictAction(stmtOR, constraintDefault)` beside the `ConflictResolution` enum in `src/common/constants.ts`; have `pickAction` call it.
- Add a statement-conflict-action parameter to `buildNotNullDefaults` and skip any NOT NULL column whose resolved action is not REPLACE.
- Pass the action at all three call sites: `update.ts` ~327 (`onConflict`), `insert.ts` ~1041 (`stmt.onConflict`), and `buildUpsertUpdateValidation` ~552 (thread `stmt.onConflict` in from the ~1092 call site).
- Narrow the accepted-tradeoff NOTE at `constraint-builder.ts` ~317: the write-time body-write backstop now runs only for a default a statement could substitute; the write still cannot execute, and the declaration gate plus the row-expansion build are unchanged. Keep a revisit condition.
- Add an accepted-tradeoff NOTE where the fan-out UPDATE routes the anchor member's write (`planner/mutation/decomposition.ts`, near the shared-key rejection at ~990): the surrogate default is insert-time and is deliberately **not** re-derived on UPDATE, so such a write lands in place; a module needing the surrogate to track the column declares that itself (a member CHECK, or `StorageShape.rowRelation`). Name `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate` as the parked alternative so it is not re-argued.
- Fix the `dml-child-exposure.spec.ts` fixture to `w integer not null on conflict replace default 0`.
- Add the one new test described above.
- Docs, `docs/lens-default-mapper.md`: in the INSERT section, say the surrogate default is written in the **logical** row's column names and is evaluated only when a row is created; in the UPDATE section, say an UPDATE never re-derives it, so a write that changes a column it reads leaves the stored surrogate as it was, and name the two declarable routes for a module that needs otherwise. A sentence or two in each — do not add a new section.
- Run `yarn workspace @quereus/quereus run test` and `yarn workspace @quereus/quereus run lint`.
