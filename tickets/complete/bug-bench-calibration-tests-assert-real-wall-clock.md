description: A benchmark-harness test used to fail whenever the machine was busy, because it counted how many calls fit into five real milliseconds; it and two similar tests now use the simulated clock the rest of the file already uses, so they give the same result at any load.
files:
  - packages/quereus/test/bench-calibration.spec.ts   # the only code change, across both stages
  - packages/quereus/bench/lib/calibrate.mjs          # unchanged; read only, to confirm each loop's behaviour on the virtual clock
  - tickets/.pre-existing-known.md                    # the entry for this failure removed
repro: verified

# Bench-calibration tests no longer assert real wall-clock time

Three tests in `packages/quereus/test/bench-calibration.spec.ts` now drive `calibrate.mjs`'s loops with the file's existing `virtual(perCallMs)` clock and assert exact counts, instead of counting how many calls fit into a real five-millisecond window. `calibrate.mjs` is untouched, so benchmark behaviour is unchanged.

The implementation landed in `ticket(implement): bug-bench-calibration-tests-assert-real-wall-clock`. The review pass added no behavioural change: it confirmed the three rewrites by measurement rather than by reading, split one test that had come to assert two separate claims, recorded one tripwire, and tightened one doc comment.

## What the three rewritten tests verify

| Test | Now | What it pins |
|---|---|---|
| warmUp "keeps calling a fast function until the duration target is met, not a call cap" | `virtual(1 / 256)`, `calls == FAST.warmupTargetMs / perCall` (= 1280), bracketed by `minWarmup` and `maxWarmup` | The warmup loop is governed by the duration target, not by any call cap. The bracket assertions prove 1280 came from the elapsed check rather than from either bound |
| warmUp "respects maxWarmup as a backstop on a free function" | `virtual(1 / 256)`, config `{ maxWarmup: 10, warmupTargetMs: 10_000 }`, `calls == 10` | `maxWarmup` ends the loop — at 1/256 ms a call the target is 2 560 000 calls away, so 10 can only be the cap |
| sizeBatch "terminates at maxBatch on a function too fast to ever clear the minimum" | `virtual(0)`, `batch == 64` and `perCallMs == FAST.durationFloorMs` | `maxBatch` wins over `minSampleMs`, and the duration floor is applied. On a clock that never advances the floor path runs every time rather than only when the real clock happened to repeat a reading, so the floor is the whole value |

## Review findings

**Checked by reading and running:** the implement diff before the handoff summary; `calibrate.mjs`'s four loops against each rewritten test; every one of the seven real-clock tests left in the file, for whether any still asserts a ceiling on a measurement; `docs/benchmarking.md` § harness tests and § file map, which describe the spec at a level the change does not alter; `tickets/.pre-existing-known.md`; the open board, for a ticket already claiming this file.

**Confirmed, not taken on faith.** The handoff flagged three claims as resting on reasoning rather than observation. All three were measured with a standalone driver and hold:

- The 1280 count is exact. Accumulating 1/256 ms 1280 times gives exactly 5, and `5 / (1/256)` is exactly 1280. The contrast case the ticket warned about reproduces: at `virtual(0.004)` the same loop gives 1251 where 1250 is the arithmetic answer, so the power-of-two choice is doing real work, not decoration.
- `Math.max(durationFloorMs / 64, durationFloorMs) === durationFloorMs` is true — the `equal` assertion on `perCallMs` compares the same double, not a recomputed one.
- Both warmUp mutations fail the new tests as predicted: a 50-call warmup cap gives 50 where 1280 is asserted, and a `warmUp` without its `calls < maxWarmup` check gives 2 560 000 where 10 is asserted. Mutation was done against a driver, not by editing `calibrate.mjs`.

**Fixed inline (minor).** The duration-target test had come to assert two claims under one name — the exact virtual count, and the real-clock elapsed floor retained from the old test. The handoff flagged this and left it; the deciding cost is diagnostic, since the real-clock half is the flake-prone half and its failure was reported under a name about call counts. Split into a second test, `honours the duration target against the real clock it defaults to`, with the same assertions. No coverage added or removed and the same work runs. Also reworded one clause of `virtual`'s doc comment that said the real-clock tests "keep reading the real clock"; they pass no clock, which is what makes the real one the default.

**Tripwire parked.** A `NOTE:` on the new real-clock test records the one way its floor could be defeated: `maxWarmup` ending the loop before the target. Measured at 96 ms for 1e6 awaited no-op calls — 19x the 5 ms target, and load only widens the margin — so it is not reachable today, but it would break for a reason unrelated to the test's name if `maxWarmup` were lowered (which `CALIBRATION`'s own comment warns against) or overridden in `FAST`.

**No ticket filed, and nothing else parked.** The root cause named by the ticket — a test asserting a ceiling on a real-clock measurement — is resolved for every test in the file: of the seven real-clock tests that remain, each asserts only a floor on elapsed, an early stop, or a value load can only push further into the passing side. Nothing in the change reaches a second site, so there is no class-level invariant to name and no instance to generalize. `docs/benchmarking.md` describes the spec file by subject, not by its internals, so it is still accurate and was not edited; the clock rule itself is stated in the spec file's own header, which is where a reader of these tests meets it.

**Declined:** nothing. No finding was weighed and set aside, so no accepted-tradeoff `NOTE:` was added.

## Validation

- `yarn workspace @quereus/quereus run test:single packages/quereus/test/bench-calibration.spec.ts` — **46 passing** (24 under `bench/lib/stats.mjs`, 22 under `bench/lib/calibrate.mjs`), one more than before only because of the split.
- `yarn lint` — clean, exit 0. This is the pass that type-checks test files, so the three-argument `warmUp` / `sizeBatch` call sites are checked against the module's JSDoc signatures.
- `yarn test` — **2660 passing, 1 failing**. The failure is `Grammar-Based SQL Fuzzing > SELECT results are deterministic`, `Determinism violation at row 0  SQL: select * from t1 cross join t2`. That matches the confirm protocol of the `.pre-existing-known.md` entry for it exactly (a `select *` over a join), so it is the in-flight `bug-join-reordering-permutes-select-star-columns` and is not re-reported. This diff touches one spec file under `bench/`, nothing in the planner.
- `tickets/.pre-existing-known.md`: the implement stage removed the entry for this failure. The entry named two tests, the warmUp duration-target one and the `collectSamples` MEAN one; the MEAN test was already on the virtual clock before this ticket, so both failures the entry covered are genuinely gone and the removal is correct. The header and the other two entries are intact.
- `yarn bench` was not run: it is not part of `yarn test` and `calibrate.mjs` did not change.
