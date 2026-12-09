description: A rule that runs when a row is deleted got the wrong answer when it asked "is this column of the new row empty?" about a column the table says can never be empty. Fixed, tested, and the full suite passes.
architecture: docs/optimizer-const.md#5a-type-driven-scalar-simplification
files: packages/quereus/src/planner/building/constraint-builder.ts, packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic, docs/runtime.md, docs/optimizer-const.md
repro: verified
----
# Delete-time CHECK no longer folds `new.<not null column> is null` to false

Reported from the sereus project (gotchoices/sereus) on 2026-12-09, where adopting Quereus 6.1.0 made every authorized removal in a party's databases fail: removing an owner, revoking a member, rotating a manager or a party key.

## What was wrong

A CHECK constraint shared by insert and delete commonly tells the two apart by asking `new.<primary key> is null`. On a delete the engine supplies a NEW row that is all NULL, so that test is true at run time.

The constant-folding rule added by `null-test-folds-on-verified-not-null` rewrites `x is null` to `false` when `x`'s type says `nullable: false`. The NEW image in `constraint-builder.ts` took each column's declared type unchanged for every operation, so on a delete `new.K is null` folded to `false` — refusing deletes such a guard was written to allow — and `new.K is not null` folded to `true`, accepting deletes it was written to refuse. That second half was a silent wrong answer, not an error.

The fold's own ticket set the standard: "the fold is exactly as sound as `nullable: false`". The NEW image of a delete was a place where `nullable: false` was not true.

## What was built

**`packages/quereus/src/planner/building/constraint-builder.ts`** — the NEW image is typed nullable when the operation is DELETE, as the builder already did for the OLD image:

```ts
const newColumnType = columnSchemaToScalarType(
  tableColumn,
  operation === RowOpFlag.DELETE ? { nullable: true } : undefined,
);
```

The fold is retained on INSERT and UPDATE, where a real row has already passed NOT NULL. The same type also reaches the lens write-row correlation `<corr>.<col>` registered from the same local, which reads the same all-NULL image on a delete, so that path is corrected by the same change. The comment above the local states the DELETE exception.

Every other site that builds a row image was checked and needed nothing: `foreign-key-builder.ts` returns early on the child side for anything but INSERT/UPDATE and already types its parent-side NEW image nullable; `default-scope.ts`, `generated-column-scope.ts`, `decomposition.ts` and `multi-source.ts` are already nullable, take the row attribute's own nullability, or route an insert only.

**`docs/optimizer-const.md` § 5a** and **`docs/runtime.md` § Mutation Operations** — § 5a's soundness paragraph claimed flatly that CHECK and foreign-key expressions keep the declared type "because they read the row only after NOT NULL has passed", which was the reasoning that produced the bug. It now carries the exception for an image the operation has no row for (NEW on a DELETE, OLD on an INSERT), and `runtime.md` states the row-image nullability contract where it documents OLD/NEW symbol resolution.

## Tests

One test file touched, one behaviour class per case:

- **`packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic`** — a new section over NOT NULL columns, which is where the fold actually fires; the file's existing section reads a nullable non-key column on purpose (its comment says so), which is exactly why it missed this. The new cases pin: the single-column primary key guard (`new.K is null` must allow the delete), a plain NOT NULL non-key column, the `is not null` form refusing a delete it should refuse (the silent-wrong-answer half), the deferred `on insert, delete` shape over a NOT NULL primary key as sereus writes it, and an INSERT case pinning that the fold is retained where it is sound.

No other test was added. The change is one type argument at one site; the sqllogic cases are the reproduction.

## Reproduction, before and after

Verified against `main` at `796a4de9d` (6.1.0) with a throwaway spec driving `Database.exec` directly, since the behaviour is per-statement. Each case creates a table, inserts a row, then deletes it, so the constraint fires only on the delete. Before the change: the single-column primary key guard, the composite-key guard on one member, the plain NOT NULL non-key column and the deferred sereus shape all raised `CHECK constraint failed`, and the `new.K is not null` case wrongly succeeded. After: all of those delete cleanly, `is not null` is refused, and the INSERT sanity case is still refused.

Two controls passed both before and after — a nullable column (`V text null` with `new.V is null`) and an expression the fold cannot rewrite (`coalesce(new.K,'S') = 'S'`). That is what shows the value really is NULL at run time and that only columns declared NOT NULL got the wrong answer. The throwaway spec was deleted; the cases worth keeping live in the sqllogic file.

## Validation run in this stage

- `node packages/quereus/test-runner.mjs --grep "43.2"` — 1 passing.
- `yarn workspace @quereus/quereus run lint` — clean (eslint plus the test-file type pass), exit 0.
- `yarn test` — green end to end, exit 0, `Done in 13m 52s`; `packages/quereus` 11308 passing, every other workspace passing. The `@quereus/plugin-indexeddb` TS1149 `node_modules` junction-casing abort that the fix stage hit no longer occurs — it was resolved by the triage commit `ae7775452`, and `tickets/.pre-existing-error.md` is gone.
- Store mode was not run. The change is in the planner and is module-agnostic, and `AGENTS.md` reserves `test:store` for store-specific diagnosis. If a store-path regression in delete-time CHECK were ever suspected, `yarn test:store` over 43.2 is the check.

## For the sereus side

The fix is in `constraint-builder.ts` and needs a Quereus release past 6.1.0; sereus's own `blocked/0-quereus-6-folds-new-is-null-on-delete` tracks their adoption. No change is needed in sereus's SQL — the `new.<pk> is null` idiom was correct all along.

## Known gaps

This ticket carried `review: skip`, so no reviewer pass followed. The one judgment call worth naming: the change types the whole NEW image nullable on a DELETE rather than only the columns a guard reads, which gives up folding `is null` tests in delete-time CHECKs entirely. That is the correct trade — on a DELETE the image genuinely is all NULL, so there is nothing sound to fold.
