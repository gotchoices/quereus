description: A value computed from the optional side of an outer join used to be reported as never empty, although it is empty on every unmatched row; derived tables then declared such columns NOT NULL, stored NULLs anyway, and `where y is null` over them found nothing. References written above an outer join now carry the nullable type.
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/scopes/null-supplying.ts (new — `NullSupplyingScope`)
  - packages/quereus/src/planner/building/select.ts (`buildJoin` — output scope wraps the padded side(s); ON / USING scope unwrapped)
  - packages/quereus/src/planner/nodes/join-utils.ts (new `leftIsNullSupplied` / `rightIsNullSupplied`, reused by `buildJoinAttributes` / `buildJoinRelationType`)
  - packages/quereus/test/announced-result-types.spec.ts (new describe block "announced nullability above an outer join")
  - docs/types-inference.md (new section "Column reference types")
----
## What changed

A column reference gets its type when it is resolved, from the scope of the FROM source it names. `buildJoin` used to expose the join's output as `MultiScope([leftScope, rightScope])`, so `b.x` written after `a left join b` kept `b`'s own NOT NULL type. Only a bare `select b.x` was right (`effectiveProjectionType` in `project-node.ts` re-reads the join's attributes); every expression, `case`, `collate`, correlated subquery and GROUP BY key over it announced NOT NULL.

- `NullSupplyingScope` (new, `planner/scopes/null-supplying.ts`) delegates to the wrapped scope and, when the result is a non-nullable `ColumnReferenceNode`, returns a new one with the same scope, expression, attribute id and column index and the type widened to nullable. `Ambiguous`, `undefined`, other nodes and already-nullable references pass through, so wrapping twice is harmless.
- `buildJoin` builds the output scope (`combinedScope`, which the existence-flag scope still layers over) from the wrapped right side for `left`, the wrapped left side for `right`, and both for `full`. The ON / USING condition (`joinContext`) uses a separate `MultiScope` of the unwrapped scopes; the LATERAL right-hand build context was already built from the left source's own unwrapped output scope and is untouched.
- `join-utils.ts`: the "which side does this join pad" test was written inline four times; it is now `leftIsNullSupplied` / `rightIsNullSupplied`, used by `buildJoinAttributes`, `buildJoinRelationType` and `buildJoin`.
- `effectiveProjectionType` is left in place, as the ticket required (it still covers attributes rewritten after the build by rules).

## Tests added (both in `packages/quereus/test/announced-result-types.spec.ts`)

- `announces nullable for every expression over a padded column, and only those`: for each of `col + 1`, `case when col > 0 then col else col end`, `col collate nocase` and `select col … group by col`, announced `nullable === true` over: `b.x` and unqualified `x` after `left join … on`, `b.x` after `left join … using (id)`, `a.id` after `right join`, both sides after `full join`, `b.x` from a left join that is then inner-joined to `c`, `b.x` from a left join that is then the padded side of `right join c` (double wrap), `s.z` from a padded subquery over `b join c`; plus a correlated `(select b.x + 1)`. Announced `false` for the preserved side: `a.id` under `left join`, `b.x` under `right join`, `b.x` under `inner join`.
- `lets a derived table keep and find the NULLs of a padded column`: `create materialized view mv as select a.id, b.x + 1 as y from a left join b …` then `select id from mv where y is null` returns `[2]`; a `maintained` table declaring `y integer null` is accepted and one declaring `y integer` (NOT NULL) is refused with `body derives nullable`.

Both tests were confirmed to fail with the wrapper made a pass-through, and pass with it.

## Validation run

- `yarn workspace @quereus/quereus lint` — clean.
- `yarn workspace @quereus/quereus test` — 11216 passing, 0 failing. No plan-shape expectation moved, so no rule that requires a non-null operand stopped firing anywhere the suites look.
- `yarn workspace @quereus/quereus test:repr-strict` — 11226 passing, 0 failing.
- After `tsc -b` of `packages/quereus`: `@quereus/store` (2026), `@quereus/isolation` (473), `@quereus/bundle` (14), `@quereus/sync` (879), `@quereus/plugin-leveldb` (89) all passing. The rest of the root `yarn test` fan-out (vitest UI packages, sync-coordinator, vscode, sample-plugins) and `yarn test:store` were not run.
- `yarn docs:check` — OK.

## Known gaps / for the reviewer

- The ticket's nested case `a left join (b join c)` could not be written: the parser refuses parenthesized join sources (pinned as `-- error: Expected table name` in `test/logic/01.1-select-projection-extras.sqllogic`). The test uses a padded subquery over `b join c` instead; a padded side that is itself a join scope is covered only by the `left join … right join c` double-wrap case.
- Not covered by a test, reasoned only: a correlated subquery in WHERE (resolves through the same scope chain as the select-list case that is tested), LATERAL (the right-hand context still uses the left's unwrapped output scope; for `left join lateral` the left is the preserved side anyway).
- Already-persisted maintained tables / materialized views created with the wrong NOT NULL now see a body that derives nullable: an MV goes stale and loosens on refresh; a `create table … maintained` table declared NOT NULL fails its shape check on re-attach. This is the existing behaviour for a changed shape and `docs/materialized-views.md` says nothing to the contrary, so no doc edit there. Not exercised by a test.
- Physical join nodes built later by rules are not reached by this fix (they never resolve names); `effectiveProjectionType` still covers bare references there.
- Dependents waiting on this: `declared-vs-verified-third-nullability-state` and `filter-narrows-is-not-null-column-type`.
