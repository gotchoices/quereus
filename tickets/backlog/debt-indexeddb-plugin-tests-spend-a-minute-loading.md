----
description: The browser-storage plugin's tests take over a minute to start because the test setup recompiles the whole SQL engine every time, although the tests themselves finish in seconds.
files:
  - packages/quereus-plugin-indexeddb/tsconfig.test.json   # `allowJs: true`, read by both tsc and ts-node
  - packages/quereus-plugin-indexeddb/register.mjs         # points ts-node at that file
  - packages/quereus-plugin-indexeddb/test/bench-arms.spec.ts   # the only test that needs `allowJs`, for `bench/arms.mjs`
difficulty: easy
tradeoffs: Nothing is wrong with the results, only with the wait; a maintainer may prefer to leave a working test setup alone.
----

`tsconfig.test.json` sets `allowJs: true` so that `tsc` can resolve `bench/arms.mjs`, which one test imports. ts-node reads the same file, and with `allowJs` it also compiles and type-checks every `.js` file the tests import. The workspace packages are linked rather than installed under `node_modules`, so that includes the built output of `@quereus/quereus`, `@quereus/store` and `@quereus/isolation`.

Measured on 2026-12-29 on an 8-core Windows machine, two to four runs at a time, wall time for a single spec file:

| spec | as configured | with `TS_NODE_COMPILER_OPTIONS={"allowJs":false}` |
|---|---|---|
| `manager.spec.ts` (tests take 44 ms) | 86 s | 12.6 s |
| `cross-tab-cache.spec.ts` (tests take 0.3 s) | not finished after 25 s | 12.3 s |

`bench-arms.spec.ts` also passes with `allowJs` off (23 tests), so ts-node does not need it. Present since commit `2c6f2fb1f` (2026-08-13).

## Expected

Running the plugin's tests does not compile the engine's built output, and `yarn typecheck` still covers `bench/arms.mjs`. A `ts-node.compilerOptions` override in `tsconfig.test.json` looks like the place. No other package's `tsconfig.test.json` sets `allowJs`.
