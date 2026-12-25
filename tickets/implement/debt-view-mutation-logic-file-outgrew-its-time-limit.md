description: One very long test file for writing through views takes about half its time limit on a healthy machine, so it fails whenever the machine is busy. Split it into ten shorter files.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - packages/quereus/test/logic/93.4.1-view-mutation-partial-unique-cardinality.sqllogic
  - packages/quereus/test/logic/06.3.4-view-info.sqllogic
  - packages/quereus/test/logic/43.3-nullable-primary-key.sqllogic
  - packages/quereus/test/logic/53-reserved-tags.sqllogic
  - packages/quereus/test/logic/93.2-view-mutation-pending.sqllogic
  - packages/quereus/test/plan/cte-dml-plan-shape.spec.ts
  - packages/quereus/test/property.spec.ts
  - packages/quereus/test/quereus/view-mutation-substrate.spec.ts
  - packages/quereus-store/test/store-row-count-to-planner.spec.ts
  - packages/quereus/test/README.md
  - docs/invariants.md
  - tickets/backlog/1-view-returning-join-insert.md
  - tickets/.pre-existing-known.md
difficulty: easy
repro: verified
----
# Split `93.4-view-mutation.sqllogic`

`packages/quereus/test/logic.spec.ts` runs each `.sqllogic` file as one test with one time limit: 15 s in memory mode, 30 s in store mode. This file has 4,944 lines and 439 tables. On a busy machine its store-mode run passed 30 s with no assertion failing. The cost grows faster than the length: every table stays registered until the file ends, and each later begin, savepoint and commit is sent to all of them. Splitting removes that extra cost because each file starts with a fresh database.

## The cuts (prototyped and run)

Line ranges refer to the file at `f97675149`, where it has 4,944 lines. Each range starts at a section's opening `-- ====` line and ends just before the next section's. All unlisted lines (1-4) are the existing header, which stays in `93.4`.

| File | Lines of the original | Store ms | Memory ms |
|---|---|---|---|
| `93.4-view-mutation` (single-source) | 1-362 | 493 | 433 |
| `93.4.2-view-mutation-inner-join` | 363-1279, 4562-4591 | 1593 | 1121 |
| `93.4.3-view-mutation-inner-join-delete` | 1280-1623 | 596 | 258 |
| `93.4.4-view-mutation-insert` (`with defaults`, removed routing tags, inner-join insert) | 1624-1794, 2332-2546 | 438 | 150 |
| `93.4.5-view-mutation-subquery-scope` | 1795-2331 | 839 | 218 |
| `93.4.6-view-mutation-returning` (`returning`, top-level column scope, `returning <q>.*`) | 2547-2863, 4501-4561 | 786 | 189 |
| `93.4.7-view-mutation-outer-join` | 2864-3392 | 820 | 335 |
| `93.4.7.1-view-mutation-null-keys` | 4629-4944 | 553 | 270 |
| `93.4.8-view-mutation-cte-and-subquery-target` | 3393-4304 | 1908 | 379 |
| `93.4.9-view-mutation-set-op-join-branch` | 4305-4500, 4592-4628 | 469 | 187 |
| **Total** | | **8495** | **3540** |
| Original, one file, same session | | 10652 | 4843 |

The two modes ran side by side, once each. The original was measured the same way immediately before. The slowest new file uses under 7% of its 30 s limit.

`93.4.7.1` is used instead of `93.4.10` because files run in name order and `93.4.10` would sort before `93.4.2`.

## What the prototype established

- All ten files pass on their own in both modes. The prototype had no header comments on the new files.
- `readSqllogicBlocks` returns 581 blocks holding SQL before and after, and the sorted lists of SQL (comments removed), params, end kind and expected value are identical.
- `logic-capabilities.spec.ts` passes over the ten files. None needs a `requires-capability` line.
- Every section also passes as its own file except two, which use tables from the section just before: 313-326 needs 300-312, and 468-486 needs 363-467. Both pairs stay together above.

## One change of condition

The original switches `foreign_keys` off at line 2872 and leaves it off from 3109 to the end. So the sections at 3393-4628 ran with enforcement off only because of an earlier section. In `93.4.8`, `93.4.9`, and the pieces moved into `93.4.2` and `93.4.6`, they now run with the default, which is on. They all pass that way in both modes. Leave it so, and do not add a pragma to restore the old state. The outer-join and null-key sections set the pragma themselves.

## References to repoint

| Site | Now held by |
|---|---|
| `06.3.4-view-info` line 213 (misspelled default name is an error at write time) | `93.4.4` |
| `43.3-nullable-primary-key` line 501 (NULL key columns) | `93.4.7.1` |
| `53-reserved-tags` line 164 (reserved-tag errors through a view) | `93.4.4` |
| `93.2-view-mutation-pending` line 30 (join update / delete / insert) | `93.4.2`, `93.4.3`, `93.4.4` |
| `93.2` line 40 (outer joins) | `93.4.7` |
| `93.2` lines 61 and 73 (`returning`) | `93.4.6` |
| `93.4.1` line 18 (the plain-unique counterpart) | `93.4.2`. Line 5 says where it was carved from and is history; adjust only if it misleads |
| `cte-dml-plan-shape.spec.ts` lines 19 and 51 | `93.4.8` |
| `property.spec.ts` lines 6423, 6536, 6540 (right-join block) | `93.4.7` |
| `view-mutation-substrate.spec.ts` line 185 | `93.4.4` |
| `store-row-count-to-planner.spec.ts` line 160 | `93.4.7` |
| `docs/invariants.md` line 1049 (VU-001 guard: view, CTE name or subquery target) | keep `93.4`, add a guard line for `93.4.8` |
| `tickets/backlog/1-view-returning-join-insert.md` `files:` | `93.4.6` and `93.4.4` |

Still correct as written: `53.1` line 9 (single-source behaviour) and `view-dependency-invalidation.spec.ts` line 76 (`par_mj`, original lines 240-267).

Two comments inside the moved text point at line numbers and need rewording: original line 274 ("the iv_v block, lines ~100", same file after the split) and line 3104 ("§ Selection rule (line ~118)", in `93.4.7` after the split; the rule is in `docs/vu-operators.md` § Selection).

## Constraints

- Move blocks verbatim. Only comments may change.
- Do not raise the time limits, skip anything, or make any part memory-only.
- No new test is needed.
- The corpus ships in the npm package. A downstream project that lists `93.4-view-mutation.sqllogic` by name will see the new files as additional ones; mention that in the handoff.

## TODO

- Keep a copy of the original outside the repository for the comparison, then create the nine new files and trim `93.4` with a small script that uses the line ranges above. Check first that the original still has 4,944 lines and that each range starts on a `-- ====` line.
- Give each new file a short header: its subject, and the other `93.4.x` files as the place for the rest.
- Compare blocks before and after with `readSqllogicBlocks` from `packages/quereus/test/sqllogic-blocks.ts`: 581 blocks holding SQL, identical once sorted.
- Repoint the references and reword the two line-number comments. Finish with `git grep -n '93\.4'` and check each hit.
- Add one bullet to `packages/quereus/test/README.md` § Logic-test conventions: a file is one test with one time limit and its tables stay registered until it ends, so split a file by section (decimal sub-number) when it grows past roughly 1,000 lines.
- Update this file's entry in `tickets/.pre-existing-known.md`: the split has landed, so a timeout in any `93.4.x` file is a new problem.
- Run the `93.4` files in both modes, then `yarn test`, `yarn test:store` and `yarn lint`. To run only these files: `node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js packages/quereus/test/logic.spec.ts --grep "File: 93\.4"`, with `QUEREUS_TEST_STORE=true` for store mode.
