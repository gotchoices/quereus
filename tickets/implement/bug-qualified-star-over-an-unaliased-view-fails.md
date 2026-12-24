description: Selecting all columns of a view or table function by writing its name before the star fails with a "not found in FROM clause" error unless the query gives it an alias, and a join can return an inner table's columns twice.
architecture: docs/sql-select.md
files:
  - packages/quereus/src/planner/building/select.ts                 # buildFrom: the plain-view branch and the functionSource branch
  - packages/quereus/src/planner/building/select-projections.ts     # buildStarProjections matches on Attribute.relationName (no change needed)
  - packages/quereus/test/logic/08.1-view-edge-cases.sqllogic       # regression cases go here
  - packages/quereus/test/optimizer/plan-shape-decisions.spec.ts    # one assertion must change, see below
  - docs/sql-select.md                                            # line 501 already states the rule
difficulty: easy
repro: verified
severity: wrong-result
likelihood: normal-use
----
# `select v.* from v` fails when `v` is an unaliased view or table function

`buildStarProjections` picks the columns whose `Attribute.relationName` equals the qualifier. A table's attributes carry the table's name, and an aliased source is wrapped in an `AliasNode`, which sets the alias. In `buildFrom`, two unaliased sources are not wrapped, so their attributes keep whatever their top node gave them.

Reproduced on the memory backend, with `t (id integer primary key, v integer)`:

```sql
create view w  as select id, v from t;
create view w2 as select * from t;

select w.* from w;                                   -- error: Table 'w' not found in FROM clause
select w.* from main.w;                              -- same error
select w.*, t.id as tid from w join t on t.id = w.id; -- same error
select generate_series.* from generate_series(1,2);  -- same error, although generate_series.value resolves
select t.* from w2;                                  -- succeeds and must not: the view's inner table name leaks out
```

The leak is the more serious half: since a `select *` view's attributes still say `t`, `select t.* from w2 join t on ...` matches both sources by construction. (The single-source leak was run at HEAD; the join form was only run with the fix applied, where it returns `t`'s columns once.)

## Fix (tried, then removed from the tree)

In `buildFrom` in `select.ts`, always give the source the name it exposes:

- Plain-view branch: when there is no `fromClause.alias`, wrap `viewSelectNode` in `new AliasNode(parentContext.scope, viewSelectNode, viewSchema.name)`. The wrap goes outside the lens `AssertedKeysNode` / auxiliary-access marker, where the aliased form's wrap already sits. Do not wrap twice when an alias is present. `buildMaintainedTableSource` in the same file already does this for a materialized view read through its body.
- `functionSource` branch: always wrap, using `(fromClause.alias ?? fromClause.name.name).toLowerCase()`, the name `registerColumnScope` is already given.

With both changes, every query above behaved as expected, as did views over `values`, `union`, `group by`, `order by ... limit`, views with a declared column list, a mixed-case view name, and a star inside a subquery and an `exists`.

The `packages/quereus` suite then had 6104 passing and 1 failing. The failure is `plan-shape-decisions.spec.ts`, "non-PK predicate pushed through view has no ALIAS above FILTER", which asserts that the plan contains no `ALIAS` at all. Pushdown is not lost: the plan is `ALIAS w → FILTER → INDEXSCAN`, the same shape an aliased view already gets, and `AliasNode` emits nothing at runtime. The assertion passed only because no alias node was ever built. Change it (and the title and comment) to what pushdown means here: the `FILTER` is below the `ALIAS`. Do not simply delete the assertion.

## TODO

- Apply the two changes in `buildFrom`.
- Add cases to `08.1-view-edge-cases.sqllogic`: `w.*` alone, schema-qualified, and in a join; `t.*` over `w2` is an error; `t.*` in `w2 join t` returns `t`'s columns once; one table-function case. Confirm the `w2 join t` case fails before the fix.
- Update the plan-shape test as described.
- `docs/sql-select.md` (line 501) already says a source exposes its alias, else its table or function name, for `t.x` and `t.*`. Make it name views explicitly if it does not; nothing else in it should need to change.
- Run `yarn test`, `yarn lint` and `yarn build`. Other packages' tests have not been run with the change; look for plan snapshots that gain an `ALIAS` node.
