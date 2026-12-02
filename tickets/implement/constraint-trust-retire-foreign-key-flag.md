description: Remove the switch that lets a storage module tell the optimizer never to rely on any foreign key that touches its tables, now that each foreign key records its own doubt, and refuse modules that still set the switch.
prereq: constraint-trust-retire-check-flag
architecture: docs/module-capabilities.md#surface-inventory
difficulty: medium
files:
  - packages/quereus/src/vtab/capabilities.ts (`permitsOrphanedForeignKeyRows` :143, the retired-keys table added by `constraint-trust-retire-check-flag`)
  - packages/quereus/src/planner/util/ind-utils.ts (`permitsOrphans` :56, `foreignKeyTrusted` :87 and its `NOTE:`, `lookupCoveringFK` :147, `seedTableForeignKeyInds` :241)
  - packages/quereus/src/planner/nodes/reference.ts (:220 comment; passes the node-resolved module to the seeder)
  - packages/quereus/src/func/builtins/schema.ts (:347 `foreign_key_info.verified`)
  - packages/quereus/src/planner/analysis/coverage-prover.ts (:88 comment), packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts (:470 comment), packages/quereus/src/schema/lens-compiler.ts (:925 comment)
  - packages/quereus/test/optimizer/fk-trust-gated-by-capability.spec.ts
  - docs/invariants.md (OPT-059 :555), docs/module-capabilities.md (signaling table, the FK surface row :58, § Constraint verification state), docs/mv-constraints.md, docs/mv-maintenance.md, docs/optimizer-fd.md, docs/optimizer-joins.md, docs/optimizer-rule-families.md, docs/optimizer-rules.md
----
Second of three removal tickets planned by `constraint-trust-retire-module-wide-flags` (direction decided by Nathan Allan, 2026-12-01). The design constraints listed in `constraint-trust-retire-check-flag` apply here too: remove the flag with its last reader, no replacement module-wide switch, no weakened declarations, and planner behaviour for a module that marks everything unverified equals today's under the flag.

## What changes

`foreignKeyTrusted(childSchema, fk, parentSchema, childModule, parentModule)` is `fk.unverified !== true && !permitsOrphans(childModule) && !permitsOrphans(parentModule)`. It becomes the foreign key's state only. Remove `permitsOrphans` and the module parameters of `foreignKeyTrusted`; remove the module parameters of `lookupCoveringFK` and `seedTableForeignKeyInds` only if nothing else in them uses the module — `fkChildNullable` still takes `childModule` until `constraint-trust-retire-module-wide-flags` removes the NOT NULL flag, so leave what it needs. The `NOTE:` on `foreignKeyTrusted` about the two producers reading the capability off different module objects no longer applies once no module is read for trust; delete it (or cut it down to what still holds for `fkChildNullable`).

Add `permitsOrphanedForeignKeyRows` to the retired-keys table that `registerModule` checks, with the replacement text: "mark each foreign key unverified (`ForeignKeyConstraintSchema.unverified`, `setConstraintVerification`), on the child table's foreign key; a module that removes parent rows out of the engine's sight marks the foreign keys that reference them (`getReferencingForeignKeys`)".

## The parent side — the one place behaviour moves to the module

Today the flag on the module that owns a **parent** table untrusts every foreign key that references it, including one declared on another module's child table: an orphan-permitting parent backend can delete a parent row through a path the engine never sees. Per-constraint state lives on the child's foreign key ("whichever side made the orphan", module-capabilities.md), and the engine cannot know on its own that a parent module deletes rows unseen. So that responsibility moves to the parent module: when it removes (or may have removed) parent rows the engine did not see, it marks the referencing foreign keys unverified through `db.schemaManager.getReferencingForeignKeys(parentSchema, parentTable)` and `setConstraintVerification(childSchema, childTable, { foreignKeys: { name: false } })`. A child table created later starts verified, which is correct: it is empty, so it holds no orphans, and an `add constraint … foreign key` over existing child rows is scanned (or marked, with `foreign_keys` off).

This is the one case where "a module that marks every constraint of its own tables unverified behaves as under the flag" does not hold by itself: a foreign key on a *different* module's child table that references the module's table stays trusted unless the parent module marks it. State this in module-capabilities.md § Constraint verification state ("Reporting it") and in the FK surface row's replacement text. Rows deleted through the ingestion seam (`ingestExternalRowChanges`) are the engine's to handle and are tracked by `tickets/blocked/constraint-trust-replicated-rows-at-the-ingestion-seam.md`; do not touch them here.

## Tests

`optimizer/fk-trust-gated-by-capability.spec.ts` sets up orphans with `pragma foreign_keys = false` (which already marks the foreign key unverified) and compares "cap on" with "cap off". Convert it:

- "cap on, child side" → the shared unverified-module helper from `constraint-trust-retire-check-flag` (foreign keys only); same expectations. This pins "everything unverified equals today's flag".
- "cap on, parent side only" (:148, :274, :282) → the parent module marks the child's foreign key through `getReferencingForeignKeys` + `setConstraintVerification`; same expectations, and assert that a sibling foreign key it does not reference still folds.
- Cases that only restate `constraint-verification.spec.ts` ("an unverified foreign key stops the anti-join fold" is OPT-059's guard) are dropped, not converted. Rename the file/describe so it no longer names the flag.
- Extend the guard test from the CHECK ticket with the new key (one more assertion, not a new test).

## Edge cases & interactions

- At-most-one (`checkFkPkAlignment`), write-time enforcement, write ordering and delete routing over join views, selectivity, lens basis-FK matching and the lens existence-anchor inclusion facts never read the flag; unchanged. Inspection (the list is in module-capabilities.md).
- `foreign_key_info(t).verified` now reports the state alone. A foreign key whose parent is on another module that used to set the flag reads 1 unless marked. Inspection.
- Maintained tables: their foreign-key state follows maintenance marks (`markForeignKeysUnscanned` etc.); none read the flag. Grep to confirm.
- A self-referencing foreign key: child and parent are the same table; marking is on that table. No special case.
- `foreignKeyTrusted` with `parentSchema` undefined (introspection of a malformed schema): only the state is read now, so the parameter may go; keep the signature change minimal and update `schema.ts`'s call.
- OPT-059: rewrite its text without the module clause, keeping its number and title (the register's rule: retired numbers are never reused; this is a rewrite, not a retirement). Mind the register's word cap (`tickets/blocked/invariant-register-outgrows-word-cap.md`): the rewrite must not grow it.

## TODO

- Remove `permitsOrphanedForeignKeyRows` from `ModuleCapabilities`; add it to the retired-keys table.
- `foreignKeyTrusted` reads the state only; remove `permitsOrphans`; trim parameters and call sites; delete or cut the `NOTE:`.
- Comments naming the flag: reference.ts :220, coverage-prover.ts :88, rule-fanout-lookup-join.ts :470, lens-compiler.ts :925.
- Convert the spec as above; extend the guard test.
- Docs: invariants.md OPT-059; module-capabilities.md (signaling table, FK surface row removed, § Constraint verification state: drop the OR-ed flag for FK, add the parent-side responsibility); mv-constraints.md, mv-maintenance.md, optimizer-fd.md, optimizer-joins.md, optimizer-rule-families.md (two places), optimizer-rules.md. `grep -rn "permitsOrphanedForeignKeyRows\|orphan-permitting" docs packages/*/README.md packages/*/src` must come back empty at the end (other than the retired-keys table).
- Run `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/quereus lint`, `yarn docs:check`.
