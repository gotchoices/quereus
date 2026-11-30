description: Changing the key of many parent rows with "on update cascade" now moves their child rows in a few statements per foreign key instead of one per parent row, and each child follows its own parent's key change exactly once.
prereq: fk-cascade-actions-batch-per-statement
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus/src/runtime/fk-statement-batch.ts (gate no longer refuses `on update cascade`; `FkKeyBatchEntry.newKeys`; `flushCascadeUpdate`, `cascadeMovesPerStatement`, `chunkedMovesRematch`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`FkKeyMove`, `fkCascadeUpdateHead` shared by per-row and batched paths)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`createFkActionBatch` now takes the operation)
  - packages/quereus/src/util/comparison.ts (`createCollationRowComparator` accepts readonly rows)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic (section 4)
  - docs/runtime-dml.md (§ Batched FK actions), docs/sql-constraints.md (§ 7.6)
----
# Review: batch `on update cascade` as an old→new mapping per statement

## What changed

The action gate (`getBatchableFkActions`) no longer sends a parent UPDATE with an `on update cascade` inbound key to the per-row path. The other gate rules still apply, including the cycle rule, so a self-referencing `on update cascade` stays per row.

- **Collection.** `createFkActionBatch(parentTable, operation, fks)` gives each update-cascade entry a `newKeys` map. `accumulateFkBatchKeys` stores the NEW tuple (from the stored NEW image the executor already passes) under the same serialized OLD key. Dedup is first-wins, as before.
- **Statement text.** `fkCascadeUpdateHead` (foreign-key-actions.ts) builds the SET for both paths:
  - One move: `UPDATE child SET a = ?, b = ?`, byte-identical to the old per-row statement.
  - Several moves on a one-column key: a simple CASE, `fk = case <op> when ? then ? … else fk end`.
  - Several moves on a composite key: a searched CASE per column. This only happens in the overlap fallback, because composite keys otherwise go one move per statement.
  - The `where` is the existing `batchedKeyMatch` over the OLD keys.
- **Chunking.** `cascadeMovesPerStatement`: at most **64** moves per statement for a one-column key (not 512; see measurements), and 1 for a composite key, matching `actionKeysPerStatement` as the prereq's review asked. Chunks are padded to powers of two.
- **Overlap guard.** `chunkedMovesRematch` checks one direction only: an earlier chunk's NEW key equal to a later chunk's OLD key, under `FkColumnMatch.keyEquality` (value identity when undefined, so `1` equals `1n`). Only that direction can move a child twice; a NEW key equal to an *earlier* chunk's OLD key is harmless. When it finds such a pair, the whole mapping goes as one statement (padded). A tripwire `NOTE:` at the call site records the O(children × N) cost and the two-pass alternative.

## Deviations from the ticket, and why

- **Simple CASE for one-column keys, max 64 moves per statement, not a searched CASE at 512.** Measured on the memory module (re-key of 2,000 parents, indexed child, median of 3):
  - Every matched child row tries CASE branches in order. The searched form cost about 93 ns per branch per child row; the simple form about 21 ns.
  - Searched CASE at 512 moves per statement was *slower* than per-row with 5 children per parent: 619 ms against 502 ms.
  - Final code: 135 ms against 233 ms per-row with 1 child per parent, and 402 ms against 502 ms with 5. The floor, with `foreign_keys` off and an explicit child update, is 65 ms and 189 ms. So the cascade's own cost fell by 57% and 37%.
  - Composite keys are unchanged (72 ms against 76 ms for 500 parents), as expected for one statement per move.
  - The measurements are in the doc comment of `cascadeMovesPerStatement` and in docs/runtime-dml.md.
- **Directional guard instead of "any NEW equals any OLD".** The symmetric test would trip on an ordinary "shift down" re-key (`set id = id - 1`, scanned ascending). That statement passes the parent's row-by-row uniqueness check, and the symmetric test would push it onto the quadratic one-statement path for no reason.
- **Composite-key fallback kept as one statement, not per-row order** (the prereq review allowed either). This keeps the documented "each child moves once" rule the same for all key shapes. The cost is in the `NOTE:`.
- **Overlap is more reachable than the ticket assumed.** Quereus accepts a foreign key that references a **non-unique** column. With `p(id integer primary key, code integer)`, a child `references p(code) on update cascade`, and `update p set code = code + 1` over 2,000 rows:
  - Batched (this ticket): every child shifts by one, in about 2 s through the one-statement fallback.
  - Today's per-row path: piles the children onto the last key in O(n²) child writes and ended with `Maximum call stack size exceeded` after 25 s. I saw this by forcing the per-row path with a temporary hook, since removed.
  - Nothing was filed. Whether to reject foreign keys to non-unique parents (SQLite raises "foreign key mismatch") is a separate question, and the reviewer may want to file it.

## Tests

- **Added** (section 4 of `41-fk-cascade-conflict-and-self-ref.sqllogic`): a composite key `(k, r text collate nocase)` over a BINARY `unique (k, u)` parent, with `update … set u = case u when 'a' then 'C' when 'c' then 'd' end`. It expects child `'a'` → `'C'` and child `'c'` → `'d'`. This pins the documented "each child moves once" rule from § 7.6, and it covers the guard, the composite fallback statement (searched CASE plus OR `where`), and the parent's BINARY uniqueness admitting `'C'` beside `'c'`. I confirmed it fails (child 10 ends at `'d'`) when the guard is disabled. It passes on both the memory and store modules; on store, the non-PK unique text column stays BINARY.
- The existing section 4 re-key (`id = id + 100`, three parents) now runs the one-column simple-CASE path. The existing section 3 test (cascade into a RESTRICT grandchild) still errors and rolls back.
- No unit test for `chunkedMovesRematch`. The sqllogic test exercises it end to end, and the helper is not exported.
- Runs:
  - `yarn workspace @quereus/quereus test`: 11204 passing, 23 pending.
  - `yarn workspace @quereus/quereus lint`: clean.
  - FK logic files under `--store` (`node test-runner.mjs --store --grep "41-fk|41.9-fk|41-foreign|51.85|55.1|41.1-fk|41.16"`): 9 passing.
  - The full `yarn test:store` was **not** run.

## For the reviewer to probe

- Is the simple CASE (`case <op> when ? …`) really equivalent to `<op> = ?` for every key type? The claim rests on `buildCaseMatcher` sharing operand routing with `=`. Probe temporal keys, mixed numeric storage (integer vs real), and a `collate` operand (`case "r" collate "nocase" when ?`).
- Is the CASE's result type ever a problem? Its THEN branches are untyped parameters and its ELSE is the column. Tests pass, but a declared-type child column with conversion (date, json) was not specifically exercised.
- Large overlapping re-keys build one statement with N branches (padded to a power of two), cached in the internal statement LRU. Its memory and compile cost were not measured past 2,000 moves. 12,000 moves on the searched form took about 90 s (quadratic) without overflowing the stack.
- The per-row path keeps the double-move behaviour for the shapes that still run row by row (self-referencing cascade, `on conflict replace` tables, lens writes, upsert `do update`). The docs mention it implicitly.
- `tickets/.garden-report.md` shows as modified in the working tree; that change is not from this ticket.
