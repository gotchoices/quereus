description: A value computed from the optional side of an outer join used to be reported as never empty, although it is empty on every unmatched row; derived tables then declared such columns NOT NULL, stored NULLs anyway, and `where y is null` over them found nothing. References written above an outer join now carry the nullable type.
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/scopes/null-supplying.ts (new — `NullSupplyingScope`)
  - packages/quereus/src/planner/building/select.ts (`buildJoin` — output scope wraps the padded side(s); ON / USING scope unwrapped)
  - packages/quereus/src/planner/nodes/join-utils.ts (`leftIsNullSupplied` / `rightIsNullSupplied`)
  - packages/quereus/src/planner/nodes/project-node.ts (`effectiveProjectionType` comment updated in review)
  - packages/quereus/test/announced-result-types.spec.ts (describe block "announced nullability above an outer join")
  - docs/types-inference.md (section "Column reference types")
----
## What landed

A column reference takes its type when it is resolved, from the scope of the FROM source it names. `buildJoin` used to expose a join's output as a plain union of both sides' scopes, so `b.x` written above `a left join b` kept `b`'s NOT NULL type; only a bare `select b.x` was right, because the projection re-reads the join's attributes. Every expression, `case`, `collate`, correlated subquery and GROUP BY key over a padded column announced NOT NULL, and a materialized view or maintained table over such a body declared the column NOT NULL.

- `NullSupplyingScope` (`planner/scopes/null-supplying.ts`) wraps a side's scope and rebuilds any non-nullable `ColumnReferenceNode` it resolves with the type widened to nullable, keeping scope, expression, attribute id and column index. Anything else passes through.
- `buildJoin` wraps the right side for `left`, the left for `right`, both for `full` in the join's output scope. The ON / USING condition resolves through the unwrapped sides, since it compares real rows; the LATERAL right side already used the left source's own output scope.
- The "which side does this join pad" test is now `leftIsNullSupplied` / `rightIsNullSupplied` in `join-utils.ts`, shared by `buildJoinAttributes`, `buildJoinRelationType` and `buildJoin`.
- `effectiveProjectionType` (`project-node.ts`) stays, for references built against a source whose attributes a rule changed after the build.

Tests (`test/announced-result-types.spec.ts`): announced nullability over padded vs preserved sides across `left` / `right` / `full` / USING / nested joins / a padded subquery / a correlated subquery; and a materialized view plus maintained tables whose bodies compute over a padded column (the view keeps and finds its NULLs; a NOT NULL declaration is refused with `body derives nullable`).

## Review findings

Read the diff of `ticket(implement): declared-vs-verified-outer-join-reference-keeps-not-null` before the handoff.

- **Correctness of the wrapper.** Checked that every FROM-source scope a join wraps is own-only (`registerColumnScope` and the subquery scope both sit on `EmptyScope`), so the wrapper can never widen an outer correlated column or a parameter. `ColumnReferenceNode` has exactly the five constructor fields the wrapper copies and no subclasses, so the rebuild drops nothing. Wrapping twice (padded join as the padded side of another join) is a no-op on already-nullable references. No issue found.
- **Interactions, probed against the built engine.** Existence flags (`exists right as hb`) stay NOT NULL while `b.x + 1` beside them goes nullable; `coalesce(b.x, 0)` stays NOT NULL; `where b.x + 1 is null` and `where (b.x collate nocase) is null` over a left join return the unmatched row; `left join lateral (…) l` announces `l.x + 1` nullable. All correct. An unqualified USING column (`select id from a full join b using (id)`) is refused as ambiguous: this was already the case before this change, and the change does not touch it.
- **Consumers of the join's output scope outside SELECT.** `planner/mutation/multi-source.ts` (`joinScope`) and `planner/mutation/backward-body.ts` (`bodyScope`) reuse the same scope the body was planned with to build identity captures and RETURNING projections; they still match the body's planning exactly, and only gain the more truthful nullable type on padded columns. Attribute ids are kept, so the attribute → table-reference mapping there is unaffected.
- **Docs.** `docs/types-inference.md` § Column reference types is accurate. The comment above `effectiveProjectionType` in `project-node.ts` still said a captured column type over an outer join is always stale, which is no longer true; fixed in this pass to say what the helper still covers. No other doc describes the old behaviour (searched `docs/` for null-extension wording).
- **Tests.** Both new tests reproduce the defect (implementer confirmed they fail with the wrapper made a pass-through) and pin which side is padded per join type, so both are kept. No test was cut and none added: the probes above added no new contract worth pinning.
- **Hygiene / DRY / types.** The new file is 42 lines with a comment that explains why (runtime resolves by attribute id; ON sees real rows), not what. The four inline copies of the padded-side test became two named helpers. No `any`. No resource or error-handling surface.
- **Performance.** The wrapper allocates one node only when it widens a resolved reference, at plan time. Not a concern.
- **Known gap carried over, not a ticket.** A materialized view or `maintained` table persisted under the old behaviour, with a NOT NULL column over a padded value, now sees a body that derives nullable: an MV goes stale and loosens on refresh, a maintained table declared NOT NULL fails its shape check on re-attach. This is the engine's existing behaviour for any changed body shape, and backwards compatibility is out of scope for the project at this stage (AGENTS.md), so nothing was filed.
- **Parser limit noted by the implementer.** `a left join (b join c)` cannot be written (parenthesized join sources are refused, pinned in `test/logic/01.1-select-projection-extras.sqllogic`); coverage uses a padded subquery over a join and a double-wrapped join instead. Nothing to do here.

Validation: `yarn workspace @quereus/quereus lint` clean; `yarn workspace @quereus/quereus test` 11216 passing, 0 failing. `test:store` and the non-quereus package suites were not re-run in review (the implementer ran store/isolation/bundle/sync/leveldb after build; the review edit is a comment only).
