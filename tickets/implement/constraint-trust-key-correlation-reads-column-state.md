description: When a logical table is split across several storage tables, rows are matched up by their key columns. The engine picks the matching form from the columns' declared NOT NULL, so a key column declared NOT NULL whose stored rows are not checked can hold an empty key that the match never finds. Choose the form from whether the NOT NULL is verified instead, without slowing down tables whose keys are verified.
prereq: constraint-trust-retire-module-wide-flags, null-test-folds-on-verified-not-null
architecture: docs/lens-default-mapper.md
difficulty: medium
files:
  - packages/quereus/src/planner/mutation/capture-correlation.ts (`keyColumnInfo` :32 and its `NOTE:` :28, `captureKeyEquality`)
  - packages/quereus/src/planner/mutation/decomposition.ts (`keyColumnInfo` callers :1355, :1389, :1821, :1954, :2202-2203)
  - packages/quereus/src/planner/mutation/multi-source.ts (`requireKeyColumns` :3213 — builds `KeyColumnInfo` from `col.notNull` by hand)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (:909, :1495)
  - packages/quereus/src/schema/lens-compiler.ts (`buildKeyEquiJoin` ~:1035, EAV correlation ~:1140, ~:1166 — the read body, compiled once at deploy)
  - packages/quereus/src/schema/lens.ts (`LensTableSnapshot.getBody` — "never mutated after deploy"; check whether any persisted or hashed record includes the body text)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead`)
  - docs/lens-default-mapper.md (:37 — the NULL-safe stitch rule), docs/vu-mutation-context.md (if it restates the correlation rule)
----
Split out of the plan `constraint-trust-retire-module-wide-flags` (point 4). The `NOTE:` on `keyColumnInfo` parked this while NOT NULL doubt was module-wide: switching then would have cost every key column of a flag-declaring module its index-friendly form. With per-column state only columns actually in doubt pay.

## The rule

A key-column correlation (`captureKeyEquality`) must take the NULL-safe form `l = r or (l is null and r is null)` whenever both sides can hold NULL in the rows being read, and may take the plain `l = r` otherwise. "Can hold NULL" is the read-side answer, `!columnNeverNullOnRead`, not `!column.notNull`: a column whose NOT NULL is declared but unverified can hold a stored NULL, and NULL is a self-equal key value (docs/schema.md § Primary-key nullability), so plain `=` would leave that row unaddressable (a write misses it; the read body drops or mis-pads it).

Two kinds of site, handled differently:

- **Planned per statement** — the decomposition write fan-out (`decomposition.ts`), join-view writes (`multi-source.ts` `requireKeyColumns`), lens enforcement (`lens-enforcement.ts`). Plans are dropped when a table's verification changes (`table_modified`), so they may read the state at build time: `keyColumnInfo` answers `nullable: !columnNeverNullOnRead(schema, index)` (unknown column still reads nullable). `requireKeyColumns` builds its `KeyColumnInfo` by hand from `col.notNull`; route it through `keyColumnInfo` so there is one gate. `lens-enforcement.ts` :909 passes the logical table, which has no state and falls back to its declaration: unchanged in effect.
- **Compiled once, at deploy** — the decomposition read body's stitch joins and EAV entity correlation (`lens-compiler.ts`). The body is stored on the slot and never recompiled when a basis column's verification changes, so it cannot bake in a plan-time fact. It emits the NULL-safe form for every stitch-key pair (today: only when both sides are declared nullable). At plan time the fold from `null-test-folds-on-verified-not-null` turns `x is null` into false for a side whose NOT NULL is verified, and the disjunct away, so a verified key plans exactly as the plain `=` does today; a key in doubt keeps the NULL-safe form. Stop calling `keyColumnInfo` at these sites and say why in a comment.

Rewrite the `NOTE:` on `keyColumnInfo` (it now reads the verified answer) and update the doc comment of `captureKeyEquality` and the `KeyColumnInfo.nullable` JSDoc ("declared" → "can hold NULL on read").

## Measure (required, record in the handoff)

On a decomposition lens (anchor + one mandatory and one optional member, logical-tuple key), with `select op, detail from query_plan(…)`:

- read `select * from x.W` and a point read `select * from x.W where id = 1`; write `update x.W set tag = 'z' where id = 1`;
- before this change, and after it with the stitch keys verified: the plans must match (merge or hash join on the key pair; a seek for the point read). If they do not, the fold is not reaching the condition — fix that, do not fall back to compile-time state;
- after it, with one member's key column NOT NULL but unverified: the NULL-safe condition appears for that pair only.

## Edge cases & interactions

- `pragma default_column_nullability = nullable`: key columns are declared nullable, so both kinds of site take the NULL-safe form, as today. The `NOTE:` on `captureKeyEquality` about that pragma still holds.
- The compiled body's text changes for every decomposition lens (visible in `quereus_effective_lens`, `explain`, and the deployment snapshot's `getBody`). Check whether anything hashes or persists the body text (the lens deployment record, the schema hash, sync) — if it does, a redeploy may see every decomposition lens as changed. Say what you found in the handoff; if a hash moves, that is acceptable before release (AGENTS.md: backwards compatibility not a concern yet) but must be stated.
- `lens-enforcement.ts` `synthesizeUniqueCountExpr` is NULL-safe only for a primary key (a `unique` keeps the NULL-distinct `=`); keep that distinction, only change where "nullable" comes from.
- A key column becoming unverified while a statement over the lens runs: the plan it started with stays (docs/module-capabilities.md § Constraint verification state, guarantee 3); the module is responsible for not storing the NULL-keyed row where that execution can see it. No new handling.
- Maintained tables used as decomposition members: `columnNeverNullOnRead` already folds in `TableDerivation.unverifiedNotNull`.

## Test

One spec (the reproduction): a decomposition lens over a test module whose member key column is declared NOT NULL but unverified and holds a NULL key (seed it with a delegated ALTER that leaves the NULL in place — the shared test helpers from the flag-removal series — or a column declared nullable, a NULL row, then a test-module `set not null` that skips the scan and returns the column unverified). Assert that the logical row keyed NULL is read back with its member values, and that an `update` through the lens addressed to it changes it. Both fail before the change.

## TODO

- `keyColumnInfo` reads `columnNeverNullOnRead`; route `requireKeyColumns` through it; update the `NOTE:` and JSDoc.
- Read body: NULL-safe stitch and EAV correlations unconditionally, with the comment; confirm the fold restores the plain plan.
- Measure as above; check body-text hashing.
- Add the test; update docs/lens-default-mapper.md's stitch-key sentence (the body always carries the NULL-safe form; the planner reduces it when either key is verified NOT NULL).
- Run `yarn workspace @quereus/quereus test` and `yarn workspace @quereus/quereus lint`.
