description: A CHECK constraint that runs when a row is deleted gets the wrong answer when it asks "is this column of the new row empty?" about a column declared NOT NULL. On a delete the new row is always empty, but the optimizer treats the column as never empty and replaces the test with a constant, so such rules refuse deletes they should allow and accept deletes they should refuse.
files: packages/quereus/src/planner/building/constraint-builder.ts (the NEW image's column type), packages/quereus/src/planner/analysis/scalar-simplify.ts (the `is null` fold, correct as written), packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic (the contract test, which misses this case), tickets/complete/null-test-folds-on-verified-not-null.md (the change that exposed it)
difficulty: easy
repro: verified
severity: wrong-result
likelihood: normal-use
----
# A delete-time CHECK folds `new.<not-null column> is null` to false

Reported from the sereus project (gotchoices/sereus) on 2026-12-09, where adopting 6.1.0 made every authorized removal in a party's databases fail: removing an owner, revoking a member, rotating a manager or a party key. In sereus's own tracker this is `blocked/0-quereus-6-folds-new-is-null-on-delete`.

## What goes wrong

A rule shared by insert and delete commonly tells the two apart by asking `new.<primary key> is null`. On a delete the engine supplies a NEW row that is all NULL (`43.2-deferred-check-new-on-delete.sqllogic`: "NEW section = all NULL"), so that test is true at run time.

The fold added by `null-test-folds-on-verified-not-null` (12-02) rewrites `x is null` to `false` when `x`'s type is `nullable: false`. In `constraint-builder.ts` the NEW image takes each column's declared type unchanged, with this comment:

```ts
// The declared nullability is honest here: these checks read the row only
// after NOT NULL has passed (`evaluateRowConstraints`), so `is null` over a
// NOT NULL column may fold.
const newColumnType = columnSchemaToScalarType(tableColumn);
```

That comment holds for INSERT and UPDATE, and not for DELETE, where no row passed NOT NULL. So on a delete, `new.K is null` folds to `false`, and `new.K is not null` folds to `true`.

The fold's own ticket states the standard: "The fold is exactly as sound as `nullable: false`". It then corrects six places where a value was typed NOT NULL although a NULL could reach it. The NEW image of a delete is a seventh.

## Reproduction

Verified against `main` at `796a4de9d` (6.1.0). Each case creates a table, inserts a row, then deletes it. The constraint fires only on the delete, so "DELETE OK" means the check read the NEW image as NULL.

```sql
-- 1. REFUSED: a single-column primary key.
create table A (K text primary key, V text null,
  constraint G check on delete (new.K is null));
insert into A values ('a','x');
delete from A where K='a';          -- CHECK constraint failed: G

-- 2. REFUSED: one column of a composite primary key.
create table B (MK text, PI text, primary key (MK, PI),
  constraint G check on delete (new.MK is null));
insert into B values ('m','p');
delete from B where MK='m';         -- CHECK constraint failed: G

-- 3. REFUSED: a plain NOT NULL column, no key involved.
create table C (K integer primary key, S text not null,
  constraint G check on delete (new.S is null));
insert into C values (1,'s');
delete from C where K=1;            -- CHECK constraint failed: G

-- 4. ACCEPTED: the same check over a nullable column is not folded.
create table D (K text primary key, V text null,
  constraint G check on delete (new.V is null));
insert into D values ('a','x');
delete from D where K='a';          -- DELETE OK

-- 5. ACCEPTED: an expression the fold cannot rewrite shows new.K really is NULL.
create table E (K text primary key, V text null,
  constraint G check on delete (coalesce(new.K,'S') = 'S'));
insert into E values ('a','x');
delete from E where K='a';          -- DELETE OK

-- 6. REFUSED: the deferred `on insert, delete` shape that sereus uses.
create table R (K text primary key);
create table F (K text primary key, V text null,
  constraint G check on insert, delete (
    (old.K is null and exists (select 1 from R where R.K = new.K))
    or (new.K is null and exists (select 1 from R where R.K = old.K))));
insert into R values ('a');
insert into F values ('a','x');
delete from F where K='a';          -- CHECK constraint failed: G
```

Cases 4 and 5 show that the value is NULL at run time, and that only columns declared NOT NULL get the wrong answer. **The opposite form is a silent accept:** `check on delete (new.K is not null)` passes on these same tables, so a rule written that way lets through deletes it was meant to refuse.

## Proposed fix

Type the NEW image as nullable when the operation is DELETE, as the builder already does for the OLD image ("OLD values can be NULL (especially for INSERT)"):

```ts
const newColumnType = columnSchemaToScalarType(
  tableColumn,
  operation === RowOpFlag.DELETE ? { nullable: true } : undefined,
);
```

This keeps the fold on INSERT and UPDATE, where the row is real. The same type also reaches the lens write-row correlation `<corr>.<col>` nearby, which reads the same all-NULL image on a delete. Check whether any other site builds a delete's NEW image with declared types, for example deferred evaluation, or the row images in `default-scope.ts` or `generated-column-scope.ts`.

## Tests

- Add a section to `43.2-deferred-check-new-on-delete.sqllogic` over NOT NULL columns. Cover cases 1, 3 and 6, plus the `is not null` form refusing.
- The existing file uses a nullable non-key column on purpose, and its comment says so. That is why it missed this.
- Update the stale comment above `newColumnType` so it states the DELETE exception.
