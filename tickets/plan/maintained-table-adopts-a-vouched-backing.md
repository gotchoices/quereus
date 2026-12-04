----
description: Every time an application declares a maintained table whose stored rows already exist, the engine recomputes all of them from the source tables to check them, a cost that grows with the data. A storage module that can vouch its stored rows are current should be able to say so, and the engine should then reuse them without recomputing.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`createMaintainedTable` ~1776, `attachMaintainedDerivation` ~1219, `adoptMaterializedView` ~766, `buildTableDerivation` ~596)
  - packages/quereus/src/schema/manager.ts (`tryAdoptPreExistingBacking` ~3736 and its call ~3687 — the catalog-import adopt gates)
  - packages/quereus/src/vtab/backing-host.ts (`BackingHost` ~228, where the two optional methods would go)
  - packages/quereus/src/schema/function.ts (`BaseFunctionSchema.replicable` ~170, next to where a `version` would go)
  - packages/quereus/src/core/database.ts (`createScalarFunction` ~1799, `registerFunction` ~1875, `registerCollation`)
  - docs/mv-backing-host.md (§ Cross-module atomicity, the adopt-without-refill gates)
  - docs/materialized-views.md (§ CREATE TABLE … MAINTAINED AS, § ALTER TABLE … SET MAINTAINED AS, § REFRESH MATERIALIZED VIEW)
  - docs/mv-schema-change.md (staleness causes, including § A source's verification change and § Body-function drift)
  - docs/module-capabilities.md (§ Constraint verification state)
----
<!-- resume-note -->
RESUME: A prior agent run on this ticket did not complete.
  Prior run: 2026-12-04T22:14:51.390Z (agent: claude)
  Log file: C:\Projects\Quereus\tickets\.logs\maintained-table-adopts-a-vouched-backing.plan.2026-12-04T22-14-51-390Z.log
Read the log to see what was done. Resume where it left off.
If the prior run hit a timeout or repeated error, be cautious not to rush into the same situation.
<!-- /resume-note -->

# A maintained table adopts a backing that vouches for its rows

Filed from SiteCAD, whose storage module (lamina) keeps a maintained table's rows durably and wants them reused on the next open instead of rebuilt. Measured against `@quereus/quereus` 5.9.0.

## What happens today

An application that keeps no Quereus catalog — lamina, for one — starts each session with an empty catalog and declares its schema again with `apply schema`. A maintained table therefore goes through `createMaintainedTable` every session. `createTable(stmt, preferBacking)` reaches the module's `createBacking`, which may reuse rows it already stored; then `attachMaintainedDerivation` always runs the body over every source row and diffs the result against the stored rows ("verify by diff, never trust").

The one path that registers a derivation without running its body is `adoptMaterializedView`, and it is reached only from catalog import with `trustBackings`, which quereus-store drives after its clean-shutdown check. A module that does not rehydrate a catalog never gets there.

Measured in SiteCAD (node, 5,000 source rows, 15,000 maintained rows, reopen of a lamina in-memory store): the reopen's `apply schema` took 63–70 ms without the maintained table, 211–248 ms with it on an in-memory backing, and 327–434 ms with it on lamina's durable backing. The whole first apply was 598 ms at 5,000 source rows and 1.9 s at 20,000. Adopting the stored rows should bring the durable case close to the first figure.

## Why the body hash is not enough

What a body computes depends on more than its SQL text. SiteCAD's body calls an application function (`name_segments`) whose rule can change in a new app release with no change to the SQL. So the reuse check has to cover the functions and collations the body calls, not only `bodyHash`.

## Proposed change

Everything below is optional for a module. One that implements nothing behaves exactly as today.

- **A derivation stamp.** Quereus computes a string that identifies what a maintained table's body computes: `bodyHash`, an edition for Quereus's own built-in functions and collations (the package version, or a number bumped when built-in semantics change), and the name and `version` of every application-registered function, table-valued function and collation the body references. Function and collation registration takes a new optional `version?: string`. If the body references an application function or collation without a `version`, or one not declared deterministic, the table has no stamp and is never adopted.
- **Two optional `BackingHost` methods.**
  - `readDerivationStamp?(): Promise<string | undefined>` returns the stamp stored with the backing's committed rows. It returns `undefined` when there is none, or when the module has voided it because rows changed without maintenance.
  - `stageDerivationStamp?(conn: VirtualTableConnection, stamp: string): void` stages the stamp with the connection's pending maintenance. It commits or rolls back with that maintenance.
- **Adopt on create.** In `createMaintainedTable`, after `createTable(stmt, true)` and the declared-shape check, resolve the backing host. Adopt instead of attaching when all of these hold:
  - the table has a stamp, and `readDerivationStamp()` returns that same stamp;
  - every source table the body reads is stored by the backing's own module — the analogue of `tryAdoptPreExistingBacking`'s gate 4, since a source in another module may just have been refilled;
  - every source that is itself a maintained table was adopted in this same apply.

  To adopt, register the derivation without running the body: the `attachDerivation` + `registerMaterializedView` tail that `adoptMaterializedView` uses, keeping its cycle and self-reference checks. Otherwise run today's `attachMaintainedDerivation` (verify by diff), then `stageDerivationStamp` in the same transaction, so the next open can adopt.
- **Re-stamp on every full re-derivation.** `alter table … set maintained as` (which the schema differ emits when the body changes) and `refresh` both re-derive in full, so each stages the new stamp when it finishes. Incremental row-time maintenance never touches the stamp. Keeping the stamp honest when rows change outside Quereus is the module's job.
- **A stale maintained table has no valid stamp.** Going stale detaches row-time maintenance ([mv-schema-change.md](../../docs/mv-schema-change.md)), so every source write after that leaves the stored rows behind while the stored stamp still matches. Constraint trust adds causes of staleness that involve no DDL: a foreign key the body's join was eliminated through becoming unverified, a NOT NULL behind a proved key becoming unverified, and body-function drift. The module has to void the stamp no later than the commit of the first source write that maintenance skipped. Engine-marked doubt lands before that write reaches the module (module-capabilities.md § Constraint verification state, guarantee 3), so a module that checks at commit time whether the backing's maintenance is live will see the stale state in time. Quereus has to make that answerable: either expose whether a backing's maintenance is live (not merely whether a derivation is attached, since a stale table keeps its derivation), or tell the backing host when the table goes stale. This is the same logical-staleness window quereus-store's durable stale-MV set covers, so the plan may find one mechanism serves both.
- **The stamp covers what the plan relied on, not just what the SQL says.** Rows filled under a plan that eliminated a join through a verified foreign key are right only while that key holds. `adoptMaterializedView` builds the derivation from the body as planned now, against the current verification state, which may differ from the state the stored rows were computed under. Put the optimized plan's source set (`TableDerivation.sourceTables`) and the proved key in the stamp, so adopt declines exactly when `describeSourceDrift` would decline a live recompile. This matters once verification state survives a reopen (`constraint-trust-foreign-keys-of-databases-written-before-trust-state`); until then every constraint reads verified at open, as it does today.

Things for the plan to settle:

- How `version` relates to the existing `replicable` flag. `replicable` asserts a function is bit-identical across peers and app versions; a versioned function is one whose output may change between versions, with the version saying when. They may be one concept or two.
- Whether quereus-store implements the two methods too. It would let a store without a clean-shutdown attestation adopt per table. Not needed by SiteCAD.
- Where the stamp check sits relative to the commit-order work in `backing-connections-commit-after-their-sources`: a stamp staged on the backing's connection is only as atomic with its rows as that connection's commit is with its sources.

## Acceptance

- With a test backing host implementing both methods: declare a maintained table, write sources, commit; drop the engine and declare the same table on a fresh one over the same storage — the body does not run, and reads return the stored rows. Change the version of a function the body calls (or the body) and the body runs again and the new stamp is staged.
- A maintained table made stale by a source foreign key becoming unverified, followed by a source write and commit: the stored stamp is void after reopen, and the body runs.
- A module that implements neither method sees no change in behaviour.
- `docs/mv-backing-host.md` documents the two methods, the stamp's inputs and the adopt-on-create gates; `docs/materialized-views.md` notes that create, `set maintained` and `refresh` stage the stamp.
- A published `@quereus/quereus` release carrying the change. SiteCAD's lamina tickets (`lamina-backing-carries-a-derivation-stamp`, `entity-tags-persist-in-the-scenario-store`) implement the module side and adapt to whatever shape is released.
