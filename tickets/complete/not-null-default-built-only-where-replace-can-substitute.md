description: A storage table whose non-null column gets its value from a formula written in the logical table's own column names could not be written at all — every insert and update on it failed while being planned. The engine now prepares that formula only for the statements that can actually use it, which leaves the common writes working.
architecture: docs/lens-default-mapper.md#insert
files:
  - packages/quereus/src/common/constants.ts  # resolveConflictAction (~68) — the shared precedence rule
  - packages/quereus/src/planner/building/constraint-builder.ts  # buildNotNullDefaults: required stmtOnConflict param, the REPLACE gate (~296), narrowed accepted-tradeoff NOTE (~332)
  - packages/quereus/src/planner/building/update.ts  # ~326 passes `onConflict`
  - packages/quereus/src/planner/building/insert.ts  # ~1046 passes `stmt.onConflict`; buildUpsertUpdateValidation gained a stmtOnConflict param (~502)
  - packages/quereus/src/runtime/row-constraints.ts  # pickAction deleted; both sites (~242, ~357) call resolveConflictAction
  - packages/quereus/src/planner/mutation/decomposition.ts  # routeAssignment (~988) — accepted-tradeoff NOTE on the insert-time-surrogate rule
  - packages/quereus/test/lens-put-fanout.spec.ts  # fixture logicalNameDefaultAd / setupLogicalNameDefault (~1514) + the one new test (~1565)
  - packages/quereus/test/optimizer/dml-child-exposure.spec.ts  # ~52 fixture now `w integer not null on conflict replace default 0`
  - docs/lens-default-mapper.md  # INSERT (~126) and UPDATE (~103)
  - docs/determinism.md  # the write-time body-write refusal arm (~134), qualified in review
----
## What landed

`buildNotNullDefaults` used to build the DEFAULT expression of every NOT NULL column that declares one, on every INSERT and UPDATE of the table. That list has exactly one consumer — the `action === REPLACE` branch of `checkNotNullConstraints` — and the action is decided from two values both static at plan time (the statement's OR clause and the column's declared `on conflict`). The build is now gated per column on `resolveConflictAction(stmtOnConflict, column.defaultConflict) === REPLACE`.

The reported failure goes away for the ordinary spellings. A decomposition's surrogate shared key takes its value from the anchor key column's declared `default`, which `buildKeyDefault` builds against the envelope's **logical**-column scope — so that default is written in the logical table's column names. Every other DML path rebuilt the same expression against the member base table's own columns and raised a plan-time `new.<col> isn't a column`, taking the whole statement with it. Three spellings were affected and all three now plan: the fan-out's own anchor-member UPDATE, a direct UPDATE of the member relation, and a direct INSERT into it.

The precedence rule is now one function with two callers (`resolveConflictAction`, in `common/constants.ts` beside the enum it ranks) rather than a planner copy and a runtime copy that could drift. A planner that under-built would turn a legitimate `insert or replace` into a NOT NULL error, which is why `stmtOnConflict` is a required parameter rather than a defaulted one.

An UPDATE deliberately never re-derives a surrogate shared key: `default` is an insert-time value source, so a write that changes a column the formula reads lands in place and leaves the stored surrogate as it was. That was decided in the plan stage, is recorded as an accepted-tradeoff `NOTE:` at `decomposition.ts` `routeAssignment` and in `docs/lens-default-mapper.md` § UPDATE, and the move itself is parked as `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate`.

## Review findings

Reviewed against the implement-stage diff (`ticket(implement): not-null-default-built-only-where-replace-can-substitute`).

### Checked and sound

- **The gate cannot disagree with the runtime.** `notNullDefaults` has one consumer (the REPLACE branch of `checkNotNullConstraints`); every other action throws or skips without reading the list. All three build sites pass the same value they thread onto `ConstraintCheckNode` / `DmlExecutorNode`, and both runtime readers read it back as `plan.onConflict` (`runtime/emit/constraint-check.ts` ~29 for the row pipeline, `runtime/emit/dml-executor.ts` ~815 for the DO UPDATE arm). `ConstraintCheckNode.withChildren` carries `onConflict` through unchanged, and no optimizer rule reconstructs either node — the only constructor calls are in `delete.ts`, `insert.ts` and `update.ts`. The gate reads the same `column.defaultConflict` field the runtime reads, through the same function.
- **The comment's parser premise is true.** `parser.ts` ~519 rejects `INSERT OR … ON CONFLICT …` outright, so an authored upsert really does reach `buildUpsertUpdateValidation` with `undefined`. (Behaviour would be consistent either way, since both sides read `stmt.onConflict`.)
- **The fan-out's forced ABORT reaches the gate as the same value.** `forcedMemberOnConflict` (`view-mutation-builder.ts` ~247) is passed into `buildBaseOp` → `buildUpdateStmt` as `onConflict`, which is what the gate and the node both use.
- **Anti-vacuity re-verified independently.** With the gate forced off (`if (false && …)`), the new test fails with `new.userId isn't a column` at `buildNotNullDefaults ← buildUpdateStmt ← buildBaseOp` — the reported stack. Gate restored and the tree confirmed clean before continuing.
- **The declared-REPLACE "must still build" case is pinned by existing tests**, not by inspection: `test/logic/40.2-check-extras.sqllogic:735` and `test/logic/47.5-upsert-do-update-constraints.sqllogic:215` both declare `not null on conflict replace default <expr>` with no statement OR clause.
- **`resolveConflictAction` does not widen the public API.** `src/index.ts` re-exports `common/constants.js` by name (`ConflictResolution`, `IndexConstraintOp`, `VTabConfig`, `FunctionFlags`) only.
- **The skipped validation legs were justified correctly.** No file outside `packages/quereus` references `buildNotNullDefaults`, `notNullDefaults`, `resolveConflictAction` or `pickAction` (grepped `packages/**/*.ts`), so the repo-root `yarn test` / `yarn typecheck` legs and `yarn test:store` add nothing here. Confirmed independently rather than taken on the handoff's word.

### Checked and declined

- **The `pickAction` deletion was right — do not restore the wrapper.** After the lift it would have been a one-line pass-through with an identical signature in the same file: a second name for the same rule. No reference remains anywhere in the repo.
- **`stmtOnConflict` as positional parameter 4 of 6.** Both trailing parameters have different types (`MutationContextAttribute[]`, `Scope`), so any swap is a compile error, and the three call sites are correct. An options-object refactor would touch the signature a fourth time for no behaviour change; left alone.
- **The `rejectColumnBodyWrites` narrowing.** Its site carries an accepted-tradeoff `NOTE:` with a revisit condition that has not tripped, so it is not re-argued. No test added for it either: a test there would pin a deliberately reduced loudness rather than a contract, and the behaviour it would assert (the statement plans; the nested write still cannot execute) already follows from the declaration-time gate plus the unconditional row-expansion refusal at `insert.ts` ~229, which was read and confirmed unconditional.
- **The new test's five arms sharing one `it` and one database.** The arms are order-dependent on purpose — that sequence is what makes the "surrogate stays 900 though the formula would now produce 901" assertion possible at all. Splitting them would need a fresh fixture per arm and would lose the assertion. Left as written.

### Found and fixed in this pass (minor)

- **`buildNotNullDefaults`' docblock contradicted itself.** Its lead sentence still read "for every NOT NULL column that has a DEFAULT clause" while a paragraph appended to the bottom of the same block said only the substitutable ones are built. The lead is what gets read; rewrote it and deleted the appended paragraph.
- **The gate was explained three times** — that paragraph, the `stmtOnConflict` param doc, and the inline comment — with overlapping content. Consolidated to two: the param doc says what the value is and why it is required; the inline comment says why only REPLACE reaches the list, and carries the vocabulary history that motivated the gate.
- **Both new accepted-tradeoff `NOTE:`s ran long** (9 and 11 lines). Trimmed to what was declined, why, and the revisit condition. The `decomposition.ts` one restated `docs/lens-default-mapper.md` § UPDATE almost in full, so it now points at that section instead of carrying a second copy that can drift from it; the content the plan mandated (insert-time only, lands in place, the two declarable routes, the parked slug) is all still there.
- **`docs/determinism.md` was stale and the implement commit did not touch it.** Its "Write" arm lists the NOT NULL default substitution among the sites that refuse a stored body-write, with nothing to say that site is now conditional. Added the qualification: the build happens only for a statement whose conflict action could substitute the default, so that arm refuses there only on those statements — and the INSERT default projection still refuses the same body unconditionally when the column is omitted.

### Found and ticketed (major)

**The gate narrows the wrong-vocabulary class but does not close it** — filed as `backlog/bug-surrogate-key-default-still-built-in-the-wrong-vocabulary` (`repro: verified`, `severity: edge-case`, `likelihood: unusual`), with a one-line pointer to it at the gate site so the next reader does not re-derive it. No open ticket claimed the site (grepped `buildNotNullDefaults`, `buildKeyDefault`, `constraint-builder.ts`, `isn't a column` and `resolveConflictAction` across every working stage).

Every statement the gate *admits* still builds the default in the base-table vocabulary and still fails exactly as before. Measured on the shipped fixture:

- `insert or replace into main.Profile_core (rid, uid) values (904, 6)` — **`new.userId isn't a column`**, even though it supplies every column and needs no default at all.
- Change one word in the fixture to `rid integer not null on conflict replace primary key default (…)` and the gate admits every direct statement again: `update main.Profile_core …`, `insert into main.Profile_core …` and the `or replace` form all fail — the originally reported bug, unfixed for that declaration. (The lens INSERT and UPDATE still work: the envelope supplies the logical scope, and the fan-out's forced ABORT keeps the gate closed on the member UPDATE.)

The root cause is one fact nothing records: `ColumnSchema` does not say which vocabulary a column's default was authored in, so `buildKeyDefault` resolves it against the logical row while `buildNotNullDefaults` and the row-expansion build resolve it against the base table, and which one runs is decided by a conflict-action coincidence. The ticket asks for that fact to be declared once — making the two-vocabulary state unrepresentable rather than patching the two remaining spellings — and for the refusal a direct write genuinely needs to name the logical table instead of saying `new.userId isn't a column`.

Severity is capped at a plan-time refusal with a misleading message: no wrong result, no corruption. Hitting it needs a direct write to a storage member plus either `or replace` or a declared `on conflict replace` on the hidden key column, which is why it is backlog rather than a current-release fix.

### Tripwires

None new. The implementation's two accepted-tradeoff `NOTE:`s (the narrowed body-write backstop at `constraint-builder.ts`, the insert-time-surrogate rule at `decomposition.ts` `routeAssignment`) are the record for those decisions, and the one line added at the gate site indexes the ticket above.

## Tests

Unchanged from the implement stage — none cut, none added. One test (`test/lens-put-fanout.spec.ts` → *sources the surrogate at insert time and leaves it alone on update, by either spelling*), which is the reproduction at the layer that reproduces it, plus one fixture correction in `test/optimizer/dml-child-exposure.spec.ts` keeping its `notNullDefaults.length === 1` anti-vacuity guards meaningful. No test was added for the residual defect above: asserting today's behaviour there would pin a bug.

## Validation

Run on the final tree, after the review edits:

- `yarn workspace @quereus/quereus run test` — **11386 passing, 23 pending, 0 failing**
- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` type pass)
- `yarn workspace @quereus/quereus run typecheck` — clean
- Not run, with the implementer's justification independently verified by grep: `yarn test:store`, repo-root `yarn test` / `yarn typecheck`.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` not written.
