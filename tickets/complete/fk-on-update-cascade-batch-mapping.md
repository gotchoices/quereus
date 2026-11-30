description: Changing the key of many parent rows with "on update cascade" now moves their child rows in a few statements per foreign key instead of one per parent row, and each child follows its own parent's key change exactly once.
prereq: fk-cascade-actions-batch-per-statement
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus/src/runtime/fk-statement-batch.ts (gate admits `on update cascade`; `FkKeyBatchEntry.newKeys`; `flushCascadeUpdate`, `cascadeMovesPerStatement`, `chunkedMovesRematch`)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`FkKeyMove`, `fkCascadeUpdateHead` shared by per-row and batched paths; child identifiers now quoted with `quoteIdentifier`)
  - packages/quereus/src/runtime/emit/dml-executor.ts (`createFkActionBatch` takes the operation)
  - packages/quereus/src/util/comparison.ts (`createCollationRowComparator` accepts readonly rows)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic (section 4)
  - docs/runtime-dml.md, docs/sql-constraints.md (§ 7.6), docs/architecture.md
----
# Batch `on update cascade` as an old→new mapping per statement

## What landed

A parent UPDATE with an `on update cascade` inbound key now joins the per-statement action batch (`getBatchableFkActions`), except where the other gate rules still send it row by row (self-referencing or cyclic keys, `on conflict replace` parents, lens writes, upsert `do update`). For each such key the accumulator keeps, under every OLD referenced-key tuple, the NEW tuple from the row's stored NEW image (first row wins). The flush (`flushCascadeUpdate`) issues `update child set <fk> = <mapping> where <batched match over the OLD keys>`:

- one move: `set a = ?, b = ?`, the per-row statement text;
- several moves, one-column key: a simple CASE (`case <op> when ? then ? … else fk end`), at most 64 moves per statement, padded to powers of two;
- composite key: one move per statement, except the overlap fallback below, which uses a searched CASE per column and an OR `where`.

`chunkedMovesRematch` detects an earlier chunk's NEW key equal (under the key's collation) to a later chunk's OLD key, which would move a child twice, and then sends the whole mapping as one statement. Each child therefore follows its own parent's re-key exactly once; the row-by-row path could move it again. The implementer's measurements (simple vs searched CASE, chunk size) are in the doc comment of `cascadeMovesPerStatement` and in docs/runtime-dml.md.

## Review findings

Read the implement diff (`ticket(implement): fk-on-update-cascade-batch-mapping`) before the handoff, then probed behaviour with throwaway scripts (since deleted) comparing the batched path against the per-row path, forced by giving the parent an `on conflict replace` column.

**Correctness — checked, no defect in this ticket's logic.**
- Simple CASE vs `<op> = ?` equivalence (the handoff's first probe question): `buildCaseMatcher` (runtime/emit/case.ts) builds its per-branch comparator from the same effective comparison collation and type routing as `=`. Empirically, batched and per-row gave identical child rows for: `date` keys re-dated with `date(d, '+100 days')`; `datetime` keys; an integer parent with a `real` child; bigint keys past 2^53; a NOCASE parent with a defaulted child (the `collate` operand in the CASE base); a NOCASE child over a BINARY parent; a NULL new key on a nullable unique column (children set to NULL); a mixed update where one row keeps its key.
- CASE result type (the handoff's second question): the THEN parameters are converted to the child column's declared type by the ordinary UPDATE assignment conversion, the same as the per-row `set x = ?`. Typeof of moved values matched the per-row path in every case above.
- Chunking: 200 parents re-keyed (four 64-move chunks) moved all 200 children; 200-row shift on a non-unique referenced column took the overlap fallback and shifted every child by exactly one.
- A composite-key grandchild chain (`p` → `c(id, pid)` → `g(cid, cpid)`, both `on update cascade`) cascaded two levels correctly.
- Rematch guard: the directional test (earlier NEW vs later OLD) is the right one; the same-chunk case is simultaneous by construction. `lastChunkPerKey` mutates only its own copies. Dedup first-wins matches the per-row outcome for two parent rows sharing an old key.
- `accumulateFkBatchKeys` receives `storedRow` at the update call site (dml-executor.ts), as the doc comment requires.

**Bugs found and fixed in this pass.**
- Child table and column names were interpolated as `"${name}"` without escaping embedded quotes, in `fkChildTarget`, `fkChildWriteHead` (SET NULL / SET DEFAULT) and `fkCascadeUpdateHead`. A child column named `p"id` failed every cascade with a lexer error (pre-existing in the per-row text the new head copied). Now uses `quoteIdentifier`; verified the cascade succeeds for a table `"c""x"` with column `"p""id"`, batched and single-row. No test added: a one-off quoting site, not a branching contract.

**Pre-existing defect found — filed.**
- A child whose column type differs from the parent's (text child `'1'` referencing integer parent `1`) is admitted by the child-side check and found by RESTRICT, but missed by DELETE CASCADE and UPDATE CASCADE on both the batched and the per-row path, leaving orphans. Root cause: the actions run through the internal statement cache, which prepares with an empty parameter-type map, while RESTRICT prepares normally. Filed `tickets/fix/fk-actions-miss-cross-type-children.md` (repro verified) with the class-level invariant: every parent-side site matches exactly the children the child-side check admitted.

**Specification gap — filed to blocked/.**
- The implementer flagged that foreign keys to non-unique columns are accepted. § 7.6 is silent; filed `tickets/blocked/fk-referenced-columns-must-be-unique.md` as a decision (refuse, like the SQL standard and SQLite, or document the semantics).

**Performance — measured, existing tripwire covers it.**
- The overlap fallback is quadratic, as the implementer's `NOTE:` in `flushCascadeUpdate` says: a non-unique shift of 10,000 rows took 53 s and of 20,000 rows 242 s on the memory module. No stack overflow at 20,000 (32,768 padded branches, despite the simple CASE's recursive `step`). Reachable only through a non-unique referenced key or a looser-collation key; left as the existing tripwire, and the blocked decision above would remove the main trigger. The cached one-statement text for such re-keys sits in the internal statement LRU; not measured further.

**Docs.**
- docs/runtime-dml.md and docs/sql-constraints.md were updated by the implementer and match the code. Fixed in this pass: docs/architecture.md mentioned only batched RESTRICT, now also the batched actions; docs/sql-constraints.md now says explicitly that the shapes still run row by row keep the row-by-row outcomes, including a second move of an ON UPDATE CASCADE child (the handoff's fourth item).

**Tests.**
- The added section-4 test (NOCASE composite key over a BINARY unique parent) pins the documented "moves once" rule and exercises the guard and the composite fallback statement; kept. Nothing cut. No test added for the one-column cross-chunk guard: its only trigger today is a non-unique referenced key, whose fate is the blocked decision.

**Hygiene.**
- foreign-key-actions.ts is 1000 lines (`wc -l`), about 70 added here; fk-statement-batch.ts 508. Not split in this pass; the new code is in small single-purpose functions.
- Parallel `keys` / `newKeys` maps on `FkKeyBatchEntry` could be one map of moves, but `keys` is shared with the RESTRICT batch; left as is.

**Runs.**
- `yarn workspace @quereus/quereus lint`: clean.
- `yarn workspace @quereus/quereus test`: 11204 passing, 23 pending.
- `node test-runner.mjs --store --grep "41-fk|41.9-fk|41-foreign|51.85|55.1|41.1-fk|41.16"`: 9 passing. The full `yarn test:store` was not run.
- `tickets/.garden-report.md` was modified in the implement commit; not this ticket's change, left alone.
