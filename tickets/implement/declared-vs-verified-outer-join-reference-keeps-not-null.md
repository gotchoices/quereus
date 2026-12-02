description: A value computed from the optional side of an outer join is reported as never empty, although it is empty for every unmatched row. A table built from such a query is then allowed to declare the column as never empty, stores the empty values anyway, and later queries that ask for the empty rows return nothing.
architecture: docs/types-inference.md
files:
  - packages/quereus/src/planner/building/select.ts (`buildJoin` ~790-877 — builds the join's output scope as `MultiScope([leftScope, rightScope])`; `registerColumnScope` ~475 — where a column reference gets its type)
  - packages/quereus/src/planner/scopes/ (`scope.ts` — the one-method `Scope` interface; `multi.ts`, `aliased.ts`, `shadow.ts` — the existing wrappers)
  - packages/quereus/src/planner/nodes/reference.ts (`ColumnReferenceNode` ~391 — `getType()` returns the type captured at build)
  - packages/quereus/src/planner/nodes/join-utils.ts (`buildJoinAttributes`, `buildJoinRelationType` — the join's own attributes are already widened correctly)
  - packages/quereus/src/planner/nodes/project-node.ts (`effectiveProjectionType` ~54 — the one place that corrects a bare column reference today)
  - packages/quereus/test/announced-result-types.spec.ts (helpers `announcedNullable`, `prepareNullable`)
  - docs/types-inference.md
repro: verified
----
Found while planning the declared-versus-verified nullability work (ticket `declared-vs-verified-third-nullability-state`, which has this as its `prereq:`). It is an independent defect at v5.8.0 with no storage module involved.

## What is wrong (verified 2026-12-01 against the built v5.8.0 package)

```sql
create table a (id integer primary key);
create table b (id integer primary key, x integer);
insert into a values (1), (2);
insert into b values (1, 10);

select b.x + 1 as y from a left join b on b.id = a.id;
-- rows: 11, null.   Announced type of y (stmt.getColumnDefs()[0].type.nullable): false  -- wrong, must be true

create materialized view mv as select a.id, b.x + 1 as y from a left join b on b.id = a.id;
select * from mv order by id;          -- (1, 11), (2, null)
select id from mv where y is null;     -- returns nothing        -- wrong, must return id 2
select count(*), count(y) from mv;     -- 2, 1  (so the null is really stored)
```

The same wrong announcement (`nullable: false`) was measured for `group by b.x`, `case when b.x > 0 then b.x else b.x end`, and `b.x collate nocase`. A bare `select b.x` announces `nullable: true` correctly. `create table mt (id integer primary key, y integer) maintained as select a.id, b.x + 1 as y from …` is accepted with `y` declared NOT NULL and shows the same wrong `where y is null` answer. Plain queries over the join itself were checked and answer correctly (`where b.x is null`, `where (b.x + 1) is null`, `not in`, `count(b.x + 1)`): the wrong answers come from a derived table that trusted the wrong type, and from any caller that trusts the announced type.

## Cause

A column reference gets its type when it is built, from the scope of the FROM source it names (`registerColumnScope`: `new ColumnReferenceNode(s, exp, c.type, attr.id, i)`). `buildJoin` makes the join's output scope by putting the two sources' own scopes side by side (`new MultiScope([leftScope, rightScope])`), so a reference to `b.x` written after a `left join` still carries `b`'s own type, in which `x` is NOT NULL. The join node's attributes are widened to nullable correctly (`buildJoinAttributes`), and `ProjectNode` re-reads a bare column reference's type from those attributes (`effectiveProjectionType`), which is why `select b.x` is right. Every other consumer reads the reference's own stale type: operators and functions over it, `case`, `collate`, a scalar subquery correlated on it, and GROUP BY key columns (`AggregateNode` uses `expr.getType()`).

## Fix

Give references that are resolved **after** an outer join the widened type, at the one place the join's output scope is made.

- Add a scope wrapper (new file `planner/scopes/null-supplying.ts`, a `BaseScope` subclass like `ShadowScope`): `resolveSymbol` delegates to the wrapped scope; when the result is a `ColumnReferenceNode` whose type is not nullable, it returns a new `ColumnReferenceNode` with the same scope, expression, attribute id and column index and the type widened to nullable. `Ambiguous`, `undefined` and any other node pass through unchanged.
- In `buildJoin`, build the output scope from the wrapped side(s): the right source's scope for `left`, the left source's for `right`, both for `full`; neither for `inner` / `cross`. Use the unwrapped scopes exactly as today for the ON / USING condition (`joinContext`) and for the LATERAL right-hand build context: inside the join each side's row is real.
- The existence-flag scope (`flagScope`) is layered over the new combined scope, as it is over `combinedScope` today.

## Design constraints

- Fix it at the scope. Do NOT add per-consumer corrections like `effectiveProjectionType` to aggregate, case, function or subquery nodes: every new consumer would need its own.
- Do NOT change the types used by the ON condition: `on b.x = a.id` compares real rows, and widening there would change join-key reasoning.
- Leave `effectiveProjectionType` in place. It also covers references whose source attributes were rewritten after the build (a physical join node built by a rule), which this change does not reach.
- Keep attribute ids and column indices unchanged on the rebuilt reference: runtime resolution is by attribute id.

## Edge cases & interactions

- **Nested joins** — `a left join (b join c)` wraps the scope that holds both `b` and `c`; `(a left join b) right join c` wraps an already-wrapped scope. Wrapping twice must be harmless (a nullable reference passes through). Verified by the test's nested case.
- **Qualified and unqualified names, `using`** — resolution goes through the same wrapped scope for `b.x`, `x` and a `using` column referenced after the join. By the test.
- **Correlated subquery in the select list or WHERE referencing the null-supplied column** — resolves through the enclosing scope chain, so it gets the widened type. By inspection of `ShadowScope` composition in `buildSelectStmt`.
- **LATERAL** — the right side's build context keeps the left source's unwrapped scope. By inspection.
- **`select *` and bare column references** — already correct (types come from the join's attributes); must stay so. Existing tests in `announced-result-types.spec.ts`.
- **GROUP BY on a null-supplied column** — the key column's announced type becomes nullable. By the test.
- **Plans** — a reference that is now nullable can stop a rule that requires a non-null operand from firing. That is the correct outcome; run `yarn test` and treat any changed plan-shape expectation as a finding to read, not to re-record blindly.
- **Maintained tables and materialized views already persisted with the wrong NOT NULL** — after the fix the body derives nullable, so the stored table no longer matches: an MV is marked stale and its next refresh loosens the backing column in place (the existing reshape path); a `create table … maintained` table declared NOT NULL fails its shape check on re-attach with `body derives nullable but the table declares not null`. Both are the existing behaviour for a shape that changed; say so in `docs/materialized-views.md` only if a sentence there claims otherwise.
- **`QUEREUS_REPR_STRICT` lane** — the egress check (`assertAnnouncedNonNull`) would have caught this had a corpus query exercised it; the new test runs in that lane too.

## Test

One test in `packages/quereus/test/announced-result-types.spec.ts` (it has the `announcedNullable` helper): over the two tables above, assert announced `nullable === true` for `b.x + 1`, `case when b.x > 0 then b.x else b.x end`, `b.x collate nocase`, `group by b.x`'s key, the same four after `a right join b` for an `a` column, and for both sides after a `full join`; and `false` for `a.id + 1` under the left join. Then the materialized view above: `select id from mv where y is null` returns id 2. Fails before the fix on every assertion.

## Docs

`docs/types-inference.md`: one or two sentences where column-reference typing or join nullability is described — a reference resolved after an outer join carries the join's widened type; the join condition sees the sources' own types. `docs/invariants.md` has 13 words of room (ticket `invariant-register-outgrows-word-cap`), so add no register entry.

## TODO

- Add `NullSupplyingScope` and use it in `buildJoin` for the null-supplied side(s) of `left` / `right` / `full`.
- Add the test; confirm it fails before and passes after.
- `yarn lint`, `yarn test`, `yarn test:repr-strict`; read any plan-shape expectation that moved.
- Update `docs/types-inference.md`; `yarn docs:check`.

## Arm: second dependent, `filter-narrows-is-not-null-column-type` (appended 2026-12-01 by the planner of that ticket)

The same defect was found independently while planning `filter-narrows-is-not-null-column-type` (a top-level `where x is not null` narrows `x` to not null), which now lists this ticket as its `prereq:`. Extra evidence, measured on the built v5.8.0 package, for the reviewer:

- `lower(b.name)`, `upper(a.tag)` over `right join` and `full join`, and `group by b.name` all announce NOT NULL and fail `QUEREUS_REPR_STRICT` at statement egress; `create table oj_m2 (id integer primary key, l text) maintained as select a.id, lower(b.name) as l from oj_a a left join oj_b b on b.id = a.id` is accepted and stores `l = NULL`, while the correct `l text null` declaration is refused with `body derives not null but the table declares nullable`. Under `QUEREUS_REPR_STRICT` the `oj_m2` create itself fails during its fill.
- With filter narrowing patched in and this fix absent, a narrowed column captured from a subquery or view on the padded side leaks into expressions: `abs(s.entity_id)` over `left join (select id as entity_id from Src where id is not null) s` was accepted under a NOT NULL declaration and stored NULL. That is why the filter ticket waits for this one; it pins the case on its side.
- Optional, if it fits this ticket's test: the maintained-table pair above (`l text null` accepted, `l text` refused with `body derives nullable`) is an observable that works in every lane, not only through the announced type.
