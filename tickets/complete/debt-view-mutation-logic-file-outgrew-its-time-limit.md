description: One very long test file for writing through views took about half its time limit on a healthy machine, so it failed whenever the machine was busy. It is now split into ten shorter files with the same test content.
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/test/logic/93.4-view-mutation.sqllogic
  - packages/quereus/test/logic/93.4.1-view-mutation-partial-unique-cardinality.sqllogic
  - packages/quereus/test/logic/93.4.2-view-mutation-inner-join.sqllogic
  - packages/quereus/test/logic/93.4.3-view-mutation-inner-join-delete.sqllogic
  - packages/quereus/test/logic/93.4.4-view-mutation-insert.sqllogic
  - packages/quereus/test/logic/93.4.5-view-mutation-subquery-scope.sqllogic
  - packages/quereus/test/logic/93.4.6-view-mutation-returning.sqllogic
  - packages/quereus/test/logic/93.4.7-view-mutation-outer-join.sqllogic
  - packages/quereus/test/logic/93.4.7.1-view-mutation-null-keys.sqllogic
  - packages/quereus/test/logic/93.4.8-view-mutation-cte-and-subquery-target.sqllogic
  - packages/quereus/test/logic/93.4.9-view-mutation-set-op-join-branch.sqllogic
  - packages/quereus/test/README.md
  - docs/invariants.md
  - tickets/.pre-existing-known.md
difficulty: easy
repro: verified
----
# Split `93.4-view-mutation.sqllogic`

`packages/quereus/test/logic.spec.ts` runs each `.sqllogic` file as one test with one time limit (15 s in memory mode, 30 s in store mode). The 4,944-line `93.4` file could pass 30 s on a busy machine. It is now ten files, `93.4` and `93.4.2` to `93.4.9` plus `93.4.7.1` (`93.4.10` would sort before `93.4.2`). The longest is 950 lines. No time limit changed, and no engine code changed.

## What changed

- The blocks were moved verbatim by a script that used the ticket's line ranges and checked that every original line landed in exactly one file. Each new file has a short header.
- Comments reworded in the moved text: the two that cited line numbers, and three in `93.4.2` that cited lettered cases by position ("blocks (t)/(v) further down", "single-source case (f)", "case (g)"). Those cases are now in `93.4.5`, and the comments say so.
- References in other files point at the new file that holds the subject. `docs/invariants.md` VU-001 has a second guard line for `93.4.8`. The `93.4.1` header no longer describes the old file.
- `packages/quereus/test/README.md` § Logic-test conventions has one new bullet on when to split a file.
- The entry in `tickets/.pre-existing-known.md` is now `one-off`: a timeout in any `93.4.x` file is a new problem.

## Validation

- `readSqllogicBlocks` over the original and over the ten files gives 581 blocks holding SQL each time. The sorted lists of SQL (comments removed), params, end kind and expected value are identical.
- The `93.4` files run alone: all pass in both modes. Slowest is `93.4.2` in memory mode (1.1 s) and `93.4.8` in store mode (2.8 s of the 30 s limit).
- `yarn lint`, `yarn test` and `yarn test:store` all exit 0. The store run had 11,520 passing, 30 pending and none failing.
- No tests were added; none was owed.

To run only these files: `node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js packages/quereus/test/logic.spec.ts --grep "File: 93\.4"`, with `QUEREUS_TEST_STORE=true` for store mode. The original is `git show f97675149:packages/quereus/test/logic/93.4-view-mutation.sqllogic`.

## Behaviour to know about

- The original turned `foreign_keys` off partway through and never turned it back on. The sections now in `93.4.8`, `93.4.9` and at the end of `93.4.2` and `93.4.6` therefore ran with enforcement off by accident; they now run with the default, which is on.
- The corpus ships in the npm package. A project that lists `93.4-view-mutation.sqllogic` by name, for example to skip it, will see nine additional files.

## Review findings

**Checked**

- Content: a separate comparison mapped every run of lines in the ten files back to its line range in the original. The ranges cover the whole file, each block is in one file, and order within each file is preserved. The only changed lines are the headers and the five reworded comments the implementer listed.
- State carried between sections: `pragma` statements and table dependencies. Each file runs on a fresh database and passes in both modes. The `foreign_keys` change above tests the default setting, which is the better condition, so no pragma was added.
- Comments that refer to other places ("above", "below", lettered cases, `§`): all resolve in the file they are now in, or name the right file. `93.4.1` is still the only one of these files with index DDL, as its header says.
- References elsewhere in the repository: every remaining mention of plain `93.4-view-mutation.sqllogic` (`53.1`, `view-dependency-invalidation.spec.ts`, `docs/invariants.md`) describes content still in that file. No harness or script skips it by name.
- Docs: `packages/quereus/test/README.md`, `docs/invariants.md` VU-001 and `tickets/.pre-existing-known.md` match the result.

**Validation run in review**

- `yarn lint` and `yarn test` exit 0; the `packages/quereus` suite has 11,527 passing and none failing.
- Store mode: all `93.*` files (17 passing) and the other edited files, `06.3.4`, `43.3` and `53*` (13 passing). Slowest `93.4.x` file: 2.0 s of the 30 s limit. The full `yarn test:store` was not repeated, because the change is limited to `.sqllogic` files and comments and those files were run here; the implement stage ran it in full.

**Found and done**

- Minor: none that needed an edit.
- Major: none; no tickets filed. No engine code changed.
- Tests: none added or cut. The blocks are the existing ones, moved.
- Tripwires: no new one. Several other logic files are longer than the README's guideline of about 1,000 lines. The guideline applies when a file grows, and none of them failed or timed out here, so the README bullet already records this.
