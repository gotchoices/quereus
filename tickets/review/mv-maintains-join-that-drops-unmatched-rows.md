description: A materialized view over an inner join that keeps only matching rows (no foreign key guarantees every row has a match) used to be rebuilt in full on every write. It is now maintained incrementally: when a row of the looked-up table changes, the affected rows of the driving table are found by reading the driving table alone, so rows that lost their match are deleted even after the looked-up row is gone. Review the soundness gates and the new tests.
architecture: docs/mv-maintenance.md#join-residual-inner-join-keyed-by-its-driving-table
files: packages/quereus/src/core/database-materialized-views-plan-builders.ts (`buildJoinResidualPlan`, `resolveDrivingTable`, `selectLookupMode`, `lookupWritesKeepMembership`, `candidateLookupMode`, `compileLookupCandidateResidual`, `collectKeyEquiPairs`, `compileSeekResidual`, `compileKeyedResidual`), packages/quereus/src/core/database-materialized-views-plans.ts (`JoinResidualPlan`), packages/quereus/src/core/database-materialized-views-apply.ts (`applyLookupResidual`, `collectLookupResidualKeys`, `computeLookupResidualOps`, `staleCandidateDeletes`), packages/quereus/src/core/database-materialized-views.ts (`applyResidualBatch` NOTE), packages/quereus/src/core/database-materialized-views-analysis.ts (doc only), packages/quereus/test/incremental/maintenance-equivalence.spec.ts, docs/mv-maintenance.md, docs/incremental-maintenance.md, docs/materialized-views.md, docs/mv-query-rewrite.md
difficulty: hard
----

# Review: maintain an inner join that drops unmatched rows

Reported from SiteCAD (its tag view `EntityShared = EntityTag join SharedTag on tag`, where `SharedTag` is a maintained table derived from `EntityTag` itself). Before this change that body registered `'full-rebuild'`; it now registers `'join-residual'`.

## What changed

**Lookup side of the `'join-residual'` arm has two modes, chosen at create** (`selectLookupMode`):

| condition | mode | lookup key |
|---|---|---|
| `proveOneToOneJoin` holds (NOT-NULL foreign key), inner/cross, WHERE does not reference `P` | upsert-only (unchanged) | `P`'s primary key |
| otherwise: `inner` join, `collectKeyEquiPairs` finds pairs whose `P` columns are `isUnique` on `P`, and each pair's two columns declare the same collation | candidate diff (new) | `P`'s pair columns, pair order |
| otherwise | `null` → floor | — |

**Candidate diff** (per changed `P` key `k`, `computeLookupResidualOps` → `staleCandidateDeletes`): run the reverse residual (body, WHERE kept, keyed on `P.b = k`); run the candidate residual (`select <T pk in backing-key order> from T where T.a_i = :pk_i`, `T` alone); emit `delete-key` for every candidate not produced; upsert every reverse row. Soundness argument is in `applyLookupResidual`'s doc and `docs/mv-maintenance.md` § `'join-residual'`: a `T` row can join only `P[t.a]`, so a candidate the reverse residual did not produce has no output row; every op states the live truth for its key, so forward and lookup ops in one flush agree in either order.

- Key tuples with a NULL component are skipped in candidate mode (`collectLookupResidualKeys`); both candidate-mode residuals compile the seek form only (`compileSeekResidual`, new `seekOnly` option on `compileKeyedResidual`).
- `compileLookupMembershipResidual` and `JoinResidualPlan.lookupMembershipResidualScheduler` are gone; `lookupCandidateScheduler` replaces the latter. The foreign-key + `P`-referencing-WHERE case now takes the candidate diff.
- `collectSharedKeyPairs` / `SharedKeyPair` / `SharedKeyJoinInputs` renamed `collectKeyEquiPairs` / `KeyEquiPair` / `KeyEquiJoinInputs`; shared-key arm behaviour unchanged. `joinRefInfos` and `resolveDrivingTable` factored out of the two builders.
- Docs: `docs/mv-maintenance.md` shape 4 and § `'join-residual'` rewritten (new heading, so the anchor changed from `#join-residual-11-innercross-join-shape`; the one other link, in `docs/mv-query-rewrite.md`, is updated); `docs/incremental-maintenance.md`, `docs/materialized-views.md` summaries updated. Index advice for SiteCAD (`create index … on EntityTag(tag)`) is in the mv-maintenance section.

## Judgment calls the reviewer should check

- **Stricter collation gate than the ticket asked for.** Candidate mode additionally requires `normalizeCollation(T.a declared) === normalizeCollation(P.b declared)` for every pair (`candidateLookupMode`). `collectKeyEquiPairs` only guarantees the two *operand* collations match and that the comparison collation refines each declared collation; the candidate read and the reverse key filter compare under the *declared* collations (confirmed: `injectKeyFilter` builds `col = :pk_i` from the `TableReferenceNode` attribute type). With declared equal to `D` and the join comparing under something that refines `D`, the transitivity argument closes regardless of how operand types relate to declared ones. Costs nothing for real bodies.
- **The `ON` determinism check now runs for both modes** (hoisted into `buildJoinResidualPlan`). Before, an upsert-only foreign-key join with a volatile `ON` conjunct was not checked by the arm. Now it goes to the floor (pragma-gated reject). Behaviour change in a corner nobody should rely on.
- **Order of rejects.** Mode selection runs before `assertDeterministicJoinProjection`, as the 1:1 proof did before. A body whose join fits neither mode floors first, so a volatile projection there gets the floor's pragma-gated message, not the arm's hard reject — same as before for non-matching shapes.
- **Candidate residual is planned without `ANALYSIS_DISABLED_RULES`** (it has no join, so `join-predicate-pushdown` is irrelevant); this keeps the backlog ticket `debt-mv-shape-analysis-blind-to-pushed-predicates` from gaining a site. I edited that backlog ticket's prose to drop the deleted `compileLookupMembershipResidual` and to restate the consequence (an affected foreign-key join now loses only its upsert-only lookup, usually to the candidate diff).
- **Read-side rewrite unaffected.** `query-rewrite-matcher.ts` runs its own `proveOneToOneJoin` on the MV body, so a no-foreign-key join MV is not used to answer join queries. Its doc comment still says join MV bodies carry no WHERE — stale before this ticket, not touched.

## Tripwires added (`NOTE:`)

- `candidateLookupMode` doc: a foreign-key join with a `P`-referencing WHERE whose pair columns differ in collation now floors (it used to get the membership residual). Accepted; revisit if such a body shows up slow.
- `applyResidualBatch` (database-materialized-views.ts): lookup keys are counted at the forward residual's cost in the degrade-to-rebuild decision though a candidate-mode key also reads all `T` rows at that key.

## Seek confirmation (by inspection, no test)

Temporary probe (removed): `EntityTag` with 2000 rows over 50 tags, `analyze`, then the three-view chain. Candidate residual compiled cost: **2001.24 without** an index on `EntityTag(tag)`, **2.04 with** it. `query_plan` of the equivalent `select entity_id, tag from EntityTag where tag = 't1'` shows `INDEX SCAN … USING _primary_` + `FILTER` without the index and `INDEX SEEK EntityTag USING EntityTag_tag` with it.

## Tests added / changed (`test/incremental/maintenance-equivalence.spec.ts`)

- **"inner join that drops unmatched rows"**, two shapes (single-column key with `t(fk)` index; composite `(a, b)` key with `t(a, b)` index and `where p.name <> 'z'`), nullable `t` join columns, no foreign key. Per shape: asserts `'join-residual'` is registered; a scripted `p` delete while two `t` rows still match removes both output rows; a property (60 runs × ≤12 mutations) over t insert / join-column move (to NULL, to a missing `p`) / key change / delete / multi-row move, and p insert / rename / key change / delete / multi-row delete-by-name, checking `read(MV) == body` in-transaction and after rollback.
- **"join on a shared tag, fed by its own driving table"** — the SiteCAD `EntityTag → TagCount → SharedTag → EntityShared` chain with an index on `EntityTag(tag)`: asserts `EntityShared` registers `'join-residual'`; scripted steps in one transaction (tag reaching 2 by one insert; a third entity gaining a shared tag; two-row insert reaching 2 in one statement; tag dropping to 1 while one row still matches; shared → unshared → shared tag rewrite; one update making one tag unshared and another shared), all three views checked against their bodies after every step and after rollback.
- **Plan selection** — the three existing assertions switched to `lookupCandidateScheduler`; one added: a join with no foreign key registers `'join-residual'` with the candidate residual present.
- Mutation check run during implement: with `staleCandidateDeletes` disabled, 7 tests fail (both new property suites, both scripted p-delete tests, the SiteCAD chain, the existing P-WHERE "out of scope" flip, and the no-op suite's "scope exit still deletes every member").

Not covered by a test (by inspection): a pair with mismatched collation or logical type → floor; NULL in `P`'s key (a maintained `group by` NULL group) → skipped; outer/semi/anti joins still floor unless the shared-key arm takes them (existing floor suites green).

## Validation run

- `yarn workspace @quereus/quereus run lint` — clean.
- `yarn workspace @quereus/quereus run test` — 11300 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus run test:store` — 11293 passing, 30 pending, 0 failing.
- After rebuilding quereus `dist`: `@quereus/store` 2027, `@quereus/isolation` 475, `@quereus/sync` 879, `@quereus/bundle` 14 — all passing.
