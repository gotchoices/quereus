---
description: Two tests in `bench-calibration.spec.ts` assert bounds on real elapsed time, so they fail whenever the machine is busy (as it is while several tess runners share it); move them onto the injected virtual clock the rest of the file already uses.
files:
  - packages/quereus/test/bench-calibration.spec.ts   # ~l.232 warmUp "keeps calling a fast function until the duration target is met"; ~l.346 collectSamples "calls fn batch times per sample and reports the MEAN"; `virtual()` helper ~l.64
  - packages/quereus/bench/lib/calibrate.mjs          # whether warmUp / collectSamples accept a `now` clock (sizeBatch tests already pass one)
difficulty: easy
repro: verified (intermittent under load)
severity: test-flake
---

# Bench-calibration tests assert real wall-clock time

Both failures have been seen in the 2026-12-09 passes:

- `warmUp` — "keeps calling a fast function until the duration target is met, not a call cap": 509 calls where it expects more than 1000 inside the 5 ms window, when the machine is loaded.
- `collectSamples` — "calls fn batch times per sample and reports the MEAN, not the total": `expected 11.0076 to be below 4` (`costing(1)` busy-waits 1 ms on the real clock; scheduling delay inflates the mean).

Both pass alone on an idle machine. Details of the second are in `tickets/.pre-existing-error.md`.

## Fix

Already landed (from the interrupted triage, committed with this ticket): `collectSamples` takes a `now` clock parameter (default `realClock`), and the `realClock` doc comment says why. The `collectSamples` MEAN test now runs on `virtual` and asserts the mean exactly, and the file's header comment states the rule (policy tests use `virtual`; real-clock tests assert only in the direction load pushes). Left: the `warmUp` duration-target test (`calls > 1000` fails under load), plus any other real-clock assertion in the file that breaks that rule.


Drive both tests with the `virtual(perCallMs)` clock the `sizeBatch` tests already use, so each assertion checks the calibration logic (call counts, mean vs. total) against a deterministic clock. If `warmUp` or `collectSamples` does not take a `now` parameter yet, thread one through the same way `sizeBatch` does (default `performance.now`). Keep the assertions' meaning: warmup loops by duration, not by a call cap; samples report the per-call mean, not the batch total. Do not loosen bounds or skip tests.

Check the rest of the file for other assertions on real elapsed time (e.g. "stops early once the wall-clock ceiling is passed") and convert them too, where the function under test allows a clock.

## Do not

Do not reproduce by generating CPU load, and never kill processes by image name (`taskkill /IM node.exe`, `pkill node`): other runners and test sessions share this machine. A previous triage of this flake did exactly that and killed every tess runner on the machine.
