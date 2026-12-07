description: When a logical table is split across several storage tables, rows are matched up by their key columns. The matching now treats a key column declared NOT NULL but never checked as able to hold an empty (NULL) key, so such a row is found on read and reached by writes, while tables whose keys are checked plan exactly as before.
prereq: constraint-trust-retire-module-wide-flags, null-test-folds-on-verified-not-null
architecture: docs/lens-default-mapper.md
files:
  - packages/quereus/src/planner/mutation/capture-correlation.ts
  - packages/quereus/src/planner/mutation/multi-source.ts
  - packages/quereus/src/planner/mutation/lens-enforcement.ts
  - packages/quereus/src/planner/mutation/decomposition.ts
  - packages/quereus/src/schema/lens-compiler.ts
  - packages/quereus/test/util/unverified-module.ts
  - packages/quereus/test/lens-put-fanout.spec.ts
  - packages/quereus/test/lens-advertisement.spec.ts
  - docs/lens-default-mapper.md, docs/vu-operators.md, docs/view-updateability.md, docs/module-capabilities.md
----
## Summary

A key correlation must be NULL-safe (`l = r or (l is null and r is null)`) when both sides can hold NULL in the rows being read; "can hold NULL" is now `!columnNeverNullOnRead`, not `!column.notNull`.

- Correlations planned per statement (decomposition write fan-out, join-view writes, lens enforcement) go through the one gate `keyColumnInfo`, which now reads verification state. `requireKeyColumns` (multi-source) and the lens set-level primary-key site route through it instead of reading `notNull` by hand.
- The lens read body, compiled once at deploy, emits every stitch ON pair and the EAV entity correlation NULL-safe unconditionally; the planner's `IS NULL` fold (from `null-test-folds-on-verified-not-null`) reduces it to `=` when either side is verified NOT NULL, and plans are dropped when verification changes. Verified-key lenses plan identically to before.
- New reproduction in `lens-put-fanout.spec.ts` ("a key declared NOT NULL but unverified"): read returns the NULL-keyed row, a keyed UPDATE reaches the component (and is refused by its NOT NULL re-check), a keyed DELETE removes every component. `TotalMemoryModule` gained a scan-skipping `set not null` arm to stage this.
- Implementer filed `bug-lens-key-lookup-scans-whole-basis` and `bug-optional-member-write-on-null-keyed-row-fails-not-null` (backlog).

See `ticket(implement): constraint-trust-key-correlation-reads-column-state` for the full measurement notes (plan comparisons before and after).

## Review findings

**Checked by reading the diff:** `keyColumnInfo` / `columnNeverNullOnRead` semantics (unknown column still reads nullable; the `derivation.unverifiedNotNull` arm is covered too); every `keyColumnInfo` caller (decomposition ×6, multi-source, lens-enforcement ×2) now picks up the verification-aware answer; the lens-compiler change removes all schema-state reads from the compiled body, so the body text can no longer go stale; unused parameters were removed cleanly (`buildKeyEquiJoin`, `eavContext`, `EavContext`); the left-deep join only ever correlates a member against the anchor (never against a null-extended optional member), so folding `anchor.k is null` inside an ON is sound.

**Checked by running code** (scratch spec, deleted afterwards):
- Plan invalidation: a prepared `select * from x.T` over a lens with a NULL-keyed row in a NOT NULL basis key, run once with the key falsely marked verified (`setConstraintVerification`, row dropped as expected under the folded `=`), then again after marking it unverified, now returns the NULL-keyed row. So the "plans are dropped on `table_modified`" claim holds for a lens read through a prepared statement.
- EAV: a pivot entity column declared NOT NULL but unverified, holding a NULL-keyed triple, is read back for the NULL-keyed logical row (`city: 'X'`); the planned subquery keeps the NULL-safe disjunction.

**Correctness / error handling:** no defects found. The only edge the implementer left open (lens row-local re-read address gating on the logical declaration) is unreachable today, because the basis NOT NULL re-check refuses every write to such a row first. Recorded as a `NOTE:` tripwire at the `buildLogicalRowAddressPredicate` call in `lens-enforcement.ts`.

**Docs:** lens-default-mapper.md, vu-operators.md and view-updateability.md were updated by the implementer and are accurate; the anchors they link (`optimizer-const.md#5a-…`, `module-capabilities.md#constraint-verification-state`) exist. docs/module-capabilities.md § Constraint verification state lists every NOT NULL read-side consumer and was missing the key correlations. Fixed: added them to the NOT NULL row. docs/lens-constraints.md still describes the row address as gated on the logical declaration, which is still true.

**DRY / modularity:** `requireKeyColumns` now resolves index → name → index through `keyColumnInfo`. That costs one extra linear lookup per key column at plan time. Left as is, because a second index-based entry point would add surface for no measurable gain. No other duplication found.

**Performance:** verified-key lenses plan identically (implementer's measurement; spot-checked through the existing plan-shape tests). Pairs whose keys are both unverified lose equi-pairs and the asserted-keys proof. That is already an accepted-tradeoff `NOTE:` at `buildKeyEquiJoin`, extended for this case; it was not re-litigated.

**Tests:** the new reproduction is the bug's own regression test and stays. The reworked plan-shape tests now assert on the planned read instead of body text, which is the correct layer now that body text is unconditional. The `lens-advertisement.spec.ts` body-text expectation is a direct consequence. No tests cut, none added.

**Type safety / resource cleanup:** no `any`; tests close their databases in `finally`. Nothing to report.

**Validation:** `yarn workspace @quereus/quereus lint` is clean. `yarn workspace @quereus/quereus test` passes 11257 tests, with 23 pending. Store mode was not re-run in review; the implementer ran the lens/decomposition subset.
