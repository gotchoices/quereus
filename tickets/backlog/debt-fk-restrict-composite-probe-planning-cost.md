description: Deleting many parent rows that a multi-column RESTRICT foreign key protects spends most of its time compiling the check query, because the check lists up to 500 keys in one giant OR and recompiles it for every batch; checking 1,000 keys takes about 450 ms where the delete itself takes 17 ms.
architecture: docs/runtime-dml.md#batched-restrict
files: packages/quereus/src/runtime/fk-statement-batch.ts (`RESTRICT_BATCH_CHUNK`, `flushParentRestrictBatch`, `actionKeysPerStatement` for the measured precedent), packages/quereus/src/planner/analysis/predicate-normalizer.ts (`collectAssociative` and its `NOTE:`), docs/runtime-dml.md (§ Batched RESTRICT)
tradeoffs: Answers are already correct and the cost is per statement, not per row; a maintainer may prefer to fix the planner's handling of wide ORs (which helps every such query) rather than tune this one chunk size.
----

When a parent DELETE/UPDATE passes the batched RESTRICT gate, `flushParentRestrictBatch` probes each child table once per chunk of up to 500 keys. For a composite key the probe is `select … from child where (a = ? and b = ?) or … limit 1` with up to 500 branches, built with `db.prepare` per chunk (not the internal statement cache), so every chunk is planned from scratch.

Measured on the built package (`fk-composite-key-batch-seeks`, 2026-11-30), memory module: parent `p (a, b)` with 4,000 keys, child of 40,000 rows indexed on `(a, b)` referencing only keys the delete keeps, `delete from p where a < 1000` with `on delete restrict`:

- 500 keys per probe (today): about 455 ms (LevelDB about 830 ms).
- the same delete with no foreign key: 17 ms.
- 16 keys per probe: about 105 ms; 64 keys: about 100 ms (memory, chunk size changed by hand for the measurement only).

Planning a 500-branch key OR costs about 200 ms on the memory module. The known part of that is `collectAssociative` in `predicate-normalizer.ts`, which re-flattens the whole OR at every level (O(n²); its `NOTE:` asks for exactly this report), plus `fingerprintExpression` walking each subexpression.

Expected: a composite-key RESTRICT batch costs a small multiple of the delete itself. Two levers, not exclusive:

- **Chunk composite keys smaller**, as the action batch already does (`actionKeysPerStatement` sends composite keys 16 per statement, with the measurements in its doc comment). Unindexed children then pay more scans per statement (one per chunk), each row still testing every branch of its chunk.
- **Make planning a wide OR linear** (flatten once per AND/OR run in the normalizer, and look at `fingerprintExpression`). This also helps user-written key lists and might let the action batch's composite chunk grow, though a child index covering only part of the key re-checks the whole OR on every fetched row, which caps that chunk regardless.
