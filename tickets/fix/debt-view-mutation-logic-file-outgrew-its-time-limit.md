description: One very long test file for writing through views takes about half its time limit on a healthy machine, so it fails whenever the machine is busy, and should be split into several shorter files.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic                                       # 4,944 lines, 439 tables, run as one test
  - packages/quereus/test/logic/93.4.1-view-mutation-partial-unique-cardinality.sqllogic          # earlier section carved out the same way
  - packages/quereus/test/logic.spec.ts                                                           # runs each file as one test: 15 s in memory mode, 30 s in store mode
difficulty: medium
repro: verified
severity: cosmetic
likelihood: normal-use
----
# `93.4-view-mutation.sqllogic` is too long for one test

`logic.spec.ts` runs each `.sqllogic` file as a single test with one time limit: 15 s in memory mode, 30 s in store mode. That limit was set in June 2026 (`aa1179417`), when this file had 2,995 lines. It now has 4,944, almost twice the next longest (`50-declarative-schema`, 2,660).

## Failing test

`packages/quereus/test/logic.spec.ts`, `SQL Logic Tests (Store Mode)` > `File: 93.4-view-mutation.sqllogic` > `should execute statements and match results or expected errors`

```
Error: Timeout of 30000ms exceeded. For async tests and hooks, ensure "done()" is called; ...
```

## Measured (2026-12-24, 4 cores / 8 threads, other projects' builds running throughout)

| Run | Wall time of the test body | Main-thread CPU |
|---|---|---|
| Store mode, before the isolation fix below | 49.8 s | 16.2 s |
| Store mode, after it, started together with the row above | 39.8 s | 11.6 s |
| Store mode, after it, at a less busy moment | 16.4 s | 10.5 s |
| Memory mode | 7.4 s | 6.2 s |

No assertion fails in any run. No idle machine was available, so there is no idle figure.

## What has already been fixed

The triage pass fixed a real defect that made up part of the cost. The isolation layer never removed the connection of a discarded staging table from the `Database`, so every write transaction left one behind for good, and each later begin, savepoint and commit was sent to all of them. `IsolationModule.releaseOverlayTable` now removes it.

## What remains

- About 10.5 s of CPU, in proportion to the number of statements. Part of it is the begin, savepoint and commit calls sent to the two connections of each of the 439 tables, which the file never drops.
- About 9,400 small LevelDB calls. Each waits for a thread, which is quick on a quiet machine and slow on a saturated one. Synced commits were only 4 s of a 35 s run. No single kind of call grows with the length of the file.

Root-cause hypothesis: the file holds more work than one test's limit allows for. Splitting it along its section headings divides both costs. The first should also fall in total, because each file starts with a fresh database and so sends those calls to fewer tables.

## Design constraints

- Move blocks verbatim. Every statement, expected result and expected error must exist in exactly one file afterwards; check this by comparing block counts and contents before and after.
- Do not raise the 30 s limit, and do not skip or memory-only any part.
- A section may use tables created by an earlier one. Check each cut by running the new files on their own in both modes.
- Aim for each file to finish in under a third of its limit in store mode at a normal load.
- Other files refer to `93.4` by name and section: `docs/invariants.md`, `43.3`, `53`, `53.1`, `93.2`, `93.4.1`, `cte-dml-plan-shape.spec.ts`, `view-dependency-invalidation.spec.ts`, `property.spec.ts`, `view-mutation-substrate.spec.ts`, `store-row-count-to-planner.spec.ts`. Repoint each at the file that now holds the section.
- Cross-cutting: the corpus ships in the npm package, so new files must carry any `requires-capability` directive their blocks need. No format, fixture or migration change is involved.

## Not covered

`01.9-query-expr-dml.sqllogic` also timed out once in this pass, while three test processes ran on the saturated machine. It uses 3.7 s of CPU and passed when rerun, so its length is not the cause and it needs no change here.
