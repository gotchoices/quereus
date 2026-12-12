description: A benchmark-harness test used to fail whenever the machine was busy, because it counted how many calls fit into five real milliseconds; it and two similar tests now use the simulated clock the rest of the file already uses, so they give the same result at any load.
files:
  - packages/quereus/test/bench-calibration.spec.ts   # the only code change: three tests rewritten, two doc comments reworded
  - packages/quereus/bench/lib/calibrate.mjs          # unchanged; read only, to confirm each loop's exact behaviour on the virtual clock
  - tickets/.pre-existing-known.md                    # the entry for this failure removed
difficulty: easy
repro: verified

# Bench-calibration tests no longer assert real wall-clock time

Three tests in `packages/quereus/test/bench-calibration.spec.ts` now drive `calibrate.mjs`'s loops with the file's existing `virtual(perCallMs)` clock instead of the real one, and assert exact counts. No test was added, removed, skipped, or given a looser bound; every replaced assertion is a strictly stronger statement of the same claim.

## What changed, and what each rewritten test verifies

| Test | Was | Now | What it verifies |
|---|---|---|---|
| warmUp "keeps calling a fast function until the duration target is met, not a call cap" | `warmUp(free, FAST)` on the real clock, `calls > 1000` plus a real-elapsed floor | `virtual(1 / 256)`, `calls == FAST.warmupTargetMs / perCall` (= 1280), bracketed by `minWarmup` and `maxWarmup`; the real-clock elapsed floor kept verbatim as a second block | That warmup's loop is governed by the duration target, not by any call cap — exactly 1280 calls at 1/256 ms each bring the clock to exactly the 5 ms target. The bracket assertions prove 1280 came from the elapsed check, not from `minWarmup`/`maxWarmup`. The retained real-clock block is still the file's only check that `warmUp` on its *default* clock does not return before the target has elapsed |
| warmUp "respects maxWarmup as a backstop on a free function" | real clock, config `{ maxWarmup: 10, warmupTargetMs: 10_000 }`, `calls == 10` | same config, `virtual(1 / 256)`, `calls == 10` | That `maxWarmup` ends the loop. At 1/256 ms a call the 10 000 ms target is 2 560 000 calls away, so 10 can only have come from the cap |
| sizeBatch "terminates at maxBatch on a function too fast to ever clear the minimum" | real clock, `batch == 64` and `perCallMs >= durationFloorMs` | `virtual(0)`, `batch == 64` and `perCallMs == FAST.durationFloorMs` | That `maxBatch` wins over `minSampleMs`, and that the zero-elapsed duration floor is applied. On a clock that never advances the floor path runs on every execution rather than only when the real clock happened to repeat a reading, and `perCallMs` is the floor exactly |

Two doc comments were reworded to stay accurate: `free` no longer claims to be the degenerate input the duration floors exist for (`virtual(0)` is, now), and `virtual`'s comment says that a per-call cost of 0 gives a clock that never advances, and that the real-elapsed tests "keep reading the real clock" rather than "keep using `costing`" (the warm-up floor uses `free`). The file header comment, which states the clock rule being applied, was left as written — it is still accurate.

No test was added: every change rewrites an existing test in place, so the bar in *Tests must pay for themselves* is not engaged.

## Validation performed

- `yarn workspace @quereus/quereus run test:single packages/quereus/test/bench-calibration.spec.ts` — **45 passing** (24 under `bench/lib/stats.mjs`, 21 under `bench/lib/calibrate.mjs`), the same count as before, in 103 ms.
- `yarn workspace @quereus/quereus run lint` — clean, exit 0. This is the pass that type-checks test files, so the three-argument `warmUp`/`sizeBatch` call sites are checked against the module's JSDoc signatures.
- `tickets/.pre-existing-known.md` line 6 (the entry for this failure) deleted; the four header lines and the other two entries are intact.
- `tickets/.pre-existing-error.md` did not exist, so nothing was deleted there.
- Per the ticket's explicit instruction, the regression outcomes were confirmed by reading the loops in `calibrate.mjs`, not by mutating it: a 50-call warmup cap gives 50 where 1280 is expected; a `warmUp` missing its `calls < maxWarmup` check gives 2 560 000 where 10 is expected; a `sizeBatch` missing its outer `Math.max(…, durationFloorMs)` gives `0.0001 / 64` where `0.0001` is expected. No load was generated and no process was killed.

## Things a reviewer should check, honestly flagged

- **The exactness claims rest on binary-float reasoning, not on a run that would catch a near miss.** 1280 and 10 are asserted with `equal`, and they pass — but the reason they are *safe* is that 1/256 is a power of two, so `k / 256` is exact up to 5. The ticket warns that `virtual(0.004)` yields 1251 rather than 1250 for the same reason. Worth re-deriving rather than taking on faith.
- **`perCallMs` is compared with `equal` against `FAST.durationFloorMs`.** That is sound only because `Math.max(0.0001 / 64, 0.0001)` returns its second argument — the same double, not a recomputed one. A future change that, say, rounded `perCallMs` would break this assertion for a reason unrelated to the behaviour under test.
- **The real-clock elapsed floor now sits inside a test whose name is about the call count.** The test does two things: the exact virtual count, and the real-clock floor retained from the old test. Splitting it would be defensible; it was kept as one test because the ticket specified keeping those three lines in place and because both assertions are about the same claim (the loop is duration-governed). A reviewer may prefer two tests.
- **Rows 3 and 5 were not observed failures.** Only the duration-target test was seen to fail (509 calls observed where >1000 was asserted). The other two were converted because they are policy tests containing a ceiling, which the file's stated rule excludes regardless of headroom, and because conversion makes each exact. If a reviewer disagrees with that reading of the rule, those two conversions are the ones to argue about — they are still strict improvements, but they were not forced.
- **Nothing in `calibrate.mjs` changed**, so this ticket does not alter benchmark behaviour at all; `yarn bench` is not part of `yarn test` and was not run.

## Review findings from implement

Nothing parked. No tripwire was recorded and no new ticket filed: the change is confined to one spec file, the root cause named by the ticket (tests asserting a ceiling on a real-clock measurement) is fully resolved for every test in the file, and the ticket's own table enumerates the seven remaining real-clock tests with the reason each is safe to leave.
