description: Once the planner can look up a list of multi-column keys through an index, let the persistent store module do the same, and switch the bulk foreign-key delete/update path to send composite keys in large batches instead of one statement per key.
prereq: or-of-key-tuples-seek
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus-store/src/common/store-module-access-plan.ts (`resolveEqualityPins`, `resolvePrimaryKeyPins`, `firstRoleFilterIndex`, `EQ_OR_IN_OPS`, `tryIndexAccessPlan`, the PK multi-seek arm, `MAX_MULTI_SEEK_KEYS`)
  - packages/quereus-store/src/common/store-table-scan.ts (`scanMultiSeek`, `scanMultiSeekPrimary` — read only: secondary multi-seek already serves keys narrower than the index; the primary one requires whole keys)
  - packages/quereus/src/vtab/best-access-plan.ts (`resolveEqualityPrefix`, from the prereq)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`actionKeysPerStatement`, the `batchedKeyMatch` `NOTE:`, the `flushCascadeUpdate` `NOTE:`, `cascadeMovesPerStatement` doc comment)
  - packages/quereus/test/logic/41.9-fk-restrict-batched.sqllogic, packages/quereus/test/logic/41-foreign-keys.sqllogic (existing FK batch coverage)
  - docs/runtime-dml.md (§ Batched FK actions, § Batched RESTRICT), docs/store.md (access-planning paragraph, line ~442)
----
# Store module seeks key tuples; FK batches send composite keys wide

Split from plan ticket `fk-batch-multi-key-match-seeks` (the cash-in of arm 2). Assumes `or-of-key-tuples-seek` has landed: the `TUPLE_IN` constraint, the extractor collapse of `(a = ? and b = ?) or …`, the shared `resolveEqualityPrefix` helper, the memory module's claim and the access-path rule's tuple seek-key builder.

## Store module

Adopt `resolveEqualityPrefix` in place of `resolveEqualityPins`' pick/product loop, so the store claims a `TUPLE_IN` with the same positional rule the engine uses and counts its tuples once:

- **Secondary indexes** (`tryIndexAccessPlan`): a whole or partial `TUPLE_IN` over the leading index columns becomes a multi-seek; `seekKeyCount` (the `inCount` priced against `MAX_MULTI_SEEK_KEYS`, 1000) is the tuple count times any other dimensions, not a per-column product. The runtime already handles seek widths narrower than the index.
- **Primary key**: the PK multi-seek arm requires every PK column pinned (`resolvePrimaryKeyPins`, and `scanMultiSeekPrimary` throws otherwise). A `TUPLE_IN` covering the whole PK seeks; one covering only part of it does not (the PK prefix arm stops before the first multi-valued pin, and the PK prefix `IN` is backlog `feat-store-primary-key-prefix-in-list-seek`), so it falls through to the secondary-index and scan arms as a multi-valued `IN` does today.
- The store's own `firstRoleFilterIndex` users for range roles must still see a `TUPLE_IN` column as carrying an equality (so a range beside it is not offered on that column), consistent with the memory module's `blockedByUnservedEquality`.

## Foreign-key batch

- `actionKeysPerStatement`: return `ACTION_BATCH_CHUNK_MAX` for composite keys too (the function then collapses to the constant; inline it if nothing else reads it), and rewrite its doc comment.
- Delete the `batchedKeyMatch` `NOTE:` (both planner gaps closed); keep a one-line comment saying the OR form is collapsed to a key-tuple seek by the extractor, so the next reader knows why its shape matters.
- `flushCascadeUpdate`'s `NOTE:` says "a composite key's OR-of-conjunctions `where` scans the whole child table": drop that clause. Leave `cascadeMovesPerStatement` at one move per statement for composite keys — the limit there is the searched-CASE mapping cost (see its doc comment), not the `where`; say so in the comment where it now cites `actionKeysPerStatement`.
- The RESTRICT batch (`flushParentRestrictBatch`) needs no code change: its 500-key OR now seeks on indexed children on both bundled modules and still scans once per chunk on unindexed ones.

## Edge cases & interactions

- **Child indexed on a strict prefix of the FK** (`(a)` for a key `(a, b)`) or with the FK columns leading a longer index (`(a, b, z)`): must seek (projected keys, OR re-checked) rather than scan. Measure one of these as well as the full-index case; a regression here against today's one-key-per-statement path is the main risk of the flip.
- **Unindexed child**: one scan per chunk instead of one per key — a win; no change in correctness.
- **Mixed collations / cross-type children**: when the FK's collation differs from the child column's, the match carries `collate` and the extractor's collation gate declines the collapse, so the OR scans the child per chunk. That is a regression against per-key statements only when an index exists that the per-key `=` could seek under the FK collation. Check whether the per-key path seeks in that case (it may decline for the same collation reason); if it does, keep `actionKeysPerStatement` at 1 for keys whose `FkColumnMatch` carries a collation, and record the reason in a `NOTE:`. Cross-type keys (`cast(? as T)` values) must still collapse — the extractor treats a cast of a parameter as a dynamic value; verify with EXPLAIN on one cross-type composite case.
- **Padding**: chunks repeat their last key to a power of two; the rule/runtime dedup keeps repeats from costing a seek each.
- **Self-referencing / cyclic DELETE cascade** with a composite key: deeper levels now go wide too. Covered by the existing FK logic files; run them.
- **Statement-level semantics** are unchanged by chunk size (docs/runtime-dml.md § Batched FK actions); the action set per statement is the same rows.

## Notes from `or-of-key-tuples-seek` (what landed, and what it measured)

- **Planning cost of a wide OR.** Planning a 512-branch `(a = ? and b = ?) or …` over a 40,000-row memory table took about 340 ms (64 branches: 14 ms; 256: 60 ms), whether or not it seeks; a non-collapsible OR of the same size took about 620 ms. The growth is in `predicate-normalizer.ts` `collectAssociative` (re-flattens the whole subtree at every OR level, O(n²); `NOTE:` at the site) and `fingerprintExpression`. If the acceptance measurement loses, this is a likely cause: check whether the FK batch re-plans each chunk, and either fix the normalizer flatten or keep chunks smaller.
- **`resolveEqualityPrefix` returns filter indexes** (`picks`, one per pinned key column), not column indexes as `resolveEqualityPins`' `cols` does; a `TUPLE_IN` picked for several columns appears once per column there and counts its tuples once in `seekKeyCount`.
- **Isolation overlay.** `IsolatedTable.buildMultiSeekWindowMatcher` now matches a multi-seek's staged rows against whole keys (it used to read one value set per column, which admits the cross product). That was required for the memory module under isolation and covers the store under isolation too once it serves `TUPLE_IN`.
- **Scalar CSE** no longer hoists a column-versus-literal/parameter comparison (or an AND/OR of them), so literal key lists with repeated values reach the extractor. The FK batch binds parameters and was never affected.

## Tests

No new test file expected: the existing FK logic files (`41-foreign-keys.sqllogic`, `41.9-fk-restrict-batched.sqllogic`, and the cascade files they sit beside) cover correctness at any chunk size, and the prereq pins the plan shape. Add one composite-key cascade case to the existing FK logic file only if none deletes several parents of a composite key in one statement (check first). Run `yarn test` and `yarn test:store` (this ticket changes store planning).

## Acceptance (measure, record in the handoff)

Built package, memory module and LevelDB store: composite `on delete cascade` key, parent with 4,000 keys, child of 40,000 rows indexed on `(a, b)`; `delete from p where a < 1000`. Before (one key per statement): ~255 ms on memory. Expected after: below that. Repeat with the child indexed only on `(a)`: must not be slower than the one-key-per-statement figure for the same index. If either loses, keep the old chunking for that case and say why in the ticket handoff rather than shipping a regression.

## TODO

- Store: adopt `resolveEqualityPrefix` in `resolveEqualityPins`' place; secondary-index tuple multi-seek; PK arm only for a full-key `TUPLE_IN`; range-role blocking consistent with the memory module.
- FK batch: composite keys chunk at `ACTION_BATCH_CHUNK_MAX`; update the three comments named above; the collation check from the edge cases.
- Docs: docs/runtime-dml.md § Batched FK actions (composite keys go in chunks like one-column keys; remove the 20× sentence and the ticket reference) and § Batched RESTRICT if it describes the composite probe's cost; docs/store.md access-planning paragraph (key-tuple multi-seek).
- Run `yarn build`, `yarn test`, `yarn test:store`, `yarn lint`; measure the acceptance cases.
