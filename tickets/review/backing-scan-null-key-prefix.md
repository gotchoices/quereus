description: The in-memory store now finds stored rows whose key holds NULL when a materialized view reads them by key, so a fan-out view over a grouped view with a NULL group no longer keeps stale rows. The aggregate fast path's workaround for NULL groups is removed. Review the change.
architecture: docs/mv-maintenance.md#maintenance-row-time-per-statement
files: packages/quereus/src/vtab/memory/layer/scan-plan.ts (`ScanPlan.prefixMatchesNull`), packages/quereus/src/vtab/memory/layer/scan-layer.ts (NULL-prefix early return), packages/quereus/src/vtab/memory/layer/plan-filter.ts (`planAppliesToKey`), packages/quereus/src/vtab/memory/module.ts (`scanEffective`), packages/quereus/src/vtab/memory/layer/manager.ts (`'delete-by-prefix'` arm), packages/quereus/src/vtab/backing-host.ts (`BackingScanRequest.equalityPrefix`, `BackingHost.scanEffective` doc), packages/quereus/src/core/database-materialized-views-apply.ts (`computeDeltaAggregateOps`), packages/quereus/test/logic/53.6-materialized-view-nullable-group-key.sqllogic, packages/quereus/test/vtab/backing-host.spec.ts, packages/quereus-store/test/backing-host.spec.ts, docs/mv-maintenance.md, docs/mv-backing-host.md, docs/module-authoring.md, docs/invariants.md (MV-015)
----

# Backing-table prefix scan matches a NULL key component by key identity

## What changed

`BackingHost.scanEffective(conn, { equalityPrefix })` now has a stated contract: the prefix matches by **key identity**, so a NULL component returns the stored rows whose key holds NULL there. It is not SQL `= NULL`, which matches nothing. The store host already behaved this way because its byte encoding gives NULL its own value. The memory host did not: it returned nothing for any NULL prefix value.

- `ScanPlan.prefixMatchesNull?: boolean` (memory `scan-plan.ts`) is an opt-in flag. When set, `scan-layer.ts` skips its "NULL prefix ⇒ no rows" early return, and `planAppliesToKey` (`plan-filter.ts`) skips its NULL-prefix rejection. The prefix comparators already rank NULL equal to NULL, so the seek lands on the NULL group and stops after it. The NULL rejection for `lowerBound`/`upperBound` is unchanged.
- The flag is set in exactly two places: memory `scanEffective` (`module.ts`) and the memory `'delete-by-prefix'` maintenance op (`manager.ts`). SQL scans never set it, so `where k = ?` bound to NULL still returns nothing.
- `computeDeltaAggregateOps` no longer sends a NULL-keyed group to the residual. It reads the stored row by key like any other group. The tighten (min/max) and not-retraction-safe fallbacks still apply to NULL groups in the same way as to other groups.
- Docs: the contract is stated on `BackingScanRequest.equalityPrefix`/`scanEffective`, in `mv-backing-host.md`, in `module-authoring.md`, and as part of what a module owes in `invariants.md` MV-015. The "NULL group keys" paragraph in `mv-maintenance.md` now says NULL groups stay on the arithmetic path.

## Tests

- `53.6-materialized-view-nullable-group-key.sqllogic`: the fan-out reproduction at the end (`fs`/`fg`/`ff`) was already in the tree and failing. It now passes in memory mode and store mode (`node test-runner.mjs --grep 53.6`, `node test-runner.mjs --store --grep 53.6`). The comment above the `agn_delta` section is rewritten. Its assertions are unchanged and now cover the arithmetic path for a NULL group instead of the residual fallback.
- `packages/quereus/test/vtab/backing-host.spec.ts` and `packages/quereus-store/test/backing-host.spec.ts`: added one assertion to the existing `scanEffective honors equalityPrefix as a leading-PK range and descending order` case. It inserts `(null, 1, 'n')` and checks that `equalityPrefix: [null]` returns exactly that row on a fresh connection. In both specs, the `comp` table's leading PK column is now declared `a integer null`, because the default column nullability is NOT NULL. No other test in either file depends on `a` being NOT NULL.

Runs: `packages/quereus` full suite 11291 passing / 23 pending; `@quereus/store` 2027 passing; `yarn workspace @quereus/quereus run lint` clean.

## Gaps and things worth a second look

- I did not re-run the memory spec assertion against the unfixed code. The pre-fix failure is the ticket's reproduction (53.6 at line 75, "Expected 2, got 4"), which now passes.
- No engine code emits the memory `'delete-by-prefix'` op today. Its NULL behaviour is covered only by sharing the flag with `scanEffective`. Neither host's spec tests `delete-by-prefix` with a NULL prefix.
- Covering UNIQUE enforcement (`lookupCoveringConflicts` in `database-materialized-views.ts`) wants SQL semantics. It is safe only because both of its callers drop a row with any NULL UNIQUE value before calling it (memory `manager.ts` `if (uc.columns.some(colIdx => newRowData[colIdx] === null)) return null;`, store `store-table-constraints.ts`). The `BackingScanRequest` doc says that a caller wanting SQL semantics must exclude NULLs itself. The reviewer should decide whether that guarantee also needs a comment at `lookupCoveringConflicts`.
- Memory `scanEffective` still passes no `equalityPrefixCollations`, so prefix compares are BINARY. This is unchanged and already gated engine-side. It is mentioned only because key identity under a non-BINARY PK collation is not what this scan does.
