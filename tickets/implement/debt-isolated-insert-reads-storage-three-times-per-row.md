description: Inserting many rows into a stored table looks each row up in storage three separate times, one after another, so bulk inserts are slow and a test that inserts 2,500 rows can exceed its time limit on a busy machine. Look the rows up in groups at commit, and drop the lookup that repeats an earlier one.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/src/vtab/table.ts                                       # new optional VirtualTable method; UpdateArgs.trustedWrite doc
  - packages/quereus-isolation/src/flush.ts                                  # applyOverlayToUnderlying: the per-row existence loop
  - packages/quereus-isolation/src/pk-probe.ts                               # probeRowByPk (single-key path, kept)
  - packages/quereus-store/src/common/store-table-base.ts                    # readEffectiveRowsByKeys, encodeDataKey, pendingRowFor (private), pendingDataOps (private)
  - packages/quereus-store/src/common/store-table.ts                         # update(), insert arm: the third read
  - packages/quereus-isolation/test/flush-probe-ordering.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts                       # home for the read-count test
  - packages/quereus-store/src/testing/kv-counting-store.ts                  # CountingKVStore, createCountingProvider
  - packages/quereus/bench/reference/mutation.json                           # checked-in read counts that will change
  - docs/design-isolation-layer.md                                           # Phase-1 invariant; "Hand-built FilterInfo" bullets
  - docs/benchmarking.md                                                     # "30 000 singleGets for 10 000 inserted rows"
difficulty: medium
repro: verified (read count); the timeout itself was not reproduced
----
# Batch the commit-time existence lookups and drop the repeated one

"Isolation layer" is `packages/quereus-isolation`: it stages a transaction's writes in an in-memory overlay table and, at commit, copies them into the real ("underlying") table. That copy is "the flush".

## Reproduction

Through `createIsolatedStoreModule` over `createCountingProvider`, on `create table t (id integer primary key, v integer) using store`, counted on `main.t` after a `reset()`:

| Step | `getCount` | `getManyCalls` |
|---|---|---|
| Autocommit insert of 600 rows | 1800 | 0 |
| Same insert in `begin`: staging | 600 | 0 |
| ... its `commit` | 1200 | 0 |
| `commit` of an update of 1,201 rows | 2402 | 0 |

A `timespan` primary key gives the same counts. On LevelDB, section 6b of `01.9-query-expr-dml.sqllogic` issues 7,502 `get` calls per 2,500-row insert. Each waits for a worker thread before the next starts, so wall time follows machine load while CPU barely moves: 3.4 to 4.6 s for the file alone, 9.2 to 10.3 s with eight copies running. That is the best-supported cause of the two store-mode timeouts seen on 2026-12-24; it was not observed directly.

The three reads per inserted row:

1. Staging: `IsolatedTable.checkMergedPKConflict` -> `getUnderlyingRow`. **Keep.** A conflict must be reported at the row that causes it.
2. Flush: `applyOverlayToUnderlying` awaits `rowExistsInUnderlying` per live row to choose insert or update. **Batch.** It cannot reuse read 1, because another connection can commit in between.
3. Flush: the insert arm of `StoreTable.update` calls `store.get(key)` when `trustedWrite` is set, only to throw if a row exists. **Drop**, with the replacement check below.

## Design

### An optional batched key lookup on `VirtualTable`

```ts
/**
 * The rows currently stored under each of `pks` (values in primary-key order), as this
 * transaction sees them: result[i] answers pks[i], undefined when there is no such row.
 * Exact, unlike query(): never a superset. The caller bounds pks.length.
 * The method's presence is the capability; without it the caller looks keys up one at a time.
 */
getRowsByPrimaryKeys?(pks: readonly (readonly SqlValue[])[]): Promise<(Row | undefined)[]>;
```

This follows `getUniqueConstraintIndex`, an existing optional method the isolation layer calls on the underlying table and whose presence is the capability.

- `StoreTable` implements it as `encodeDataKey` per key plus the existing `readEffectiveRowsByKeys`.
- `MemoryTable` does not: its reads make no storage round trip. Modules outside this repo, Lamina included, keep the single-key path until they choose to add it.
- `IsolatedTable` must not forward it to its underlying table. That would skip the staged rows.

**Why not a list-of-keys `FilterInfo` through `query()`.** A hand-built `FilterInfo` was never negotiated, so the isolation layer cannot tell whether a module serves one correctly; `scanMultiSeekPrimary` throws for TIMESPAN and JSON keys. The direct method has no such gap. Stored key values always have exact key bytes, so TIMESPAN and JSON keys batch too.

### Flush

Before the first write, resolve existence for all live entries:

- With `getRowsByPrimaryKeys`: call it on slices of 256 keys (the store's `ROW_RESOLUTION_BATCH` value; use a constant local to the isolation package). Keep only the yes/no answer, so no more than one slice of decoded rows is held.
- Without it: the present `probeRowByPk` loop, unchanged.

Check every returned row's key with `PkEquals`. The contract is exact, so a row with a different key, or a result of the wrong length, throws an INTERNAL error. Do not read a mismatch as "absent": that would insert over a row that exists.

### Replacing the third read

The second read already answers the question: same key bytes, same store, same flush. Reads 2 and 3 could differ only if the flush's key equality disagreed with the store's key bytes, and the `PkEquals` check above now reports that. A trial of 12 cases ('a' against 'A' on text, `collate binary`, `any` and `collate rtrim` keys; committed first, same transaction, same statement) found no case where the third read raised its error.

In the trusted insert arm, replace `store.get(key)` with a check of this transaction's pending writes only (`pendingRowFor(pendingDataOps(store), key)`, both private in `StoreTableBase` today). A pending put at that key means two flushed rows share one stored key; throw the same INTERNAL error. This costs no read, and it catches a case the present committed-only read misses. A pending delete or no pending entry proceeds as an insert.

**What is given up:** another process writing the same key between the flush's lookup and its write (two browser tabs on one IndexedDB database, say) could be caught by the third read. It never closed that gap, since the same write could land after it and before the commit. Say so in a `NOTE:` at the site.

Rewrite the insert arm's long comment and the `trustedWrite` doc in `UpdateArgs` to match: the caller has already decided insert or update.

## Expected result

- 600-row autocommit insert: 600 single reads, plus 3 `getMany` calls carrying 600 keys. A 2,500-row insert: about 2,500 single reads plus 10 batches, down from 7,502.
- An updated row's flush drops from two single reads to one. The remaining one, in the update arm, supplies the old row for index upkeep and the change event; leave it.
- `CountingKVStore.getMany` also advances `getCount`, so single reads are `getCount - getManyKeyCount`.

## Constraints

- A table is never read by the flush once the flush has begun writing it. Batching must stay ahead of the first write.
- Do not raise the 30 s limit, skip the file in store mode, or cut section 6b below the 2,000-row cache threshold it exists to pass.
- Stored bytes, fixtures and migrations are unaffected.

## TODO

- Add `getRowsByPrimaryKeys` to `VirtualTable` with its contract, and update the `trustedWrite` doc.
- Implement it on `StoreTable`.
- Use it in `applyOverlayToUnderlying`, with the key check and the single-key fallback.
- Replace the third read with the pending-write check and rewrite the comment there.
- Test in `isolated-store.spec.ts`: the read counts above for a multi-row insert. Include an update of existing rows in the same transaction, so a wrong "exists" answer fails on row contents as well.
- Test in `flush-probe-ordering.spec.ts`: the batched path also reads before the first write. The existing tests keep covering the single-key path, because the memory table does not offer the new method.
- Update `docs/design-isolation-layer.md` (Phase-1 invariant, and the "three primary-key probes" bullet) and the bulk-insert figure in `docs/benchmarking.md`.
- Build, then run the tests of `quereus-isolation` and `quereus-store`, `yarn test`, `yarn lint`, `yarn typecheck`, and `yarn test:store`, which reads the built `dist`. After the build, the test suites do not depend on each other.
- Run `yarn bench:gate`. It will report changed `store-mem` counts in `mutation.json`: `bulk-insert-10k`, `single-row-insert-1k` and `update-where-1k` at least. Check each is explained by this change, then record them with `yarn bench:accept --reason "..." --allow-dirty` (the runner commits later, so the tree is dirty). Run the gate when no other suite is running, because it also checks timing ratios.
- Update the `01.9-query-expr-dml.sqllogic` entry in `tickets/.pre-existing-known.md` with the outcome.
