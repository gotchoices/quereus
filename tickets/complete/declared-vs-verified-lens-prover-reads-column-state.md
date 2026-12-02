description: When a logical table's never-empty column is mapped onto a stored column whose NOT NULL is declared but not verified, the deploy now goes through with a warning even if the mapping also reads ordinary tables. Before, one ordinary table anywhere in the mapping turned that warning into a refusal for every column.
prereq: declared-vs-verified-third-nullability-state, bug-lens-not-null-demotion-stops-at-basis-view
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`nullabilityDemotion` / `buildNullabilityDemotion`; `basisPermitsGrandfatheredNotNull` takes the logical root; `checkTypeAndNullability`)
  - packages/quereus/src/vtab/capabilities.ts (`permitsGrandfatheredNotNullViolators` JSDoc — corrected in review)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (mixed-module test)
  - docs/lens-prover.md, docs/module-capabilities.md, docs/types-inference.md
----
Part of "keep declared apart from verified" (three nullability states, see `declared-vs-verified-third-nullability-state`).

## What landed

At `apply schema` the lens prover's `lens.nullability-mismatch` (a `not null` logical column over a nullable body expression with no default) is demoted from error to acknowledgeable warning for a column whose body output type is "declared NOT NULL, unverified" (`isUnverifiedNotNull`), in a body over any mix of modules. The older per-body rule (every table the body reads belongs to a module declaring `permitsGrandfatheredNotNullViolators`) still applies, and covers columns the body itself makes nullable, such as an outer-joined optional decomposition member. Both reasons are read off the logical plan (`planLogicalBody`), built lazily only when a mismatch is found. The advisory message was reworded to cover both reasons; ack fingerprints don't include the message, so existing acks still match. See `ticket(implement): declared-vs-verified-lens-prover-reads-column-state`.

## Review findings

**Checked, holds:**
- Correctness of the per-column rule against the three-state helpers (`common/datatype.ts`): the outer-join padded side and scalar subqueries drop the mark (`nullSupplied`), and function results drop it (`withoutDeclaredNotNull`). A scratch run confirmed: in a mixed body, the advisory survives a basis view and a derived-table subquery, and a left join that pads the declaring table gives the strict error. The scratch file was deleted.
- Index alignment: `ctx.outputIndex` and the logical root's columns both come from the same compiled body's select list. `analyzeRoundTrip` already relies on that alignment. Holds.
- Lazy build: a lens with no mismatch builds no extra plan. If the logical plan fails to build, nothing is demoted (safe direction).
- Ack/escalation: there is no new code, `lens.nullability-mismatch` stays in `ADVISORY_CODE_LIST`, and the `lens-ack.spec.ts` drift lock passes.
- Implementer's test: it discriminates (it failed before the change) and pins the ticket's contract. Kept.

**Mixed-module body plus covering MV (the implementer's open gap):** probed and left untested on purpose. There is no reachable case today where reading the optimized plan instead of the logical one would change the per-column verdict in a mixed body. (a) A body that wraps an MV-answerable grouped subquery: the optimizer does read the MV, but the outer projection keeps its build-time column type, mark included. (b) An MV defined over the mixed join itself: the rewrite did not fire. I wrote a test for (a) and checked it against a mutation that reads `ctx.root` instead; the test still passed, so it pinned nothing and I removed it. Reading the logical plan stays the right choice, for consistency with the per-body rule and in case the rewrite ever covers more shapes. The existing all-declaring MV test still pins the per-body path.

**Fixed inline (minor):**
- `vtab/capabilities.ts` JSDoc for `permitsGrandfatheredNotNullViolators` still said "mixed-module bodies stay strict". It also claimed that lens write enforcement attaches CHECK obligations only, so NOT NULL is not enforced on lens writes. That was already stale before this ticket: `lens-enforcement.ts` synthesizes the NOT NULL obligation. Rewrote the paragraph to describe both demotion reasons and say plainly that writes still enforce the logical NOT NULL.
- `docs/lens-prover.md` (type/nullability row): "A column nullable for any other reason … stays the error" contradicted the per-body demotion in an all-declaring body. It now says this applies to a body that also reads an ordinary module's table.

**Performance:** `planLogicalBody` can now run twice per slot, once for `analyzeRoundTrip` and once for the demotion, but the second build happens only on a mismatch. This is the same cost as before the change, since the old per-body check also built its own plan. Declined: memoizing the logical plan on the proof context isn't worth it at this frequency.

**Tripwires / tickets:** none new. The per-body rule still demotes too much in an all-declaring body (`nullif`, table-valued-function sources). That is already recorded in the `NOTE:` above `basisPermitsGrandfatheredNotNull` and owned by `constraint-trust-retire-module-wide-flags`. `docs/lens-default-mapper.md` says an EAV-backed `not null` column fails with the error, but over an all-declaring basis it gets the advisory. That nuance predates this ticket and comes from the per-body rule, so it was left for the same retirement ticket.

**Tests / validation:** `yarn workspace @quereus/quereus lint` clean; `yarn docs:check` OK; `yarn workspace @quereus/quereus test` 11,227 passing, 23 pending, 0 failing. Store suite not re-run in review; the only review edits were a doc comment and a doc sentence.
