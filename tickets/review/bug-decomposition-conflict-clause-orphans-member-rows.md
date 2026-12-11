description: A write through an application-schema table stored as several underlying tables used to apply "insert or ignore", "insert or replace", "insert or fail", an upsert clause, or a conflict rule declared on one of those underlying tables to one underlying table at a time, leaving orphaned or half-written rows; those statements are now refused when planned, and every underlying write runs so that any conflict raises and undoes the whole statement.
files:
  - packages/quereus/src/planner/building/view-mutation-builder.ts   # new `fansOutAcrossMembers` (l.951) + `rejectConflictResolutionOnMemberFanOut` (l.983); dispatch reorder in `buildViewMutation` (l.154-179); `forcedMemberOnConflict` (l.238); `buildDecompositionInsert` gate + `memberOnConflict` (l.1325-1397); `buildDecompositionMemberInsert` new param (l.1524); `buildBaseOp` new `forcedOnConflict` param (l.1936)
  - packages/quereus/src/planner/building/update.ts                  # `buildUpdateStmt` new 5th param `onConflict`; threaded to `getBatchableRestrictFks`, `displacesRows`, both `ConstraintCheckNode`s, both `DmlExecutorNode`s, `updateWriteSite`
  - packages/quereus/src/planner/mutation/mutation-diagnostic.ts     # new reason `'decomposition-conflict-resolution'`
  - packages/quereus/src/parser/ast.ts                               # `InsertStmt.onConflict` / `upsertClauses` comments: mutually exclusive in SQL text only
  - packages/quereus/test/logic/51.1-lens-decomposition-conflict-clauses.sqllogic   # new, sections A–G
  - packages/quereus/test/lens-put-fanout.spec.ts                    # two tests flipped
  - packages/quereus/test/lens-row-local-null-write.spec.ts           # three tests flipped
  - docs/lens-default-mapper.md, docs/lens-constraints.md, docs/view-updateability.md, docs/sql-dml.md
----

# What landed

A logical (lens) table can be stored as a **decomposition**: several basis tables (members) sharing a key, one of them the existence anchor. A write through it fans out one member basis table at a time, each over every row of the statement before the next member starts, so no member can see another member's per-row conflict verdict. Conflict resolution therefore landed on one member's part of a logical row and left the rest written or orphaned. Two mechanisms close it, both in the planner.

## 1. A plan-time gate

`fansOutAcrossMembers(storage)` — `storage.members.length > 1 || storage.members.some(m => m.attributePivot !== undefined)`. Decided on the **storage shape**, not on the ops the statement plans: an `insert or replace` supplying only anchor columns plans one member op and still leaves the replaced row's other members behind.

`rejectConflictResolutionOnMemberFanOut(view, storage, stmt)` runs as the first statement of `buildDecompositionInsert`, before `analyzeDecompositionInsert`:

- any `stmt.upsertClauses` → refused, for **every** decomposition including a single-member one (the clause is never carried onto the member insert, so today it is silently dropped and the conflict raises a raw basis UNIQUE error);
- `or ignore` / `or replace` / `or fail` **and** `fansOutAcrossMembers` → refused;
- `or abort`, `or rollback` and no clause pass. A single-member decomposition keeps its `or` clauses — there the one module resolution already is the logical row's.

Both go through `raiseMutationDiagnostic` with the new reason `'decomposition-conflict-resolution'`. The messages keep the opening words of the two existing families, so a caller matching on them still works:

```
cannot insert with 'or ignore' into logical table 'appa.ta': each of its rows is stored as several basis rows (decomposition sa_id, sa_name) written one basis table at a time, so the clause would skip, replace or keep one basis table's part of a row and leave the rest of that row written or orphaned. Use a plain insert or 'insert or abort' (a conflict then undoes the whole statement), or 'insert or rollback'.

cannot upsert (on conflict do …) into logical table 'appa.ta': it is stored as a decomposition (sa_id, sa_name) and its member inserts carry no upsert clause, so a conflict would raise instead of running the clause. Use a plain insert, and update the existing row in a separate statement.
```

In `buildViewMutation` the decomposition-insert dispatch moved **above** `rejectUpsertOnCommitTimeSetLevelKey`, so a decomposition insert has exactly one upsert refusal — the new one — whether or not its logical key is proved. `rejectUpsertOnCommitTimeSetLevelKey` now serves the non-decomposition lens paths only. The commit-only seam in `buildInsertStmt` is untouched; on a decomposition it is now reached only by `or rollback` (unproved key) and by single-member decompositions, where its message is the accurate one.

## 2. Every member write of a fan-out is issued with an explicit ABORT

Without this, a member insert/update with no statement clause falls through to its target table's **declared** action (`unique on conflict replace`, `primary key on conflict ignore`) and resolves for that member's row alone. `pickAction` is `stmtOR ?? constraintDefault ?? ABORT`, so an explicit ABORT is what overrides the declaration.

- **Insert:** `memberOnConflict = fansOutAcrossMembers(storage) ? (stmt.onConflict ?? ABORT) : stmt.onConflict`, threaded into `buildDecompositionMemberInsert` as a new parameter. `rowCheckOnConflict` on the envelope keeps `stmt.onConflict` — the envelope check decides the whole logical row before any member op, which is the one place a non-ABORT clause is sound, and past the gate that value can only be undefined/ABORT/ROLLBACK on a fan-out.
- **Update:** `buildBaseOp` gained `forcedOnConflict?`, passed `ABORT` from `buildViewMutation` when `decompStorageShape !== undefined && fansOutAcrossMembers(decompStorageShape)`. An insert op is re-planned from `{ ...stmt, onConflict: forcedOnConflict }` so the fan-out's synthesized `upsertClauses` is **kept alongside** it (the clause decides the member's own key, ABORT every other constraint); an update op threads it into the new `buildUpdateStmt` 5th parameter. Delete ops need nothing.
- `buildSetOpMutation`'s `buildBaseOp` call passes nothing (the parameter is optional ⇒ `undefined`), so set-op writes are byte-identical.

`buildUpdateStmt`'s new `onConflict` replaces the six hard-coded `undefined`s, and `displacesRows` became `onConflict === REPLACE || (onConflict === undefined && tableDeclaresReplaceConflict(...))` — matching `insertBreakableForeignKeys`, so a member table declaring REPLACE no longer counts as displacing rows on a fan-out write (which is now true of it).

## Conflict actions declared on the logical table: no code change, by design

Traced during the fix ticket's research and re-read here: a logical `primary key`/`unique on conflict replace|ignore` over a non-empty key is already refused at `apply schema` (`lens.unenforceable-conflict-action`). The three forms that survive deploy — an action on an **empty** (singleton) key, which `classifyKeyConstraint` treats as vacuous before any action check; an action on a logical `check`; and `abort`/`fail`/`rollback` — all act as ABORT over a decomposition, so there is nothing for a gate to refuse, and adding a deploy-time refusal would break schemas that are sound today. Documented instead.

# How to exercise it

New `packages/quereus/test/logic/51.1-lens-decomposition-conflict-clauses.sqllogic`, seven sections, each a distinct decomposition id / logical table name (one database per file, so sharing either collides — `has 2 primary-storage advertisements` / `conflicting 'anchor'`):

- **A** — surrogate split (anchor `sa_id` with a hidden `rowId`, optional `sa_name`), logical key backed by a basis UNIQUE. `or ignore` / `or replace` / `or fail` / three upsert forms each refused with both members asserted unchanged after; `insert or ignore into appa.ta (id) values (3)` refused too (shape, not ops); `or abort` with a duplicate in a three-row statement raises and undoes everything; `or rollback` inside `begin` discards the transaction's prior write.
- **B** — member-declared actions (anchor `unique on conflict replace`, `sb_name` `unique on conflict ignore`), inside `begin … commit`. The plain multi-row insert, a non-anchor-member conflict, and the `update … set id = 1, name = 'moved'` each raise `UNIQUE constraint failed` with both members unchanged; a direct `insert into sb_id (value) values (1)` shows the declared REPLACE still governs the member table itself.
- **C** — UPDATE materialization against a member key that declares an action. `sc_opt (id integer primary key on conflict replace, c1, c2)`: `update appc.tc set c1 = 7` keeps `c2 = 1000`. `sd_opt (… on conflict ignore …)`: `update … set c1 = 7; update … set c1 = a + 1` reaches `c1 = 11 / 21`.
- **D** — singleton (`primary key ()`) over a surrogate with a literal anchor default: both `or` forms, `or fail` and both upsert forms refused; a plain insert into the occupied singleton raises and changes nothing.
- **E** — single-member decomposition: `or ignore` / `or replace` / `or fail` give exactly the bare-basis-table results; upsert refused. Plus a second single-member shape with a logical row-local CHECK, where `insert or ignore` skips the whole logical row at the envelope — the behaviour the flipped specs below used to pin on a fan-out.
- **F** — the same split with no basis UNIQUE over the key column: `or ignore` reports the new message, `or rollback` still reports `checked only at commit`. Proves the refusal does not depend on the logical key.
- **G** — EAV pivot member (anchor + `(entity, attr, val)` pivot): same refusal, and the message names both member tables.

Each refusal asserts a distinguishing substring (`stored as several basis rows`, `member inserts carry no upsert clause`, `decomposition eg_core, eg_eav`) and then selects every member table.

**The sections were verified to be load-bearing**, by neutralizing each mechanism in a scratch copy and re-running (restored immediately afterwards; no `git` sanitizing used):

- gate + forced ABORT both off → A fails at line 75 (`Expected error matching "stored as several basis rows" but SQL block executed successfully`);
- forced ABORT off, gate on → B fails at line 195 (the declared REPLACE resolves, no error raised);
- forced ABORT off, sections A/B elided → C's REPLACE half reads `{"id":1,"c1":7,"c2":null}` (expected `c2: 1000`) and C's IGNORE half reads `{"id":1,"c1":7,…}` (expected `c1: 11`) — the second update silently lost.

## Existing tests flipped

| test | now |
| --- | --- |
| `lens-put-fanout.spec.ts` — `insert or replace composes across every member op` | refusal test (`/stored as several basis rows/`) asserting row 1 unchanged. It only ever passed because the statement supplied every member's value. |
| `lens-put-fanout.spec.ts` — `rejects insert-or-replace on a commit-time set-level decomposition up front` | renamed, regex narrowed to the new message; the comment records that the commit-only refusal would also fire but no longer gets the chance, and would describe the wrong reason. |
| `lens-row-local-null-write.spec.ts` — `` `or ignore` skips the whole logical row `` | refusal test asserting nothing written. The envelope skip itself is now pinned in sqllogic § E on a single-member decomposition. |
| `lens-row-local-null-write.spec.ts` — subquery-bearing-check clause matrix | split: `or ignore` / `or fail` / `or replace` expect the fan-out message, `or rollback` keeps `/checked only at commit/i`. |
| `lens-row-local-null-write.spec.ts` — `` `insert or ignore` skips the NULL row … (physical NOT NULL parity) `` | refusal test; parity would hold for the envelope's synthesized not-null rule alone, not for the member constraints the same clause reaches. |

## Validation run

- `yarn build` — clean.
- `yarn lint` — clean (eslint + the test-file `tsc` pass).
- `yarn workspace @quereus/quereus run test` — **11320 passing, 23 pending, 0 failing**.
- `yarn test:store` — **11313 passing, 30 pending, 0 failing**; the new file also passes filtered under the store module, so the forced action's path through that module's `??` resolution chain is exercised (research had only read it).
- Root `yarn test` (all workspaces) — exit 0.

No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

# Where to push on this

- **The gate is coarser than the defect strictly requires, deliberately.** `or ignore` on a fan-out is refused even for the conflict class the envelope row-check seam *could* resolve whole-row (the row-local CHECK / synthesized not-null skip). The same clause also reaches each member's own constraints, where it resolves for that member's row alone, and no plan-time message can tell a user "this clause covers one constraint class on this table and not another". Three existing tests that pinned the envelope skip on a fan-out were flipped for this reason; the behaviour itself is still pinned, on a single-member decomposition. A reviewer who thinks the narrower gate is worth the explanation cost should say so — it is a product call, not a correctness one.
- **`fansOutAcrossMembers`'s `attributePivot` arm is currently unreachable on its own.** Every pivot shape also has a separate anchor member, so `members.length > 1` already fires (§ G confirms the refusal on a real pivot shape). The arm is there so a single-member pivot decomposition, if one ever becomes expressible, is not silently admitted. Worth confirming that is the right call rather than dead code.
- **The gate only guards the route through `buildDecompositionInsert`.** A `NOTE:` at the function says so. If `decomposition.ts` or `propagate.ts` ever routes a decomposition-backed insert elsewhere, that route inherits nothing.
- **`buildUpdateStmt` gained a fifth positional parameter after two optional ones.** `onConflict?: ConflictResolution` now sits behind `extraConstraints` and `lensRouted`; the only non-default caller is `buildBaseOp`. Worth a look at whether the signature is getting long enough to want an options object (there are ~15 call sites, all using defaults).
- **`insertBreakableForeignKeys` / `displacesRows` on member writes changed meaning**, falling out of the existing expression rather than from an edit: a member table declaring `on conflict replace` no longer counts as displacing rows for a fan-out write, because the forced ABORT means it cannot displace. No test specifically covers a breakable FK on such a member, so this is reasoned, not pinned.
- **`update or <action>` does not parse in Quereus** (`docs/sql-dml.md` § INSERT only), which is why the UPDATE path needed the forced action threaded internally rather than refused at the surface. If that syntax is ever added, its clause must meet a gate like the INSERT one.
- **Not touched, by design:** join-view inserts (`buildMultiSourceInsert`) and set-operation writes still resolve per side — backlog `bug-join-view-insert-or-ignore-keeps-half-a-row`, whose second arm records the declared-action case. `docs/lens-constraints.md` § Current limitations now carries both bullets side by side so the asymmetry is visible.
- **No `docs/invariants.md` entry**, per the fix ticket: blocked on `invariant-register-outgrows-word-cap`. `docs/lens-constraints.md` § Row-local checks already carries the LENS-004 pointer that the refusal interacts with.
