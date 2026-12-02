description: When a logical table's never-empty column is mapped onto a stored column whose NOT NULL is declared but not verified, the deploy now goes through with a warning even if the mapping also reads ordinary tables. Before, one ordinary table anywhere in the mapping turned that warning into a refusal for every column.
prereq: declared-vs-verified-third-nullability-state, bug-lens-not-null-demotion-stops-at-basis-view
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`nullabilityDemotion` / `buildNullabilityDemotion` — new; `basisPermitsGrandfatheredNotNull` now takes the logical root, and its `NOTE:` is rewritten; `checkTypeAndNullability`; header comments on `LensErrorCode` and `ADVISORY_CODE_LIST`)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (one new test in describe `lens logical NOT NULL on a write — single-source over a grandfathered basis`)
  - docs/lens-prover.md (rows *Type / nullability conformance* and *Grandfathered NOT NULL*), docs/module-capabilities.md (`permitsGrandfatheredNotNullViolators` row, consumer (2)), docs/types-inference.md (§ Declared and verified nullability: "none of them reads it yet" now names the lens prover as a reader)
----
Part of "keep declared apart from verified" (three nullability states, see `declared-vs-verified-third-nullability-state`).

## What changed

At `apply schema` the lens prover reports `lens.nullability-mismatch` for a `not null` logical column whose body expression is nullable and has no default. It was demoted from error to warning only when every basis table the body reads belongs to a module declaring `permitsGrandfatheredNotNullViolators` (a per-body rule). It is now also demoted per column, when the body's output type for that column is "declared NOT NULL, unverified" (`isUnverifiedNotNull`).

- `nullabilityDemotion(ctx)` returns a per-output-index predicate. On first call it builds the body's logical plan (`planLogicalBody`, before optimization) and computes both reasons from it: the per-body table check, and each output column's mark. It is lazy, as the old code was, so a lens with no mismatch builds no extra plan.
- The mark is read off the **logical** plan rather than `ctx.root`. The materialized-view rewrite can answer the body from an MV's backing table, whose columns are plainly nullable and carry no mark. This is the same reason the per-body check already uses the logical plan.
- If the logical plan fails to build, nothing is demoted (strict error), as before.
- One advisory message now covers both cases: the column is declared NOT NULL, stored rows are not verified to have a value, and forward writes through the lens still enforce it. Ack fingerprints are built from code, site and fingerprint inputs, not from the message (`lens-ack.ts` `computeAdvisoryFingerprint`), so the rewording does not make existing acks re-surface.
- No new advisory code. `classifyNotNullConstraint` is unchanged.

## Test added

- `lens-row-local-null-write.spec.ts` › "in a mixed-module body each column is judged by its own state…": basis `CarCore` on the declaring module and `M (n integer null)` on plain memory, joined. With `note` nullable, the deploy succeeds and carries advisories for `id` and `speed`. With `note` NOT NULL, the deploy throws, and the only `lens.nullability-mismatch` line in the error names `Car.note`. Confirmed it failed before the change: the first deploy was blocked by errors for `Car.id` and `Car.speed`.
- Deviation from the ticket's test text: the ticket declared `note text null` over `m.n integer`, which would hit `lens.type-mismatch` (text vs numeric families). The test declares `note integer null`.

## Validation

- `yarn workspace @quereus/quereus lint`: clean.
- `yarn docs:check`: OK.
- `yarn workspace @quereus/quereus test`: 11,227 passing, 23 pending, 0 failing. This includes the unchanged decomposition tests (the optional-member shape, still demoted per body), the basis-view and covering-MV tests, `lens-ack.spec.ts` (drift lock on the advisory set), and `55.0.1-lens-prover-nullability.sqllogic` (strict error on native modules).
- `yarn workspace @quereus/quereus test:store -g lens`: 603 passing.

## For the reviewer: known gaps and things to check

- **Mixed-module body plus covering MV is not tested.** It is handled by construction (the mark is read off the logical plan), but nothing pins it. The all-declaring MV test exercises the per-body path only. If you want a test, use a grouped body like the existing MV test with a non-declaring table joined in. Whether the optimizer actually picks the MV for such a body is unverified.
- **Index alignment.** The per-column read indexes the logical plan's output columns with `ctx.outputIndex`, which was built for the optimized body's output. Both are plans of the same select list, so the positions match; `analyzeRoundTrip` already relies on this. Worth a glance.
- **Expression columns** (`v || 'x'` gets the advisory, `nullif(v, '')` stays the error, in a mixed body) follow from `declared-vs-verified-expressions-carry-declared-nullability`. Per the ticket, they are not tested here.
- **The per-body rule still demotes too much in an all-declaring body** (a `nullif` or a table-valued-function column is demoted too). This is recorded in the rewritten `NOTE:` above `basisPermitsGrandfatheredNotNull`. Replacing that rule is item 3 of `tickets/plan/constraint-trust-retire-module-wide-flags.md`, not this ticket.
- `docs/types-inference.md` was not in the ticket's doc list. Its sentence "none of them reads it yet" became false, so I updated it. The shape-check ticket (`declared-vs-verified-shape-checks-compare-declarations`) will need to update the same sentence again.
