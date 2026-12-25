description: Inserting many rows into a stored table looks each row up in storage three separate times, one after another, so bulk inserts are slow and a test that inserts 2,500 rows can exceed its time limit on a busy machine.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus-isolation/src/flush.ts                                  # applyOverlayToUnderlying: one awaited existence lookup per staged row
  - packages/quereus-isolation/src/isolated-table.ts                         # checkMergedPKConflict -> getUnderlyingRow: one lookup per inserted row
  - packages/quereus-isolation/src/pk-probe.ts                               # probeRowByPk, used by both
  - packages/quereus-store/src/common/store-table.ts                         # update, insert arm: reads the key again on a trusted write
  - packages/quereus-store/src/common/store-table-base.ts                    # readEffectiveRowsByKeys: the existing batched read
  - packages/quereus-store/src/common/store-table-scan.ts                    # scanMultiSeekPrimary: reaches the batched read from a query
  - packages/quereus-isolation/test/flush-probe-ordering.spec.ts
  - packages/quereus/test/logic/01.9-query-expr-dml.sqllogic                 # section 6b, the 2,500-row insert
  - docs/design-isolation-layer.md                                           # Phase-1 invariant
difficulty: medium
repro: timeout not reproduced; the read count and how it scales with load are measured
severity: cosmetic
likelihood: normal-use
----
# An insert through the isolation layer reads storage three times per row

## Failing test

`packages/quereus/test/logic.spec.ts`, `SQL Logic Tests (Store Mode)` > `File: 01.9-query-expr-dml.sqllogic` > `should execute statements and match results or expected errors`, run by `yarn test:store`:

```
Error: Timeout of 30000ms exceeded. ... (packages\quereus\test\logic.spec.ts)
"after each" hook: Error: Timeout of 10000ms exceeded.
```

Seen twice on 2026-12-24, both times on a machine running several other suites. No assertion failed. It passes when rerun, so there is no failure to reproduce on demand.

## Measured (2026-12-24, LevelDB provider under the isolation layer, built `dist`)

A script ran the file's statements outside Mocha and counted calls on `LevelDBStore`. The two inserts of section 6b (`nl_src`, then `nl_w`, 2,500 rows each) issue 7,502 `get` calls each. The section makes about 15,040 of the file's 15,370 storage calls.

| Copies running at once | Wall time, whole file | Section 6b | Everything else | CPU |
|---|---|---|---|---|
| 1 | 3.4 to 4.6 s | 2.6 to 3.9 s | 0.7 to 0.8 s | 2.8 to 2.9 s |
| 4 | 6.1 s | 4.8 to 4.9 s | 1.3 s | 3.2 to 3.6 s |
| 8 | 9.2 to 10.3 s | 7.7 to 8.4 s | 1.4 to 1.9 s | 3.5 to 4.1 s |

CPU grows by less than half while wall time more than doubles. The rest is waiting. Under Mocha the test body alone took 3.4 and 5.3 s; the 14 to 17 s in the original report includes loading the modules.

## Where the three reads come from

1. `IsolatedTable.checkMergedPKConflict` looks the key up in the committed table when the row is staged.
2. `applyOverlayToUnderlying` looks it up again at commit, to choose between insert and update. It awaits one lookup per row.
3. `StoreTable.update` reads it a third time in the insert arm. On a trusted write the only use of the answer is to raise an internal error if the row exists.

`backlog/debt-store-write-counters` cites the same three reads per inserted row for the bulk-insert benchmark.

## Root-cause hypothesis

Each read is a separate asynchronous LevelDB call that waits for a worker thread before the next starts. 15,000 waits in sequence need only about 1.7 ms of extra delay each to add 25 s. The timeout itself was not observed under instrumentation, so this is the best-supported cause, not a proven one.

## Suggested direction

The second read is the simplest to batch: all of a flush's existence lookups already happen before its first write, so they can go down in groups. `StoreTableScan.scanMultiSeekPrimary` already turns a list of primary keys into batched `getMany` calls. The third read repeats the second within one flush and could be answered by it. The first is per statement row, because a conflict must be reported at the row that causes it, so expect it to stay. That would leave about one read per row plus a few batches.

## Design constraints

- Keep the flush's rule that a table is not read once the flush has begun writing it (`flush-probe-ordering.spec.ts`).
- Lamina also runs under this layer, and an underlying module need not support a list-of-keys lookup. Keep the single-key path for modules that do not.
- `scanMultiSeekPrimary` refuses keys with a semantic-ordering column (TIMESPAN, JSON). Those need the single-key path too.
- Every returned row's key must still be verified with `PkEquals`. A wrong "exists" answer turns an insert into an update of a missing row and loses it.
- Another connection can commit between staging and flush, so the first read cannot stand in for the second.
- The third read is a deliberate check that fails loudly if the flush misroutes a row. Keep an equivalent check, or record why the second read makes it unnecessary.
- Do not raise the 30 s limit, skip the file in store mode, or cut section 6b below the 2,000-row cache threshold it exists to pass.
- Cross-cutting: stored bytes, fixtures and migrations are unaffected. The `store-mem` read counters in the bench baselines will change, and `docs/design-isolation-layer.md` describes the per-row lookup.

## Done when

A 2,500-row insert issues materially fewer than 7,502 separate reads, checked by a call count and not by a time.
