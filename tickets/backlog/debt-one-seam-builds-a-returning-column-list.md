description: A write statement's `returning` list quietly skips the checks the same column list gets in a plain `select`, so metadata written there that the engine reserves for itself is accepted and then ignored instead of being rejected. The three statement kinds each build that list with their own near-identical copy of the code, which is why a check added in one place reaches none of them.
architecture: docs/schema-rename-detection.md
files:
  - packages/quereus/src/planner/building/insert.ts        # returning loop ~l.1166-1193
  - packages/quereus/src/planner/building/update.ts        # returning loop ~l.384-411
  - packages/quereus/src/planner/building/delete.ts        # returning loop ~l.341-368
  - packages/quereus/src/planner/building/returning-star.ts  # the star arm, already shared
  - packages/quereus/src/planner/building/select-projections.ts  # analyzeSelectColumns — the select-side seam, with both checks
  - packages/quereus/src/planner/analysis/authored-inverse.ts    # validateAuthoredInverses
  - packages/quereus/src/schema/reserved-tags.ts                 # the `result-column` tag site
  - docs/schema-rename-detection.md  # § Build-time paths states the invariant and now records the exception
tradeoffs: nothing is observably broken today — both unvalidated clauses are inert on a `returning` list either way — so this buys an invariant and some deduplication rather than a bug fix, and touching three DML builders to get it risks regressions in the alias/attribute-id handling that is genuinely per-verb.
----

# The invariant, and where it leaks

`docs/schema-rename-detection.md` § Build-time paths states that **every** tag-authoring surface routes its tags through the reserved-tag registry at a matching site, so a misspelled or mis-sited `quereus.*` key fails loudly rather than sitting silently inert. A `returning` list is such a surface — it accepts the same result-column grammar a `select` list does — and it is the one surface that does not.

Verified on the tree at 2026-12-13:

```sql
create table t (id integer primary key, a integer);
insert into t values (1, 10) returning a with column tags ("quereus.id" = 'x');  -- accepted, key ignored
update t set a = 11 where id = 1 returning a with column tags ("quereus.id" = 'x');  -- same
select a with column tags ("quereus.id" = 'x') from t;  -- rejected: mis-sited reserved key
```

The authored-inverse clause leaks through the same hole: `insert into t values (2, 20) returning a with inverse (a = new.a)` is accepted and unvalidated, where the same clause in a `select` list is checked by `validateAuthoredInverses`.

# Root cause: there is no seam

A plain `select`'s column list has exactly one builder entry — `analyzeSelectColumns` in `planner/building/select-projections.ts` — and both checks hang off it. A `returning` list has three: `insert.ts`, `update.ts` and `delete.ts` each carry their own `for (const rc of stmt.returning)` loop. The alias-inference block inside them is byte-identical across all three (same seven lines, same comment); the star arm was already factored out into `expandReturningStar`, but the named-column arm was not. So a check added for result columns lands on the select side and reaches no `returning` list, and the next result-column clause the grammar grows will repeat the omission.

What differs genuinely per verb is small and nameable: `insert` and `delete` call `validateReturningQualifiers` with their verb name (`update` does not), and `update` attaches a NEW-image `attributeId` to each projection.

# What a fix looks like

One shared `buildReturningProjections(...)` that owns the loop, the star dispatch, the alias inference, and the per-column validation, parameterised by the per-verb differences above. The two checks then live at that one seam, matching the select side — and a future result-column clause gets wired once, in two places rather than four.

Whether the two clauses should be *rejected* on a `returning` list or merely validated is part of the work: a `returning` column is not a stored output column, so neither clause has any meaning there, and a diagnostic naming the clause ("WITH COLUMN TAGS cannot apply to a RETURNING column") may be better than silently accepting a free-form key. That is a specification call for the implementing ticket to settle and record in `docs/sql-dml.md`.

# Evidence trail

Surfaced reviewing `ticket(implement): feat-a-select-result-column-carries-tags`, which added the `with column tags` clause and its `result-column` tag site. That ticket deliberately did not extend validation to `returning`, on the grounds that extending one clause without the other would be its own inconsistency — correctly, since the fix is this seam rather than a third copy of the check.
