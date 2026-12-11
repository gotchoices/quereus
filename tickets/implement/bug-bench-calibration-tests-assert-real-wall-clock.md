---
description: A test of the benchmark harness's warm-up fails whenever the machine is busy, because it counts how many calls fit into five real milliseconds; move it and two similar tests onto the simulated clock the rest of the file already uses, so they give the same result at any load.
files:
  - packages/quereus/test/bench-calibration.spec.ts   # the only code change. Rewrite three tests: l.237-245 (warmUp duration target), l.247-250 (warmUp maxWarmup backstop), l.273-278 (sizeBatch maxBatch ceiling). Touch two doc comments: `free` l.52-54, `virtual` l.56-68. `virtual()` is at l.69-72, `FAST` at l.83, the file's clock rule at l.11-18
  - packages/quereus/bench/lib/calibrate.mjs          # read only, no change. `realClock` l.132; `warmUp` l.157, `sizeBatch` l.186, `calibrate` l.228 and `collectSamples` l.297 each take `now = realClock`; `runPinnedWarmup` l.273 takes no clock and reads none
  - tickets/.pre-existing-known.md                    # delete line 6, the entry for this failure; keep the header lines above it
difficulty: easy
repro: verified
---

# Bench-calibration tests assert real wall-clock time

## Cause

`warmUp` reads elapsed time through a `now` parameter that defaults to the real clock, and the failing test does not pass one, so its assertion `calls > 1000` claims that the machine completes more than 1000 awaited no-op calls inside 5 real milliseconds. On a loaded machine the scheduler takes part of that window and the count falls short (509 was observed); nothing in `calibrate.mjs` is wrong, and no change to it is needed.

## What is already done

`warmUp`, `sizeBatch`, `calibrate` and `collectSamples` already accept a clock, and the spec file already has `virtual(perCallMs)` (l.69), which returns `{ now, fn }` where the clock starts at 0 and advances by `perCallMs` on each `fn()` call and at no other time. The `collectSamples` MEAN test (l.351) was converted in commit `test(bench): collectSamples MEAN test on the virtual clock; state the clock rule`. The file's header comment (l.11-18) states the rule this ticket applies: a test of the policy drives the loop with `virtual` and asserts the number exactly; a test on the real clock may assert only in the direction load pushes (a floor on elapsed time, an early stop), never a ceiling on a measurement, whatever the headroom.

## Every test that reads the real clock

The criterion used below: a real-clock test stays as it is when the only thing its assertions need from real time is that elapsed time is **at least** some value, or nothing at all. It is converted when an assertion holds only if real elapsed time stays **below** some value. Rows 3 and 5 are not observed failures; they are converted because they are policy tests with a ceiling in them, which the file's rule excludes "however much headroom it is given", and because the conversion makes each one exact.

`FAST` (l.83) is `{ ...CALIBRATION, warmupTargetMs: 5, targetTotalMs: 20, maxTotalMs: 50, minSampleMs: 1 }`, so it also carries `minWarmup: 2`, `maxWarmup: 1_000_000`, `maxBatch: 10_000`, `minSamples: 5`, `maxSamples: 500`, `durationFloorMs: 0.0001`.

| # | Line | Test | Reads the real clock through | Asserts | What the assertion needs from real time | Can load fail it | Disposition |
|---|------|------|------------------------------|---------|------------------------------------------|------------------|-------------|
| 1 | 230 | warmUp "runs the minimum call count even when one call exceeds the whole target" | `warmUp(fn, FAST)` with `costing(10)` | `calls == 2`, `fn.calls == 2` | Elapsed after 2 calls is at least 5 ms. `costing(10)` returns only once 10 ms have passed, so it is at least 20 ms | No. Load makes elapsed longer | Leave |
| 2 | 237 | warmUp "keeps calling a fast function until the duration target is met, not a call cap" | `warmUp(free, FAST)` and `performance.now()` | `calls > 1000`; real elapsed `>= 5` | First assertion: more than 1000 calls complete inside 5 real ms, a ceiling of 5 µs on the mean call. Second: a floor on elapsed | **Yes**, the first (509 observed). The second, no | **Convert** the call count to `virtual(1 / 256)`, exact value 1280. Keep the elapsed floor on the real clock unchanged |
| 3 | 247 | warmUp "respects maxWarmup as a backstop on a free function" | `warmUp(free, { ...FAST, maxWarmup: 10, warmupTargetMs: 10_000 })` | `calls == 10` | 10 no-op calls take less than 10 000 ms, a ceiling | Only if the process stalls 10 s inside the loop; not observed | **Convert** to `virtual(1 / 256)`, config unchanged, exact value 10 |
| 4 | 254 | sizeBatch "leaves the batch at 1 when one call already clears the minimum sample" | `sizeBatch(costing(3), FAST)` | `batch == 1`, `perCallMs >= 1` | Elapsed for one call is at least 1 ms. `costing(3)` guarantees at least 3 ms | No | Leave |
| 5 | 273 | sizeBatch "terminates at maxBatch on a function too fast to ever clear the minimum" | `sizeBatch(free, { ...FAST, maxBatch: 64, minSampleMs: 1e9 })` | `batch == 64`, `perCallMs >= durationFloorMs` | One no-op call takes less than 1e9 ms, a ceiling. Whether the zero-elapsed floor path runs depends on whether the real clock happened to return the same value twice | Not in practice | **Convert** to `virtual(0)`, exact values 64 and `durationFloorMs`. The floor path then runs on every execution |
| 6 | 312 | calibrate "carries the configured wall-clock ceiling into the plan" | `calibrate(costing(2), FAST)` | `plan.maxTotalMs == FAST.maxTotalMs` | Nothing. The value is copied from the config | No | Leave |
| 7 | 346 | collectSamples "returns one timing per planned sample" | `collectSamples(free, { …, samples: 6, maxTotalMs: Infinity }, FAST)` | 6 timings | Nothing. `elapsed > Infinity` is never true, so the loop runs all 6 samples on any clock | No | Leave |
| 8 | 367 | collectSamples "stops early once the wall-clock ceiling is passed" | `collectSamples(costing(2), { …, samples: 10_000, maxTotalMs: 20 }, FAST)` | `length < 10_000`, `length >= 5` | Elapsed eventually exceeds 20 ms, a floor: each sample is at least 2 ms, so the loop stops by sample 11. Under load it stops sooner, and the sample-count check runs first, so never below 5 | No. Load lowers the count, and the only upper bound is on the count | Leave |
| 9 | 377 | collectSamples "never truncates below the stability floor, however low the ceiling" | `collectSamples(costing(2), { …, maxTotalMs: 0 }, FAST)` | `length == 5` | Elapsed after the 5th sample is above 0. It is at least 10 ms | No | Leave |
| 10 | 386 | collectSamples "runs a pinned plan to completion past any ceiling the same config would impose" | `collectSamples(costing(2), pinnedPlan({ iterations: 10 }), { ...FAST, maxTotalMs: 0 })` | `length == 10` | Nothing for correct code (`plan.maxTotalMs` is `Infinity`). `costing(2)` only makes elapsed exceed 0 so the old defect would show as 5 timings | No | Leave |

Tests in the same `describe` that do not read the real clock, listed so nobody re-opens them: sizeBatch "grows the batch until a sample clears the minimum" (l.260), calibrate "produces a plan whose batch times per-call cost is a measurable sample" (l.301) and collectSamples "calls fn batch times per sample and reports the MEAN, not the total" (l.351) already pass `virtual`'s clock. runPinnedWarmup "calls fn exactly the planned number of times" (l.338) reads no clock: `runPinnedWarmup` is a counted `for` loop over `plan.warmup` with no elapsed check, so it has no `now` parameter and does not need one. The `samplesFor` and `pinnedPlan` tests call pure functions.

## The converted tests

### Row 2 — warmUp duration target (l.237-245)

The loop is `while (calls < minWarmup || (calls < maxWarmup && now() - start < warmupTargetMs))`. With `virtual(p)` the clock reads 0 at `start` and `k × p` after `k` calls, so the loop continues while `k < 2`, or `k < 1_000_000` and `k × p < 5`, and returns the smallest `k >= 2` with `k × p >= 5`.

Use `p = 1 / 256` ms. That is 3.90625 µs, which matches the "4 µs benchmark" in the test's existing comment, and it is a power of two, so every clock reading `k / 256` up to 5 is exactly representable and `FAST.warmupTargetMs / p` is exactly `5 × 256 = 1280`. After 1279 calls the clock reads 4.99609375 and `4.99609375 < 5` is true; after 1280 it reads exactly 5 and `5 < 5` is false. `warmUp` returns **1280**. That is above the old `> 1000` bound, 25 times the 50-call cap the test's comment describes, above `minWarmup` (2) and below `maxWarmup` (1 000 000), so the elapsed check is what ended the loop.

Do not use a decimal per-call cost. `virtual(0.004)` looks like it should give 1250 and gives 1251, because 0.004 is not exact in binary and the accumulated clock reads 4.999… after 1250 additions.

```ts
it('keeps calling a fast function until the duration target is met, not a call cap', async () => {
	// The bug this pins: a call count derived from a cold measurement capped warmup
	// at 50 calls, giving a 4 µs benchmark 0.2 ms of warmup where 250 ms was asked
	// for. A duration loop must go far past any such cap.
	//
	// 1/256 ms is 3.90625 µs and a power of two, so every reading of the virtual clock
	// is exact and the loop ends on the call that brings elapsed to exactly the target.
	const perCall = 1 / 256;
	const { now, fn } = virtual(perCall);
	const calls = await warmUp(fn, FAST, now);
	expect(calls).to.equal(FAST.warmupTargetMs / perCall);
	expect(calls).to.be.greaterThan(FAST.minWarmup);
	expect(calls).to.be.lessThan(FAST.maxWarmup);

	// The default clock is the real one. Against it only a floor on elapsed is safe:
	// load lengthens a real 5 ms window and cannot shorten it.
	const start = performance.now();
	await warmUp(free, FAST);
	expect(performance.now() - start).to.be.greaterThanOrEqual(FAST.warmupTargetMs);
});
```

The last three lines are the old test's second assertion, kept as it was. It is the one place the file checks that `warmUp` on its default clock does not return before the target has elapsed, and it asserts a floor only. The old first assertion (`calls > 1000`) is replaced by the exact count, which is a stricter statement of the same claim.

### Row 3 — warmUp maxWarmup backstop (l.247-250)

Keep the config as it is, `{ ...FAST, maxWarmup: 10, warmupTargetMs: 10_000 }`, and drive it with the same `virtual(1 / 256)` as row 2. Calls 0 and 1 run because `calls < minWarmup` (2); calls 2 to 9 run because `calls < 10` and the clock, at most `9 / 256`, is below 10 000; at `calls == 10` the first half is false and `10 < 10` is false. `warmUp` returns **10** with the clock at `10 / 256 = 0.0390625` ms, far short of the 10 000 ms target, so the cap ended the loop; 10 is above `minWarmup`, so the floor did not produce it. The duration check alone would return `10_000 × 256 = 2_560_000`.

Use a non-zero cost here, not `virtual(0)`. On a clock that never advances, a `warmUp` that lost its `maxWarmup` check would not return at all; with `1 / 256` it returns 2 560 000 and the test fails with a readable message.

```ts
it('respects maxWarmup as a backstop on a free function', async () => {
	// At 1/256 ms a call the 10 000 ms target is 2 560 000 calls away, so only the call
	// cap can end the loop this early.
	const { now, fn } = virtual(1 / 256);
	const calls = await warmUp(fn, { ...FAST, maxWarmup: 10, warmupTargetMs: 10_000 }, now);
	expect(calls).to.equal(10);
});
```

### Row 5 — sizeBatch maxBatch ceiling (l.273-278)

Config unchanged: `{ ...FAST, maxBatch: 64, minSampleMs: 1e9 }`, `durationFloorMs` 0.0001. With `virtual(0)`: at `batch = 1`, `elapsed = Math.max(0 - 0, 0.0001) = 0.0001`; `0.0001 >= 1e9` is false and `1 >= 64` is false, so `batch = clamp(Math.ceil(1 × Math.max(2, 1e9 / 0.0001)), 1, 64)`; the inner value is about 1e13, and the clamp gives 64. At `batch = 64`, `elapsed` is again 0.0001 and `64 >= 64` is true, so the function returns `{ batch: 64, perCallMs: Math.max(0.0001 / 64, 0.0001) }`. `Math.max` returns its second argument unchanged, so `perCallMs` is the same double as `FAST.durationFloorMs` and `equal` is the right comparison. `fn` is called 65 times in total.

```ts
it('terminates at maxBatch on a function too fast to ever clear the minimum', async () => {
	const { now, fn } = virtual(0);
	const { batch, perCallMs } = await sizeBatch(fn, { ...FAST, maxBatch: 64, minSampleMs: 1e9 }, now);
	expect(batch).to.equal(64);
	// Floored, never zero — a zero here sends the sample count to Infinity. The clock
	// never advanced, so the measured elapsed was zero and the floor is the whole value.
	expect(perCallMs).to.equal(FAST.durationFloorMs);
});
```

### Comments that the change makes inaccurate

- `free` (l.52-54) is documented as "the degenerate input the duration floors and the `maxBatch` ceiling exist for". After this change the `maxBatch` test uses `virtual(0)`, and `free` remains in use only where the clock does not matter (`counting`'s default, row 7) and in the real-clock half of row 2. Reword to say what it is: a function that does nothing measurable.
- `virtual` (l.56-68): add that a per-call cost of 0 gives a clock that never advances, which is the degenerate input the duration floor and `maxBatch` exist for. Its last paragraph says the real-elapsed tests "keep using `costing`"; the warm-up floor uses `free`, so say "keep reading the real clock" instead.
- The file header (l.11-18) stays accurate as written: the warm-up duration floor and the timed loop's early stop are still asserted on the real clock, in the safe direction.

### What each converted test reports on a regression

A reviewer can check these by reading the loops; none needs a run. A 50-call cap on warm-up gives row 2 the value 50 where 1280 is expected. A `warmUp` without its `calls < maxWarmup` check gives row 3 the value 2 560 000 where 10 is expected. A `sizeBatch` without its outer `Math.max(…, durationFloorMs)` gives row 5 `perCallMs = 0.0001 / 64` where 0.0001 is expected. A `sizeBatch` without `|| batch >= maxBatch` does not return in row 5, because the batch stays clamped at 64 and never clears `minSampleMs`; the current real-clock test behaves the same way, so the conversion does not change that.

## Do not

Do not reproduce by generating CPU load, and never kill processes by image name (`taskkill /IM node.exe`, `pkill node`): other runners and test sessions share this machine. A previous triage of this flake did exactly that and killed every tess runner on the machine.

## Validation

Run the one spec file, in the foreground, with no redirection, from the repo root:

```
yarn workspace @quereus/quereus run test:single packages/quereus/test/bench-calibration.spec.ts
```

(`test:single` is `cd ../.. && node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js --bail`, so the path is relative to the repo root. If the global `yarn` is 1.x, prefix with `corepack`.) Expect 45 passing: 24 under `bench/lib/stats.mjs` and 21 under `bench/lib/calibrate.mjs`, the same count as before, since no test is added, removed or skipped.

Then type-check the spec through the package lint, which is where test files are compiled: `yarn workspace @quereus/quereus run lint`. `free`, `costing` and the `performance` global all remain in use, so no unused-symbol finding is expected. No `yarn build` is needed for this change: nothing under `src/` and nothing in `bench/lib/` changes.

Do not validate under generated load, and do not mutation-test by temporarily editing `calibrate.mjs` in this checkout: other ticket runners commit the whole working tree with `git add -A`, and a temporary edit can be committed by one of them. Confirm the regression outcomes listed above by reading the loops.

`tickets/.pre-existing-known.md` line 6 is the entry for this failure and is removed in the same change:

```
- `packages/quereus/test/bench-calibration.spec.ts` (warmUp duration-target and collectSamples MEAN tests) — real wall-clock bounds fail under machine load → bug-bench-calibration-tests-assert-real-wall-clock | fix | 2026-12-09
```

Keep the file and its four header lines. `tickets/.pre-existing-error.md` did not exist when this ticket was written (2026-12-11), although the fix-stage ticket referred to it. If one exists when you run and it reports this spec file's warm-up or MEAN test, delete it; if it reports anything else, it belongs to another run and stays.

## TODO

- Rewrite the warmUp duration-target test (l.237-245) as specified under Row 2: exact count 1280 on `virtual(1 / 256)`, real-clock elapsed floor kept
- Rewrite the warmUp `maxWarmup` test (l.247-250) as specified under Row 3: `virtual(1 / 256)`, config unchanged, exact count 10
- Rewrite the sizeBatch `maxBatch` test (l.273-278) as specified under Row 5: `virtual(0)`, config unchanged, `batch == 64`, `perCallMs == FAST.durationFloorMs`
- Update the `free` and `virtual` doc comments as listed; leave the file header comment and rows 1, 4, 6, 7, 8, 9, 10 untouched
- Run the single spec file in the foreground and confirm 45 passing; run the package lint
- Delete line 6 of `tickets/.pre-existing-known.md`; check for a `tickets/.pre-existing-error.md` that reports this file and delete it only if it does
- In the review handoff, list the three rewritten tests beside what each verifies, and state that no test was added, removed, skipped or given a looser bound
