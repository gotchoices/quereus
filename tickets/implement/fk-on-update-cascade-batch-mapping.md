description: Extend the once-per-statement foreign-key handling to "on update cascade", so that changing the key of many parent rows moves their child rows in one statement per key, with every child following its own parent's old-to-new key exactly once.
prereq: fk-cascade-actions-batch-per-statement
architecture: docs/runtime-dml.md#batched-restrict
files:
  - packages/quereus/src/runtime/fk-statement-batch.ts (from the prereq: `getBatchableFkActions` — drop its `onUpdate = cascade` refusal; accumulation and flush gain old→new pairs)
  - packages/quereus/src/runtime/foreign-key-actions.ts (`executeSingleFKAction`: the per-row cascade-update shape)
  - packages/quereus/src/util/comparison.ts (`compareSqlValues`, and `compareSqlValuesFast` with a collation function, for the overlap test)
  - packages/quereus/test/logic/41-fk-cascade-conflict-and-self-ref.sqllogic (section 4: multi-row parent UPDATE cascade)
  - docs/runtime-dml.md (§ Batched FK actions, written by the prereq)
----
# Batch `on update cascade` as one old→new mapping per statement

Follow-up to `fk-cascade-actions-batch-per-statement`, which batches `delete cascade`, `set null` and `set default` and leaves a statement with any `on update cascade` inbound key on the per-row path. This ticket removes that exclusion. All other gate rules from the prereq stay (in particular the UPDATE cycle rule, so a self-referencing `on update cascade` table stays per row).

## Design

**Collection.** For a cascade-update entry, the accumulator keeps, per distinct OLD referenced-key tuple (same dedup, MATCH SIMPLE skip and referenced-column-change skip as the other entries), the NEW tuple from the row's stored NEW image. Two parent rows cannot share an old key under the parent's own uniqueness; if two old keys are equal only under a wider FK collation (BINARY parent key, NOCASE foreign key), keep both pairs in row order — the first matching branch wins below, which is what row-by-row application does today.

**Statement shape.** Quereus has no `update … from` (pinned in `test/logic/01.7-update-from.sqllogic`), so the mapping is a searched CASE per child key column, evaluated against the child row's old values:

```sql
update child
   set a = case when (<a op> = ? and <b op> = ?) then ? when (…) then ? else a end,
       b = case when (<a op> = ? and <b op> = ?) then ? when (…) then ? else b end
 where <batched match over the same old keys>
```

`<x op>` is `FkColumnMatch.childOperand` (carries `collate` when needed), so the CASE matches exactly the rows the `where` selects; the `else` keeps any other row unchanged. A one-column key reduces to `set fk = case when <op> = ? then ? … else fk end where <op> in (…)`. Bind parameters in textual order. Chunk sizes and padding follow the prereq (power of two up to 512; a repeated pair is harmless).

**Chunk overlap.** Within one chunk the CASE is a simultaneous mapping. Across chunks it is applied in accumulation (row) order, and a later chunk would re-move a child that an earlier chunk moved only if an earlier row's NEW key equals a later row's OLD key. When the parent checks its referenced key's uniqueness row by row (the memory and store modules do), that cannot happen: the earlier row would have collided with the later row's still-present key and failed. It can happen when two keys are equal under the foreign key's collation but distinct under the parent's own uniqueness (a BINARY parent key referenced through a NOCASE foreign key: one row moves `'x'` → `'A'`, a later row moves `'a'` → `'b'`), or under a module whose uniqueness check is not immediate. Guard it exactly: before chunking, sort the OLD tuples with a tuple comparator built from `compareSqlValuesFast` with each column's key collation function (`FkColumnMatch.keyEquality`, resolved through `db.getCollationResolver()`; value identity when undefined — this also treats `1` and `1n` as equal, which `serializeKeyTuple` does not), then binary-search each NEW tuple. If any NEW tuple equals any OLD tuple, issue the whole mapping as **one** statement, unchunked. Put a tripwire `NOTE:` there: the unchunked statement evaluates every CASE branch per matched child row, so a re-key of N parents whose new keys overlap their old ones costs O(children × N); if large overlapping re-keys show up, switch to a two-pass shape (read child keys first, then update by child primary key).

**Behaviour.** Where the parent's uniqueness is checked row by row and the foreign key compares like the parent key, the batched mapping gives the same child rows as today's row-by-row cascade (the overlap argument above). In the collation-widened case it differs: row by row, a child can be moved twice (`'x'` → `'A'`, then matched again as `'a'` and moved to `'b'`); the single mapping moves each child once, from its own parent's old key to that parent's new key. The single mapping is the correct result; say so in docs/sql-constraints.md § 7.6 next to the statement-level semantics the prereq documents.

## Edge cases & interactions

- **Overlapping keys**: not expressible through a sqllogic statement on the memory module when the foreign key compares like the parent key (the parent's row-by-row uniqueness check rejects the swap or the unfavourable chain first). Verify the overlap predicate by a small unit test of the helper if you export it — mixed `1` / `1n` and a NOCASE pair, both detected as overlapping — or by inspection; no sqllogic test.
- **Multi-row re-key without overlap** (section 4 of the same file, `update mp set id = id + 100`): passes unchanged on the batched path.
- **New key containing NULL** (parent key column updated to NULL): the CASE yields NULL for those children, as the per-row `set fk = ?` does. Inspection.
- **NOCASE key, case-only re-key**: already skipped by the referenced-column-change test; never reaches the mapping. Inspection.
- **Composite key, one column changes**: every key column is still assigned from the mapping (the unchanged column maps to itself). Inspection.
- **Child row whose key matches under the collation but not byte-for-byte**: the CASE and the `where` use the same operand and collation, so the `else` branch is never taken for a selected row; the `else` is a guard. Inspection.
- **Cascade into a RESTRICT grandchild** (`update fa set id = 2` case in section 3 of the same file): the error still surfaces and the whole statement rolls back. Existing test.
- **Deeper levels**: the child UPDATE is itself a batched multi-row UPDATE; its own `on update cascade` keys batch the same way, one statement per key per level.

## TODO

- Drop the `onUpdate = cascade` refusal from `getBatchableFkActions`; carry NEW tuples in cascade-update entries.
- Build the CASE mapping statement; the overlap test and the unchunked fallback with its `NOTE:`.
- Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
- Docs: extend § Batched FK actions in docs/runtime-dml.md and § 7.6 in docs/sql-constraints.md.

## Note from the prereq's review

The review of `fk-cascade-actions-batch-per-statement` changed chunking: a composite key's keys now go **one per statement** (`actionKeysPerStatement` in `fk-statement-batch.ts`), because the OR-of-conjunctions `where` scans the whole child table (measured ~20× slower over an indexed 40,000-row child). Use the same chunker for the cascade-update mapping, so a composite key issues one `update … set a = ?, b = ? where (a = ? and b = ?)`-shaped statement per pair (the CASE collapses to a single branch). The overlap guard's "issue the whole mapping as one unchunked statement" fallback would reintroduce the scan for composite keys; for them, fall back to the per-row order of application instead, or keep that fallback and note its cost. Planner work that would let composite keys go wide again: `fk-batch-multi-key-match-seeks`.
