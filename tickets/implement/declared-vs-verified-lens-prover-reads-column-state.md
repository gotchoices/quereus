description: When a logical table's never-empty column is mapped onto a stored column whose NOT NULL is declared but not verified, the deploy should go through with a warning. Today that only happens when every table the mapping reads belongs to such a storage module; one ordinary table anywhere in the mapping turns the warning into a refusal for every column. Decide it per column as well, from the column's own state.
prereq: declared-vs-verified-third-nullability-state, bug-lens-not-null-demotion-stops-at-basis-view
architecture: docs/lens-prover.md#coverage-checklist
files:
  - packages/quereus/src/schema/lens-prover.ts (`checkTypeAndNullability` ~:488-534; `basisPermitsGrandfatheredNotNull` ~:447-475 and its `NOTE:` — rewritten over the planned body by the second prereq; `classifyNotNullConstraint` :1985 — unchanged)
  - packages/quereus/src/common/datatype.ts (`isUnverifiedNotNull`, from the first prereq)
  - packages/quereus/test/lens-row-local-null-write.spec.ts (`GrandfatheredMemoryModule` :62-71; decomposition describe :475 — the optional-member shape that must keep its advisory; single-source describe :610, test at :668)
  - docs/lens-prover.md (rows at ~:29 and ~:44), docs/module-capabilities.md (~:59)
----
Part of "keep declared apart from verified" (see `declared-vs-verified-third-nullability-state` for the three nullability states). Line numbers are at v5.8.0, before either prereq.

## Background

At `apply schema`, the lens prover's `checkTypeAndNullability` reports `lens.nullability-mismatch` for a `not null` logical column whose basis-derived expression is nullable and has no default. It is an error, except that it is demoted to a warning-severity advisory when **every** basis table the body reads belongs to a module declaring `permitsGrandfatheredNotNullViolators` (`basisPermitsGrandfatheredNotNull`; after the second prereq it is decided from the planned body's table references). The demotion is per body. Its own `NOTE:` records the gap: in a body that also reads one table of an ordinary module, every `not null` logical column sourced from the declaring module — its key included — is the blocking error.

The first prereq puts the reason on the column: a body output column that is a declared-but-unverified NOT NULL carries `declaredNotNull` (`isUnverifiedNotNull(outType)`).

## Change

In `checkTypeAndNullability`, demote the mismatch to the advisory when **either** holds:

- the existing per-body condition (unchanged), or
- `isUnverifiedNotNull(outType)` for that column.

Otherwise it stays the error. Use one advisory message for both cases that says what is true of both: the logical column is declared NOT NULL, stored rows are not verified to have a value, forward writes through the lens still enforce it.

The per-body condition must stay. The decomposition shape pinned in `lens-row-local-null-write.spec.ts` (:475 — "the Lamina shape") puts a `not null` logical column on an **optional** member that the body outer-joins. Its nullability comes from the outer join, so by the propagation rules the column is really nullable and does not carry the mark; only the per-body condition demotes it. What replaces that condition once the module flag is retired is an open point of `constraint-trust-retire-module-wide-flags`, not of this ticket.

`classifyNotNullConstraint` needs no change: an unverified column is nullable, so its logical NOT NULL is `enforced-row-local`, as today.

## Design constraints

- Add a reason to demote; do NOT remove the per-body one. No deploy that carries the advisory today may become an error.
- Read the column's state with `isUnverifiedNotNull` on the planned body's output type. Do NOT resolve the column back to a basis table and module by hand.
- Do NOT add a new advisory code: the acknowledgeable set is drift-locked by `test/lens-ack.spec.ts` (:362-370).
- Do NOT change the error for a column that is nullable for a reason other than an unverified declaration (a basis column declared `null`, an author-written outer join over ordinary tables).

## Edge cases & interactions

- **Mixed-module body, pass-through column from the declaring module** — advisory (new). Test.
- **Mixed-module body, column from the ordinary module declared `null`** — error, as today. Same test, second assertion.
- **All-declaring body, optional-member column** — advisory via the per-body condition, unchanged. The existing decomposition tests (:475-599) pass unmodified.
- **Body over a basis view, or a subquery, over a declaring table** — the mark flows through views and subqueries, so the column is demoted on its own state as well as by the second prereq's rule. Covered by that ticket's reproduction test staying green.
- **Expression columns over unverified inputs** in a mixed body — `declared-vs-verified-expressions-carry-declared-nullability` has landed: an expression that can be NULL only through an unverified operand (`v || 'x'`) now carries the mark, so it gets the advisory; one that can be NULL regardless (`nullif(v, '')`) stays the error. Do not test here.
- **A covering materialized view** — the optimizer may answer the body from an MV's backing table (seen with a grouped MV over an aggregate body), whose columns are plainly nullable and will not carry the mark, so `isUnverifiedNotNull` on `ctx.root`'s output type misses the column then. Review of `bug-lens-not-null-demotion-stops-at-basis-view` moved the per-body condition to the logical plan for this reason (`planLogicalBody`; test "a covering materialized view does not undo the demotion"). Read the per-column mark off the same logical plan's output type, or show it survives the rewrite.
- **Column with a total default** — no diagnostic either way; unchanged.
- **Native modules** — never produce the mark; `test/logic/55.0.1-lens-prover-nullability.sqllogic` (strict error) passes unmodified.
- **Ack and escalation governance** — the advisory is the same code and severity, so `require-ack` / `error-on` policies apply to the newly demoted columns too. By inspection of `lens-ack.ts` consuming the warnings list.

## Test

One test in `packages/quereus/test/lens-row-local-null-write.spec.ts`, single-source describe (:610): basis `CarCore (id integer primary key, speed integer) using gfmem` (the declaring module) and `M (id integer primary key, n integer null)` on plain memory; lens `view Car as select c.id, c.speed, m.n as note from main.CarCore c join main.M m on m.id = c.id` over a logical table declaring `id` and `speed` NOT NULL and `note text null`. Expect the deploy to succeed with `lens.nullability-mismatch` warnings for `id` and `speed`. Then the same with `note` declared NOT NULL: expect the deploy to throw matching `/lens\.nullability-mismatch/` and the message to name `note` only. Fails before this ticket on the first deploy.

## Docs

- `docs/lens-prover.md` rows *Nullability* and *Grandfathered NOT NULL*: demoted per column when the column's source NOT NULL is declared but unverified, and per body as before.
- `docs/module-capabilities.md`, the `permitsGrandfatheredNotNullViolators` row, lens-prover consumer: same.
- Update the `NOTE:` above the per-body function: the per-column case for pass-through columns is done; what remains is the optional-member shape.

## TODO

- Add the per-column condition; unify the advisory message.
- Add the test; confirm the first deploy fails before the change.
- Update the two docs and the `NOTE:`; `yarn docs:check`.
- `yarn lint`, `yarn test`; `yarn test:store` for the lens suites.
