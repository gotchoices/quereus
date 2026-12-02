description: A logical table keeps the key and NOT NULL conclusions the lens prover drew from its storage tables when the logical schema was applied, even after those storage tables change. Queries can then return duplicate rows, and writes through the logical table can insert duplicates its declared unique key forbids. The fix re-proves a logical table whenever a storage table its body reads has changed since the last proof.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/lens-prover.ts (`proveLens`, `planBody`, `computeLensAssertedKeyFds` / `assertedFdForObligation`, `revalidateRowTime`, `classifyNotNullConstraint` and its `NOTE:`)
  - packages/quereus/src/schema/lens.ts (`LensSlot.obligations`, `LensSlot.readOnly` — add the basis snapshot field here)
  - packages/quereus/src/schema/lens-compiler.ts (~:203, records `obligations` / `readOnly` on the slot after `proveLens`)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (`collectLensRowLocalConstraints` :440, `collectLensRowLocalLogicalChecks` :551, `collectLensForeignKeyConstraints` :1118, `collectLensSetLevelConstraints` :1461, `hasCommitTimeSetLevelObligation` :1550)
  - packages/quereus/src/planner/mutation/single-source.ts (:500 reads `lensSlot.readOnly`)
  - packages/quereus/src/schema/lens-fk-discovery.ts (`enforcedLogicalFks` :144)
  - packages/quereus/src/planner/building/select.ts (`buildFrom` — wires `AssertedKeysNode` from `computeLensAssertedKeyFds`)
  - packages/quereus/src/core/database.ts (`_getPlanWithDependencies` :2588 — returns the build's schema dependencies)
  - packages/quereus/src/core/database-cardinality-feedback.ts (`ReportedSizeSnapshot` — precedent for "snapshot registered records, compare later")
  - packages/quereus/test/lens-fd-contribution.spec.ts (home for the reproductions)
  - docs/lens-constraints.md (§ FD contribution to the optimizer, the "`proved` / `vacuous` need no currency check" sentence), docs/module-capabilities.md (§ Constraint verification state, guarantee 5), docs/invariants.md (LENS-005), docs/lens-prover.md
repro: verified
----
## Background

When a logical schema is applied (`apply schema x`), the lens prover (`proveLens` in `schema/lens-prover.ts`) classifies every declared logical constraint into an obligation and records the list on the table's lens slot (`LensSlot.obligations`, plus `LensSlot.readOnly`). Later statements read those obligations:

- **Reads.** `computeLensAssertedKeyFds` turns a `proved` key into an unconditional functional dependency `key → others` on the `AssertedKeysNode` wrapped around the inlined logical body. DISTINCT elimination, join elimination and ORDER BY pruning trust it.
- **Writes.** The lens write path (`planner/mutation/lens-enforcement.ts`) synthesizes enforcement only for `enforced-*` obligations. A `proved` key or NOT NULL gets none, because the storage ("basis") tables are assumed to enforce it already.

A `proved` key's proof can rest on basis state: a basis `NOT NULL UNIQUE` column (body proof via `proveEffectiveKeyUnique`, or bijection transport via `proveKeyByBijectionTransport`, both reading `columnNeverNullOnRead`), or a basis UNIQUE/PK constraint. Nothing re-runs the prover when the basis changes outside `apply schema x`. Only the `row-time` arm re-validates at plan time (`revalidateRowTime`).

## Reproduction (run 2026-12-02, memory module; scratch spec, removed)

Setup shared by both:

```sql
declare schema y { table u (id integer primary key, email text not null, label text null, constraint uq_email unique (email)) }
apply schema y
declare logical schema x { table u (id integer primary key, email text not null, label text null, unique (email)) }
apply schema x
```

Obligations before any change: `primaryKey:proved, unique:proved, notNull:proved, notNull:proved`; `computeLensAssertedKeyFds` → `0->1,2`, `1->0,2`, both unguarded.

**Arm 1: verification loss.** `db.schemaManager.setConstraintVerification('y', 'u', { notNull: { email: false } })` leaves obligations and FDs unchanged (`1->0,2` still unguarded). Running `apply schema x` again gives `unique:enforced-set-level` (commit-time), `notNull(email):enforced-row-local`, and only the `0->1,2` FD. A wrong answer was not shown, because the memory module refuses to store a NULL in a NOT NULL column.

**Arm 2: out-of-band basis DDL. Same root cause, reachable today with the memory module, and it gives wrong answers:**

```sql
alter table y.u drop constraint uq_email
-- obligations and FDs unchanged
insert into y.u values (1, 'a', 'L'), (2, 'a', 'L')
select distinct email, label from x.u
-- returns TWO rows {a, L}, {a, L}: DISTINCT eliminated by the stale email → others FD
```

The plan shows `ASSERTED KEYS (2)` over the inlined body. On the write side, after the same `drop constraint`, `insert into x.u values (1, 'a', 'L'), (2, 'a', 'L')` succeeds. After `apply schema x` it fails with `CHECK constraint failed: lens:unique:_uc_email`: the redeploy reclassifies the key to commit-time and its count check fires.

## Root cause

A lens slot's prover verdict (`obligations`, `readOnly`) is a deploy-time snapshot of facts about the basis, and its consumers treat it as permanent. The one site to change is how the verdict is read: every consumer must get a verdict that matches the basis as it is registered now.

## Fix: re-prove lazily when the basis has changed

1. **Snapshot what the proof read.** Inside `proveLens`, plan the body with `db._getPlanWithDependencies` instead of `db.getPlan` (in `planBody`). From the returned dependencies, record each `table` dependency's registered `TableSchema` object, and each `view` / `view_read` dependency's `ViewSchema` object, so a redefined basis view is caught too. Return the snapshot in `LensProveResult`; `lens-compiler.ts` stores it on the slot next to `obligations` / `readOnly` (a new `LensSlot` field, e.g. `provedAgainst`). If the body failed to plan, record an empty snapshot plus a marker that forces a re-prove at the next consumer. Registered records are immutable and replaced on every change, including `setConstraintVerification` (`commitCatalogOnlyTableSwap`), DDL and `apply schema y`, so identity comparison is exact.
2. **One accessor.** Add `currentLensVerdict(slot, db): { obligations, readOnly }` (or `ensureLensVerdictCurrent`) in `lens-prover.ts`. It compares every snapshotted record with what `db.schemaManager` resolves now (`findTable` / the view lookup), by identity. If all match, it returns the slot's verdict. If any differs or is missing, it re-runs `proveLens(slot, db)`, replaces `slot.obligations`, `slot.readOnly` and the snapshot, and returns the new verdict.
   - Re-prove errors cannot block anything: the basis change has already happened. Adopt the new obligations anyway, since they are what a deploy over the current basis would compute, and `log` the errors. Do not re-run acknowledgment governance (`applyAckGovernance`); it only affects the deploy report.
   - Guard against re-entry on the same slot (a flag set while proving). On re-entry, return the conservative verdict: no `proved` key facts. Proving plans only the body, which reads basis objects, so re-entry should not happen; the guard is a safety net.
3. **Route every consumer through it.** Replace direct reads of `slot.obligations` / `slot.readOnly` in `computeLensAssertedKeyFds`, the five `lens-enforcement.ts` collectors listed in `files:`, `single-source.ts:500` and `enforcedLogicalFks`. `enforcedLogicalFks` is also called from the runtime cascade walker (`runtime/foreign-key-actions.ts`). FK obligations never depend on basis state (every declared logical FK is `enforced-fk`), so that call may keep reading the stored verdict to avoid proving at run time. If so, say why in a comment there. The FD gate and the write collectors run at plan time. Statements over `x.u` record a dependency on `y.u` through the inlined body, so a basis change already drops their cached plans, and the re-plan reaches the accessor.
4. **Do not re-prove inside the change listener.** `setConstraintVerification` promises no module call and no query (docs/module-capabilities.md § Constraint verification state), and `proveLens` plans the body, which calls module methods (`getBestAccessPlan`). That is why the check is lazy, at plan time.
5. **Verify nested planning is safe.** The accessor runs `proveLens`, and therefore `db.getPlan` / `db._buildPlan`, while an outer statement is being built (`buildFrom`) or its mutation planned. `apply schema` already calls `proveLens` from inside a running statement, so nesting under the execution lock works there. Confirm that no per-build global state, such as the planning context's schema cache or a "current build" field, leaks between the outer and inner build.

### Alternatives considered

- **Record per obligation which basis facts its proof used, and re-check them per plan** (the `revalidateRowTime` pattern). That works for the transport arm, which knows its matched basis key. It does not work for body proofs: `proveEffectiveKeyUnique` reads the optimized body's FD closure, which can combine basis keys, NOT NULLs, GROUP BY and joins, so its inputs are not recorded anywhere. Rejected as incomplete.
- **Re-prove eagerly from a `table_modified` listener.** This breaks the module-free, query-free contract of `setConstraintVerification` (item 4). Rejected.
- **Stop contributing `proved` FDs unless the inlined body proves them locally.** This leaves the write-side hole (arm 2's duplicate insert) open and drops the FD in exactly the cases it exists for. Rejected.

### Related NOTE to resolve

`classifyNotNullConstraint` carries a `NOTE:` saying a `proved` logical NOT NULL goes stale after a verification change. Under this fix the re-prove reclassifies it to `enforced-row-local` (seen in arm 1's redeploy), so remove the `NOTE:`.

### Tripwire to leave

The snapshot trips on every replacement of a basis table's record, including statistics refreshes (ANALYZE / auto-analyze) and tag edits. Each trip costs one full `proveLens` on the next plan: it plans the body and runs the round-trip enumeration. That is fine at today's sizes. Put a `NOTE:` at the comparison: if re-proves show up in profiles, compare only the fields a proof reads (columns, constraints, indexes, `notNullUnverified`) rather than record identity.

## Tests (reproductions only; add to `test/lens-fd-contribution.spec.ts`)

- Arm 1, gate level: after `setConstraintVerification('y','u',{notNull:{email:false}})`, `computeLensAssertedKeyFds` no longer contains an FD determined by `[1]`. The `[0]` FD stays.
- Arm 2, end to end, read: after `alter table y.u drop constraint uq_email` and two inserts into `y.u` with the same `(email, label)`, `select distinct email, label from x.u` returns one row.
- Arm 2, write: after the same drop, inserting two rows with the same email through `x.u` fails with the lens unique violation.

Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.

## TODO

- Snapshot the basis records the proof read (`planBody` via `_getPlanWithDependencies`), return them from `proveLens`, store them on `LensSlot` in `lens-compiler.ts`.
- Add the `currentLensVerdict` accessor with identity comparison, lazy re-prove, error logging and a re-entry guard. Leave the tripwire `NOTE:` at the comparison.
- Route `computeLensAssertedKeyFds`, the lens-enforcement collectors, `single-source.ts` `readOnly` and `enforcedLogicalFks` (or document why the runtime cascade call keeps the stored verdict) through the accessor.
- Confirm nested `proveLens` planning inside an outer build is safe (item 5).
- Remove the stale-verdict `NOTE:` in `classifyNotNullConstraint`. Update the `computeLensAssertedKeyFds` doc comment (the `proved` bullet).
- Add the three reproduction tests.
- Docs: remove guarantee 5 from docs/module-capabilities.md § Constraint verification state, or replace it with one sentence saying a lens re-proves at its next plan. Rewrite the "`proved` / `vacuous` need no currency check" sentence in docs/lens-constraints.md § FD contribution to the optimizer. Extend LENS-005 in docs/invariants.md: the whole verdict is re-checked against the current basis at plan time. Add a short paragraph to docs/lens-prover.md on when a slot's verdict is recomputed.
- Run the quereus tests and lint.
