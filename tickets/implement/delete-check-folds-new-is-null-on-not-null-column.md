description: A rule that runs when a row is deleted gets the wrong answer when it asks "is this column of the new row empty?" about a column the table says can never be empty. The fix is already written and verified; what remains is a confirming build-and-test pass.
architecture: docs/optimizer-const.md#5a-type-driven-scalar-simplification
files: packages/quereus/src/planner/building/constraint-builder.ts, packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic, docs/runtime.md, docs/optimizer-const.md
difficulty: easy
review: skip
repro: verified
----
# A delete-time CHECK folded `new.<not null column> is null` to false — fixed in tree

**The work of this ticket is already applied to the working tree, verified by reproduction before and after.** The fix stage reproduced the bug, found it had exactly one code site, applied the one-line change, extended the contract test, and corrected two stale documentation claims. Nothing remains to design or build. What is left for this stage is a confirming pass: run the tests and the lint, then hand off. The sections below are the record of what landed and why, for whoever reads this after the commit.

Reported from the sereus project (gotchoices/sereus) on 2026-12-09, where adopting Quereus 6.1.0 made every authorized removal in a party's databases fail: removing an owner, revoking a member, rotating a manager or a party key.

## What was wrong

A CHECK constraint shared by insert and delete commonly tells the two apart by asking `new.<primary key> is null`. On a delete the engine supplies a NEW row that is all NULL, so that test is true at run time.

The constant-folding rule added by `null-test-folds-on-verified-not-null` rewrites `x is null` to `false` when `x`'s type says `nullable: false`. The NEW image in `constraint-builder.ts` took each column's declared type unchanged for every operation, so on a delete `new.K is null` folded to `false` — refusing deletes such a guard was written to allow — and `new.K is not null` folded to `true`, accepting deletes it was written to refuse. That second half is a silent wrong answer, not an error.

The fold's own ticket set the standard: "The fold is exactly as sound as `nullable: false`". The NEW image of a delete was a place where `nullable: false` was not true.

## What changed

**`packages/quereus/src/planner/building/constraint-builder.ts`** — the NEW image is typed nullable when the operation is DELETE, as the builder already did for the OLD image:

```ts
const newColumnType = columnSchemaToScalarType(
  tableColumn,
  operation === RowOpFlag.DELETE ? { nullable: true } : undefined,
);
```

The fold is retained on INSERT and UPDATE, where a real row has already passed NOT NULL. The same type also reaches the lens write-row correlation `<corr>.<col>` registered from the same local, which reads the same all-NULL image on a delete, so that path is corrected by the same change. The stale comment above the local now states the DELETE exception.

**Every other site that builds a row image was checked and needed nothing.** This was the one:

- `foreign-key-builder.ts` — `buildChildSideFKChecks` returns early for anything but INSERT/UPDATE (line 234), and `buildParentSideFKChecks` already types its NEW image `{ nullable: true }` (line 439).
- `default-scope.ts` / `generated-column-scope.ts` / `decomposition.ts` / `multi-source.ts` — already nullable, or take the row attribute's own nullability, or route an insert only.

**`packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic`** — a new section over NOT NULL columns. The existing file reads a nullable non-key column on purpose (its comment says so), which is exactly why it missed this: the fold only fires over a column declared NOT NULL. The new section covers the single-column primary key guard, a plain NOT NULL non-key column, the `is not null` form refusing a delete it should refuse, the deferred `on insert, delete` shape over a NOT NULL primary key, and an INSERT case pinning that the fold is retained where it is sound.

**`docs/optimizer-const.md` § 5a and `docs/runtime.md` § Mutation Operations** — the soundness paragraph in § 5a claimed flatly that "CHECK and foreign-key expressions keep the declared type, because they read the row only after NOT NULL has passed", which was the reasoning that produced the bug. It now carries the exception, and `runtime.md` states the row-image nullability contract where it documents OLD/NEW symbol resolution.

## Reproduction, before and after

Verified against `main` at `796a4de9d` (6.1.0) with a throwaway spec driving `Database.exec` directly, since the behaviour is per-statement. Each case creates a table, inserts a row, then deletes it, so the constraint fires only on the delete. Before the change: cases 1, 2, 3 and 6 below raised `CHECK constraint failed`, case 7 wrongly succeeded. After: 1 through 6 delete cleanly, 7 is refused, and the INSERT sanity case is still refused (the fold survives where it is sound).

- 1 — single-column primary key: `create table A (K text primary key, V text null, constraint G check on delete (new.K is null))`
- 2 — composite primary key, guard on one member: `primary key (MK, PI)` with `new.MK is null`
- 3 — plain NOT NULL non-key column: `S text not null` with `new.S is null`
- 4 — control, nullable column, never folded: `V text null` with `new.V is null`
- 5 — control, expression the fold cannot rewrite: `coalesce(new.K,'S') = 'S'`
- 6 — the deferred shape sereus uses: `check on insert, delete ((old.K is null and exists (select 1 from R where R.K = new.K)) or (new.K is null and exists (select 1 from R where R.K = old.K)))`
- 7 — the silent-accept half: `new.K is not null`, which must REFUSE the delete
- 8 — insert sanity: `check on insert (new.K is null)`, which must still refuse

Cases 4 and 5 passed both before and after, which is what shows the value really is NULL at run time and that only columns declared NOT NULL got the wrong answer. Cases 1, 3, 6 and 7 are now pinned in the sqllogic file; the throwaway spec was deleted.

## Validation already run

- `node packages/quereus/test-runner.mjs --grep "43.2"` — passes.
- `yarn test` — `packages/quereus` 11308 passing, with the two workspaces ahead of it at 475 and 14 passing. The run then aborted in `@quereus/plugin-indexeddb` on `error TS1149 … differs … only in casing`, the local `node_modules` junction-casing condition documented in `AGENTS.md` § Build & Test. It is unrelated to this diff (no file here is in `quereus-store` or any plugin) and is written up in `tickets/.pre-existing-error.md` with the remedy `AGENTS.md` prescribes; the remedy was not applied because it rewrites `node_modules` repo-wide while a runner may be mid-run.
- `yarn workspace @quereus/quereus run lint` — clean (eslint plus the test-file type pass).
- Store mode was not run. The change is in the planner and is module-agnostic, and `AGENTS.md` reserves `test:store` for store-specific diagnosis.

## TODO

- Re-run `node packages/quereus/test-runner.mjs --grep "43.2"` and `yarn workspace @quereus/quereus run lint` to confirm the tree is as described.
- Run `yarn test`. If it aborts again in `@quereus/plugin-indexeddb` on TS1149, that is the pre-existing condition above — do not chase it inside this ticket, and do not re-report it beyond what `tickets/.pre-existing-error.md` already says.
- Report the sereus side: the fix is in `constraint-builder.ts`, it needs a Quereus release past 6.1.0, and sereus's own `blocked/0-quereus-6-folds-new-is-null-on-delete` is what tracks their adoption. No change is needed in sereus's SQL — the `new.<pk> is null` idiom was correct all along.
