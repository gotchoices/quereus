description: Inserting many rows into a stored table used to look each row up in storage three separate times, one after another. It now does so once per row plus one grouped lookup for every 256 rows at commit, which makes bulk inserts faster and less sensitive to a busy machine.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/src/vtab/table.ts                                       # new optional getRowsByPrimaryKeys; trustedWrite doc
  - packages/quereus/src/vtab/capabilities.ts                                # same optional method on IsolationCapableTable
  - packages/quereus-isolation/src/pk-probe.ts                               # probeExistingPks (grouped, or one probeRowByPk per key), assertRowsAnswerPks
  - packages/quereus-isolation/src/flush.ts                                  # findEntriesInUnderlying replaces rowExistsInUnderlying
  - packages/quereus-store/src/common/store-table-base.ts                    # implements getRowsByPrimaryKeys; pendingRowFor and pendingDataOps now protected
  - packages/quereus-store/src/common/store-table.ts                         # update(), insert arm: third read replaced by a pending-write check
  - packages/quereus-store/src/common/key-builder.ts                         # buildDataKey takes readonly values (encoding.ts likewise)
  - packages/quereus-isolation/test/flush-probe-ordering.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts
  - packages/quereus/bench/reference/mutation.json
  - packages/quereus/bench/reference/store.json
  - docs/design-isolation-layer.md
  - docs/benchmarking.md
difficulty: medium
----
# Batch the commit-time existence lookups and drop the repeated one

"The flush" is the step at commit where `packages/quereus-isolation` copies a transaction's staged rows from its in-memory overlay into the real ("underlying") table.

## What changed

- `VirtualTable.getRowsByPrimaryKeys(pks)` is a new optional method: exact, positional answers for a group of primary keys. `StoreTable` implements it. `MemoryTable` and `IsolatedTable` do not.
- The flush asks for all live rows in groups of 256 before its first write, when the underlying table has the method. Otherwise it probes one key at a time, as before.
- A result of the wrong length, or a row whose key is not the one asked for, throws an INTERNAL error.
- The store's trusted insert no longer reads storage. It throws if this transaction already has a pending put at the key.

## Measured

Reads on `main.t` through `createCountingProvider`:

| Step | Before | After |
|---|---|---|
| Autocommit insert of 600 rows | 1,800 single | 600 single, 3 batches of 600 keys in all |
| Autocommit insert of 2,500 rows | 7,502 (LevelDB, from the original ticket) | 2,500 single, 10 batches |
| Commit of an update of 1,201 rows | 2,402 single | 1,201 single, 5 batches |

Time of the `01.9-query-expr-dml.sqllogic` tests in store mode, old and new code run alternately on the same tree: 2.5 and 2.7 s before and 1.7 and 1.7 s after when alone; with eight copies running, 8.2 to 11.5 s before and 5.3 to 8.6 s after (two rounds each). Other ticket runners were using the machine, and an earlier unpaired run of the new code with eight copies took 9.2 to 13.1 s, so read these as a direction, not a precise ratio. The original 30 s timeout was never reproduced, so nothing here proves it cannot recur.

## Tests added

- `isolated-store.spec.ts`, `storage reads per row written` (integer key and timespan key): 600 inserts and 100 updates in one transaction cost one single read per staged insert, 3 batches carrying 700 keys at commit, and one single read per updated row. It then checks every stored value, so a wrong insert-or-update answer fails on contents too.
- `flush-probe-ordering.spec.ts`, `asks an underlying with getRowsByPrimaryKeys once for all live rows, before the first write`: the grouped path reads before it writes and classifies each row correctly.
- `flush-probe-ordering.spec.ts`, `aborts the commit when getRowsByPrimaryKeys answers a key with another key's row`: not in the ticket's list. Added because reading a mismatch as "no such row" would overwrite a stored row.

## Validation

- Passed: build, typecheck, lint, all of `yarn test` (engine 11,527 passing, 23 pending), and all of `yarn test:store`. The store run was split into four processes that together cover every spec file: 11,520 passing, 30 pending, the same total as the memory run.
- `yarn bench:gate`: all ratio guards hold. Accepted with a reason: three rows in `mutation.json` and `commit-update-1`, `-10`, `-100`, `-1000` in `store.json`. Each change is one single read per written row moving into a batch, and one per inserted row disappearing.
- `yarn bench:gate` **still fails** on `store/catalog-rehydrate-54t`, and `yarn docs:check` **still fails** on `docs/invariants.md`. Neither comes from this ticket. Both are described in `tickets/.pre-existing-error.md`. I set the catalog row back to its checked-in value by hand after `bench:accept`, which rewrites whole files.

## Worth a reviewer's attention

- **No shipped test covers the pending-write check** in the trusted insert arm. I checked it with a throwaway script against `StoreTable.update`: a second trusted insert at one key throws, an insert after a pending delete succeeds, and neither reads storage. Reaching it through SQL would need two staged rows that encode to one stored key, which the original ticket's trials could not produce.
- The wrong-length branch of `assertRowsAnswerPks` has no test either.
- **Given up on purpose:** the third read could sometimes catch another process writing the same key between the flush's lookup and its write. It never closed that gap. Recorded as a `NOTE:` in the insert arm and in `docs/design-isolation-layer.md`.
- The group size of 256 is restated in `pk-probe.ts`, because the isolation package does not depend on the store package.
- The grouped lookup still decodes each existing row only to learn that it exists. The original ticket accepted that.
