description: When a logical table is split across several storage tables, rows are matched up by their key columns. The matching now treats a key column declared NOT NULL but never checked as able to hold an empty (NULL) key, so such a row is found on read and reached by writes, while tables whose keys are checked plan exactly as before.
prereq: constraint-trust-retire-module-wide-flags, null-test-folds-on-verified-not-null
architecture: docs/lens-default-mapper.md
files:
  - packages/quereus/src/planner/mutation/capture-correlation.ts (`keyColumnInfo` now reads `columnNeverNullOnRead`; JSDoc and the `captureKeyEquality` NOTE reworded)
  - packages/quereus/src/planner/mutation/multi-source.ts (`requireKeyColumns` routes through `keyColumnInfo`; invariant-1 wording)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (`collectLensSetLevelConstraints` primary-key `nullSafe` routes through `keyColumnInfo`; same answer, the logical table has no state)
  - packages/quereus/src/planner/mutation/decomposition.ts (`anchorKeyCorrelation` doc only; its `keyColumnInfo` callers pick up the new answer)
  - packages/quereus/src/schema/lens-compiler.ts (`buildKeyEquiJoin`, `eavContext`, `buildEavSubquery`: NULL-safe form unconditionally; unused table parameters removed; accepted-tradeoff NOTE extended)
  - packages/quereus/test/util/unverified-module.ts (`TotalMemoryModule` gains a scan-skipping `set not null` arm)
  - packages/quereus/test/lens-put-fanout.spec.ts (new reproduction; plan-shape suites now pin the folded plan)
  - packages/quereus/test/lens-advertisement.spec.ts (surrogate body-text expectation)
  - docs/lens-default-mapper.md, docs/vu-operators.md, docs/view-updateability.md
----
## What changed

The rule: a key correlation must be NULL-safe (`l = r or (l is null and r is null)`) when both sides can hold NULL in the rows being read. "Can hold NULL" is now `!columnNeverNullOnRead`, not `!column.notNull`.

- **Planned per statement** (decomposition write fan-out, join-view writes, lens enforcement): `keyColumnInfo` answers `nullable: index < 0 || !columnNeverNullOnRead(schema, index)`. `requireKeyColumns` used to build `KeyColumnInfo` from `col.notNull` by hand; it now calls `keyColumnInfo`, so there is one gate. The lens-enforcement primary-key count site also calls it; for the logical table that is the declaration, so behaviour there is unchanged.
- **Compiled once at deploy** (decomposition read body): every stitch-key ON pair and the EAV entity correlation are emitted NULL-safe unconditionally, with a comment saying why (the body outlives a verification change; the planner's Pass 0 fold from `null-test-folds-on-verified-not-null` drops the disjunct when either side is verified NOT NULL). `lens-compiler.ts` no longer imports `keyColumnInfo`.

## Measurements (`select op, detail from query_plan(…)`, memory module)

Lens: anchor `W_core` + mandatory `W_req` + optional `W_tag`, logical-tuple key `id`.

- **All stitch keys verified, before vs after**: plans for `select * from x.W`, `select * from x.W where id = 1` and `update x.W set tag = 'z' where id = 1` are identical line for line. The full read is `LEFT MERGE JOIN` over `INNER MERGE JOIN`; the update keeps the `KEY SET SEMI JOIN … via _primary_` (IN form).
- **The point read is not a seek, before or after.** The `FILTER WHERE id = 1` sits above `ASSERTED KEYS` and every member is index-scanned. That is pre-existing: predicate pushdown has no arm for `AssertedKeysNode`. A single-source lens shows the same. Filed as `bug-lens-key-lookup-scans-whole-basis` (backlog). The ticket's "a seek for the point read" expectation was never true at HEAD.
- **Anchor `W_core.id` and `W_tag.id` NOT NULL but unverified, `W_req.id` verified**: after, only the `W_tag` pair keeps the NULL-safe condition (`LEFT JOIN ON condition` + CACHE, nested loop). The `W_req` pair stays `INNER MERGE JOIN`. Before, both pairs were merge joins.
- **EAV** (anchor `E_core`, pivot `E_eav(eid, attr, val)`, verified keys): the inner subquery plans are identical before and after. Only the PROJECT node's detail text, which echoes the subquery's SQL as written, now shows the NULL-safe spelling.
- Side effect to know about: when both keys of a pair can hold NULL, the join has no equi-pair, the lens prover can no longer prove the logical key through it, and the `ASSERTED KEYS` node disappears from that lens's plans. Writes may then take the commit-time key check. This only happens where the old plan read wrong answers, and it is recorded in the extended `NOTE:` at `buildKeyEquiJoin` and in docs/lens-default-mapper.md § Current limitations.

## Body text and hashing

The compiled body text changes for every decomposition lens: it now always carries the NULL-safe disjunction (visible in `quereus_effective_lens`, `explain`, and the snapshot's `getBody`). I found nothing that hashes or persists it:
- `LensDeploymentSnapshot.basisHash` hashes the basis declared schema.
- Advisory ack fingerprints (`computeAdvisoryFingerprint`) use code, site, columns, cardinality band and covering structure, not the body.
- `lensGetBodyChanged` (materialized views over a lens) compares the old and new view SQL in the same process. Both are compiled by the same code, so it sees no spurious change.
- quereus-sync reads `relationBacking` (column provenance), not the join condition.

No hash moves.

## Tests

- **New** (`lens-put-fanout.spec.ts`, "a key declared NOT NULL but unverified"): anchor with a nullable key, mandatory and optional members whose `id` holds a NULL-keyed row and is then `set not null` (unverified). It asserts three things:
  - The NULL-keyed logical row reads back with its member values. At HEAD it was dropped, because the inner join to the mandatory member used a plain `=`.
  - `update x.T set b = 5 where id is null` is rejected with `NOT NULL constraint failed: T_b.id`. At HEAD it silently updated nothing. Now the base UPDATE reaches the component and re-checks its whole row, the same rule `lens-row-local-null-write.spec.ts` pins for a sibling-column update of a row stored before the rule.
  - `delete from x.T where id is null` removes every component. At HEAD the T_b and T_c rows were left as orphans.

  I confirmed it fails at HEAD by swapping the three changed source files back and running it. The ticket asked for "an update addressed to it changes it". That cannot happen for a member row whose own key violates its declared NOT NULL, so the DELETE stands in for the state change. The reviewer may prefer a different shape.
- **Reworked**: the "plan shape" and "MIXED nullability" suites asserted the body text had no `is null`. They now assert that the planned read is an equi-join with no NULL-safe arm left (`expectEquiStitch`). The nullable-keys case also asserts the planned read keeps the arm. The `in (select …)` / `exists` write-side assertions are unchanged.
- **Updated**: `lens-advertisement.spec.ts` surrogate test now expects the NULL-safe spelling of the positional pair.
- **Helper**: `TotalMemoryModule` now treats `alter column … set not null` on a nullable column as declare-without-scan, answered unverified. No existing test used `set not null` on that module. Its add-column arm moved into a private method and is unchanged.

## Validation

- `yarn workspace @quereus/quereus test`: 11257 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus lint`: clean.
- Store mode (`QUEREUS_TEST_STORE=true`, logic.spec grep `lens|decomp|null-safe|nullable-primary`): 9 files passing. The full `yarn test:store` was not run.

## Known gaps / for the reviewer

- **Optional-member write on a NULL-keyed row** whose member key is NOT NULL but unverified: the matched UPDATE now reaches the component, but the materialize INSERT still proposes the NULL key. The member's NOT NULL rejects it before `on conflict do nothing` can cede the row. Documented in docs/lens-default-mapper.md § Current limitations; filed as `bug-optional-member-write-on-null-keyed-row-fails-not-null` (backlog, contrived).
- **Lens row-local re-read address** (`lens-enforcement.ts` `buildLogicalRowAddressPredicate`) still gates on the logical table's declaration, as the ticket intended. A logical key declared NOT NULL over an unverified basis key holding NULL would be addressed with a plain `=`. I could not reach a silent pass: any update of such a row is rejected by the basis NOT NULL re-check first, and a nullable anchor under a NOT NULL logical key fails deploy. No ticket.
- `pragma default_column_nullability = nullable`: both kinds of site take the NULL-safe form, as before. The `captureKeyEquality` NOTE still holds.
- Docs updated: lens-default-mapper.md (stitch rule, DELETE correlation, two limitation bullets), vu-operators.md and view-updateability.md (join-view key correlation wording). docs/vu-mutation-context.md does not restate the rule.
