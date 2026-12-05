description: When an application declares a maintained table whose stored rows already exist and its storage module vouches that those rows are current, the table is registered without recomputing every row from its sources. Built, reviewed, and one foreign-key gap closed in review.
prereq: derivation-stamp-staged-by-full-rederivation
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`createMaintainedTable`, `backingVouchesForRows`, `sourcesAllowAdopt`, `adoptMaintainedDerivation`, `validateAdoptedForeignKeys`, `registerAdoptedDerivation` / `revertAdoptedDerivation`, `startsOverUncheckedStoredRows`, `markForeignKeysUncheckedWhileOff`)
  - packages/quereus/src/schema/derivation-stamp.ts (`sourceDefinitions` input)
  - packages/quereus/src/schema/derivation.ts (`splitQualifiedSourceName`, now over `splitBaseKey`)
  - packages/quereus/src/core/database-transaction.ts (`hasChangeLogEntry`), packages/quereus/src/core/database.ts (`_transactionWroteTable`)
  - packages/quereus/src/vtab/backing-host.ts (obligation 1 wording)
  - packages/quereus/test/util/stamp-keeping-module.ts, packages/quereus/test/derivation-stamp.spec.ts
  - docs/mv-backing-host.md (§ Derivation stamp, § Adopt on create), docs/materialized-views.md, docs/module-authoring.md, docs/module-capabilities.md
----
## What shipped

`create table … maintained as` now chooses, right after the table is created, between **adopt** (register the derivation over the rows the module already stored, without running the body) and the existing **verify-by-diff attach**. Adopt is taken only when all of these hold (`backingVouchesForRows`): not a schema unwind; every source is in the table's own module, every maintained source is live, and neither a source nor the table has an entry in the open transaction's change log (`sourcesAllowAdopt`); the backing host resolves and keeps derivation stamps; and the stamp this declaration computes equals the stored one. Adopt runs the self-reference and cycle checks, the same registration gates as attach (shared tail with catalog import's `adoptMaterializedView`), scans declared foreign keys over the stored rows when `foreign_keys` is on, and fires `materialized_view_added`. It writes, stages and cascades nothing.

The stamp gained a `sourceDefinitions` input (canonical DDL of every source table and view), because a module without a catalog re-declares sources each session and a declaration change the body depends on (a filtered column's collation, a view's body) would otherwise leave the stamp equal. Host obligation 1 now says a `replaceContents` counts as a committing write.

See `ticket(implement): maintained-table-create-adopts-vouched-backing` for the implement-stage handoff, including the relay notes for SiteCAD's lamina module (both stamp methods; `isMaintenanceLive`-driven voiding including `replaceContents`; `getBackingHost` must resolve right after `createBacking`; any source declaration change forces one recompute).

## Review findings

**Fixed in this pass**

- **Foreign keys stayed "verified" over stored rows nobody checked (defect, fixed).** With `foreign_keys` off, a maintained table created over rows its module already stored kept its declared foreign keys verified: adopt skipped the scan, and the attach arm's `markForeignKeysUnscanned` marks only when its diff writes a row, so unchanged stored rows were never marked either. The planner relies on a verified key (join elimination), so a parent row deleted while the table was undeclared could produce wrong results downstream. Reachable only when the module's stamp voiding is precise (voids on source writes only — a parent need not be a source) and the app declares with `foreign_keys` off. Fix: `createMaintainedTable` probes, before either arm, whether the new table already holds rows while the pragma is off and it declares a foreign key (`startsOverUncheckedStoredRows`, a `limit 1` read, run only in that combination), and if so marks the keys unverified after the arm completes (`markForeignKeysUncheckedWhileOff`, factored out of `markForeignKeysUnscanned`). Covers both arms; a memory-module create is empty at that point, so its behavior is unchanged. Test added: *leaves a foreign key unverified over stored rows it adopts with foreign_keys off* (failed before the fix with `verified: 1`). Docs: mv-backing-host.md § Adopt on create, materialized-views.md, module-capabilities.md § What unchecked maintenance marks.
- **DRY:** the new `splitQualifiedSourceName` re-implemented `splitBaseKey` (`util/qualified-name.ts`). It now delegates, keeping only its `main` default for an unqualified entry. The broader hand-spelled-name class is already tracked by `debt-qualified-base-name-spelled-by-hand`.

**Checked, no change needed**

- *Change-log gate soundness.* Row-time maintenance writes into a maintained table are recorded in the change log (`recordMaintenanceChanges`), so an upstream whose rows changed earlier in the same transaction is seen by gate 5, not only direct source writes. A write that cancels out removes its row entry but leaves the table's map in the layer, so `hasChangeLogEntry` still sees it, as the handoff claims. A write rolled back to a savepoint leaves with its layer, which is correct.
- *Shape planned before registration vs the attach path's shape.* `buildDeclaredTableSchema` resolves exactly as `createTable` does, so the `against` table matches; any divergence could only cause a stamp mismatch (verify path), never a false match. The round-trip test confirms the adopt-computed stamp equals the attach-stored one.
- *Revert path.* `revertAdoptedDerivation` now also calls `unregisterMaterializedView`, which is idempotent (`releaseRowTime`), so the catalog-import caller is unaffected. On a registration or foreign-key failure the table reverts to plain and `createMaintainedTable` drops it, as on attach.
- *Deviations from the plan.* `sourceDefinitions`: accepted — needed for soundness for catalog-less modules; the cost (one recompute after any source declaration change) is documented. No savepoint around the adopt foreign-key scan: accepted — it is read-only. Invariant MV-024 not extended: accepted — `docs/invariants.md` is 17 words under its cap, and mv-backing-host.md § Adopt on create carries the rule.
- *Tests.* The implementer's four tests each pin a gate or a stamp input with real branching (two were confirmed to fail with the gate/input removed); none restate wiring. Kept all.
- *Docs.* Read every doc the diff touched plus module-capabilities.md and mv-constraints.md (the verification-state docs it should have touched); module-capabilities.md was missing the new marking site, now added. `node scripts/check-docs.mjs` passes.

**Left as is (noted, not ticketed)**

- A failed create on either arm drops the table, which for a durable module also discards its stored rows; the next session recomputes. This predates adopt and is correct, only costly. Not parked.
- Inspection-only paths (no new tests, by the tests-must-pay rule): rollback of a transaction that adopted (schema undo drops the table, as for attach), the explicit `maintained (cols)` form (the shape and `columns` are built the same way on both arms), a replicating host (gate 3 guarantees the host resolves before `registerMaterializedView`, so the replicable gate runs).
- The existing `captureChanges: false` `NOTE:` on `sourcesAllowAdopt` stands as the tripwire for ingestion during declaration.
- `materialized-view-helpers.ts` is 3,817 lines (`wc -l`); size debt already tracked in `debt-oversized-source-files`.

**Validation**

- `yarn workspace @quereus/quereus run lint` — exit 0.
- `yarn workspace @quereus/quereus run test` — 11270 passing, 23 pending, 0 failing.
- `yarn workspace @quereus/quereus run test:store` — 11263 passing, 30 pending, 0 failing.
- `node scripts/check-docs.mjs` — Docs OK.
