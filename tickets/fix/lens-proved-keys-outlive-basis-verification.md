description: A logical table's unique key that was proved from a storage column's NOT NULL keeps being trusted by queries after that column loses its NOT NULL guarantee, until someone re-applies the logical schema. Queries over the logical table can then return wrong answers once rows with NULL in that column exist.
architecture: docs/module-capabilities.md#constraint-verification-state
files:
  - packages/quereus/src/schema/lens-prover.ts (`computeLensAssertedKeyFds` / `assertedFdForObligation` — the `proved` arm contributes an unconditional key FD with no currency check; `proveKeyByBijectionTransport` and `proveEffectiveKeyUnique` — the deploy-time proofs that read `columnNeverNullOnRead`; `classifyNotNullConstraint` carries a related `NOTE:`)
  - packages/quereus/src/planner/building/select.ts (`buildFrom` — wires `AssertedKeysNode` from the slot's obligations)
  - packages/quereus/src/schema/manager.ts (`setConstraintVerification`)
  - packages/quereus/test/lens-fd-contribution.spec.ts (the gate's tests; the home for the reproduction)
  - docs/lens-constraints.md (§ FD contribution to the optimizer — "`proved` / `vacuous` need no currency check"), docs/module-capabilities.md (§ Constraint verification state, guarantee 5 records this gap)
repro: verified
----
Found while reviewing `constraint-trust-not-null-state-per-column`, which made a column's NOT NULL verification a state that can change at run time (`SchemaManager.setConstraintVerification`) and promised, in `docs/module-capabilities.md` § Constraint verification state, that losing verification drops every conclusion that relied on it.

## The defect

When a logical schema is applied, the lens prover classifies each logical key into an obligation (`LensSlot.obligations`). A logical `unique` over a basis column that is declared `NOT NULL UNIQUE` and reads never-null (`columnNeverNullOnRead`) is classified `proved`, through bijection transport or the body's effective key. Every later read plan of the logical table turns a `proved` key into an unconditional functional dependency `key → others` on `AssertedKeysNode` (`computeLensAssertedKeyFds`), which DISTINCT elimination, join elimination and ORDER BY pruning trust.

The classification is never revisited when the basis changes without a redeploy. After `setConstraintVerification('y', 'u', { notNull: { email: false } })` the basis may hold several rows with NULL in `email` (a NULL-skipping UNIQUE admits them), so `email` is no longer a key, but the obligation stays `proved` and the unconditional FD keeps being contributed. `docs/lens-constraints.md` states the assumption this breaks: "`proved` / `vacuous` need no currency check — they are structural facts of the immutable compiled body". The proof also rested on the basis state, not only on the body.

## Reproduction (run 2026-12-02, memory module, not kept)

```
declare schema y { table u (id integer primary key, email text not null, label text null, unique (email)) }
apply schema y
declare logical schema x { table u (id integer primary key, email text not null, label text null, unique (email)) }
apply schema x
```

- Before the change: `unique(email)` is `proved`; `computeLensAssertedKeyFds` returns unguarded FDs determined by `[0]` and `[1]`.
- After `db.schemaManager.setConstraintVerification('y', 'u', { notNull: { email: false } })`: unchanged. The `[1]` FD is still unguarded.
- After `apply schema x` again: `unique(email)` is `enforced-set-level` and the `[1]` FD is gone. So a redeploy gives the correct answer and the live slot does not.

A wrong query answer was not shown: the memory module refuses to store a NULL in a NOT NULL column, so showing one needs a module that stores such rows (the `UnfilledAddColumnModule` pattern in `test/constraint-verification.spec.ts` adds one; combine it with a basis `unique`).

## Expected behaviour

Whenever a basis column's verification changes, a read plan of a logical table contributes only the key facts that a fresh deploy over the current basis state would contribute. A key whose proof depended on a column that is now unverified contributes no unconditional FD.

## Notes for the fix

- The `enforced-set-level` row-time arm already re-validates at plan time against the current catalog (`revalidateRowTime`); a `proved` key whose proof read basis state needs the same treatment. Alternatives: re-run the prover for the lens slots whose body reads a table when that table's `table_modified` arrives, or record on the obligation which basis columns' verification the proof relied on and check them per plan.
- Check whether the same staleness exists for an out-of-band basis DDL change between deploys (for example `alter table y.u drop constraint` on the UNIQUE a `proved` key rests on). If so, it is the same root cause and the same fix.
- The `proved` logical NOT NULL obligation (`classifyNotNullConstraint`) has a `NOTE:` saying it goes stale the same way. Its effect is limited because forward writes are still held by the basis column's own NOT NULL. Re-check it under whatever rule the fix adopts.
- When fixed, remove guarantee 5 from `docs/module-capabilities.md` § Constraint verification state and correct the "need no currency check" sentence in `docs/lens-constraints.md`.
