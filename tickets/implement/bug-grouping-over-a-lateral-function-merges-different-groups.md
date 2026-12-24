---
description: When the right side of a join is computed separately for each left row (as with `cross join lateral json_each(…)`), the planner treats facts true within one computation as true of the whole result, so grouping merges different groups, `distinct` keeps duplicates and `order by` returns rows out of order.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/call-local-facts.ts   # new: the structural test
  - packages/quereus/src/planner/cache/correlation-detector.ts   # `readsColumnsOf`, reused by it
  - packages/quereus/src/planner/nodes/join-node.ts   # computes the test once per node, passes it to the three functions below
  - packages/quereus/src/planner/nodes/join-utils.ts   # `propagateJoinFds`
  - packages/quereus/src/planner/util/key-utils.ts   # `combineJoinKeys`, `analyzeJoinKeyCoverage`
  - packages/quereus/src/planner/nodes/fanout-lookup-join-node.ts   # per-branch `propagateJoinFds` calls
  - packages/quereus/src/planner/analysis/constraint-extractor.ts   # line ~1501, why a correlated Filter mints no per-call fact
  - packages/quereus/src/planner/nodes/table-access-nodes.ts   # `IndexSeekNode.computePhysical`, the same for a correlated seek
  - packages/quereus/test/logic/03.5.1-lateral-tvf-correlated-subquery-argument.sqllogic   # neighbour of the new logic file
  - packages/quereus/test/fanning-join-fd-overclaim.spec.ts   # pattern for the function-with-a-key and key-shape tests
  - docs/optimizer-fd.md
  - docs/optimizer-joins.md   # § Keyed cross/inner (and lateral) product keys
  - docs/invariants.md
repro: verified
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-grouping-the-items-of-lists-by-two-columns-gives-wrong-counts`, 2026-12-24). Reproduced on `main` at 303106218, and a prototype of the design below was run against it.

# Cause

A functional dependency (FD, "rows that agree on these columns agree on those") and a unique key both compare *pairs of rows*. If the right side of a join is recomputed for each left row, such a claim is proved only between rows of one computation. The join carries it over as if it held between all output rows. There are two leaks:

- **FDs.** `propagateJoinFds`, arm `inner` / `cross` (and `right`), keeps the right side's FDs, downgraded to `'determination'`. That downgrade is right for one relation fanned out over many left rows, and wrong for a relation recomputed per left row.
- **Keys.** When the equi-pairs cover a left key, `combineJoinKeys` and `analyzeJoinKeyCoverage` preserve the right side's keys. The reasoning is "each right row meets at most one left row", which does not stop two left rows' computations from producing the same key value. The original report did not mention this leak; it makes `distinct` wrong.

Claims about a *single row* are not affected and must keep flowing: equivalence classes (`a = b` in every row), constant bindings (`ConstantValue` is only a literal or a parameter, never an outer column), domain constraints and inclusion dependencies. This answers the question the original ticket raised about them. `propagateJoinMonotonicOn` is also sound as it stands: it needs an equi-pair with both sides monotonic, so the right value equals the left one.

# Wrong results on `main`

`T` is the table from the original report:

```sql
create table T (id integer primary key, j text null) using memory;
insert into T values (1,'["Pole","East"]'), (2,'["Pole","West"]'), (3,'["Yard"]');
create table P (id integer primary key, g integer, j text) using memory;
insert into P values (1, 7, '[["b",10,1],["x",11,1]]'), (2, 7, '[["a",10,2],["y",12,2]]'), (3, 8, '[["b",10,3]]');
create table U (tid integer, k integer, v text, primary key (tid, k)) using memory;
insert into U values (1,0,'Pole'),(1,1,'East'),(2,0,'Pole'),(2,1,'West'),(3,0,'Yard');
```

`items(j)` is an application function returning `(v, k, tag)` rows from the JSON, registered with `relationalAdvertisement: { keys: [[{ index: 1 }]] }`.

| Query | `main` | Correct (and the prototype's answer) |
|---|---|---|
| `select s.value, s.id, count(*) from T cross join lateral json_each(T.j) s group by s.value, s.id` | (Pole,0,3) (East,1,2) | (Pole,0,2) (Yard,0,1) (East,1,1) (West,1,1) |
| the same over `json_tree(T.j)` with `where s.type <> 'array'` | (Pole,2,3) (East,3,2) | (Pole,2,2) (Yard,2,1) (East,3,1) (West,3,1) |
| `select s.v, s.k, count(*) from P cross join lateral items(P.j) s group by s.v, s.k` | (a,10,3) (x,11,1) (y,12,1) | (b,10,2) (a,10,1) (x,11,1) (y,12,1) |
| `select s.k, s.v from P cross join lateral items(P.j) s order by s.k, s.v` | 10b 10a 10b 11x 12y | 10a 10b 10b 11x 12y |
| `select distinct s.k from P join lateral items(P.j) s on s.tag = P.id` | 10 11 10 12 10 | 10 11 12 |
| `select P.g, s.v, count(*) from P cross join lateral (select v from U where tid = P.id order by k desc limit 1) s group by P.g, s.v` | (7,East,2) (8,Yard,1) | (7,East,1) (7,West,1) (8,Yard,1) |
| `select s.v, s.c, count(*) from P cross join lateral (select v, max(tid) as c from U where tid = P.id group by v) s group by s.v, s.c` | (Pole,1,2) … | (Pole,1,1) (Pole,2,1) (East,1,1) (West,2,1) (Yard,3,1) |

The last two show that this is not specific to table functions: `limit 1`, a scalar aggregate and `group by` all mint per-computation facts.

# Design

Add one structural predicate, and have the join drop the right side's *cross-row* facts when it is true.

```ts
/** True when `right` is recomputed per row of `left` AND its keys / FDs may hold only within one computation. */
export function factsHoldPerLeftRowOnly(right: RelationalPlanNode, left: RelationalPlanNode): boolean {
	return readsColumnsOf(right, left) && !isSubsetOfFixedRelation(right, left);
}
```

**`isSubsetOfFixedRelation` is necessary; "reads the left side" alone is too strong.** The inner side of an index-nested-loop join also reads the left side, through its seek keys, but it always returns rows of one stored table, so that table's keys and FDs do hold across computations. Without the exemption, `select c.id, p.name from p join c on c.pid = p.id` planned as an index-nested-loop loses its key `c.id`: the join's keys go from `[[2]]` to `[[0,2]]`, and to none above the projection. This was measured with the prototype. The rule, recursively:

- a node that reads nothing from `left` → true;
- a `TableAccessNode` (scan or seek) → true;
- `FilterNode`, `AliasNode`, `SortNode`, `RetrieveNode` → the answer for its source;
- `ProjectNode` → the answer for its source, provided no projection expression reads `left`;
- anything else (table function, limit, aggregate, distinct, window, set operation, join) → false. Unknown node types lose facts, which is the safe direction.

The Filter and seek cases are sound only because neither node mints a per-computation "at most one row" fact from a correlated value: `constraint-extractor.ts` skips `c.correlated` constraints when it computes covered keys, and `IndexSeekNode.computePhysical` declines the singleton when a seek key holds a column reference. State that dependency in the function's comment. Lookups by a scalar subquery (`where V.id = (select P.id)`) were probed too and are correct.

**Where the flag goes** (`rightPerLeftRow` below). Prefer a required parameter over an optional one, so that each call site has to decide; `EquiJoinPair` documents the same policy.

- `analyzeJoinKeyCoverage`, `combineJoinKeys`: with the flag set, equi-pairs no longer count as covering a left key; only a left side of at most one row does (then there is only one computation). In the prototype this meant testing the left key against an empty column set. Right-side keys are then not preserved, and the existing product-key branch emits `(leftKey, rightKey)` by itself. Left keys are unaffected: "each left row meets at most one right row" is a per-left-row claim, so it stays valid. Handle the `right` join arm the same way.
- `propagateJoinFds`: with the flag set, the right side's FDs are dropped, unless the left side has at most one row (`hasSingletonFd` on the left FDs). Equivalence classes, bindings, domains and the equi-pair FDs stay.
- `JoinNode`: compute the flag once per instance with `Cached`. `getType()` is hot and uncached on joins, and nodes are immutable.
- `FanOutLookupJoinNode`: pass the flag per branch, comparing the branch child with the outer.
- `BloomJoinNode`, `MergeJoinNode`: pass `false`. The selection rules already refuse a side that reads its sibling (`readsColumnsOf` in `rule-join-physical-selection.ts` and `rule-monotonic-merge-join.ts`).

**Dropped rather than rewritten.** The original ticket allowed either dropping the right FDs or adding a left key to their determinants. Drop them: the composite key `(T.id, s.id)` already yields `(T.id, s.id) → everything` through the product key, so rewriting would only preserve extra non-key FDs that a function declares.

# Evidence from the prototype

The prototype was exactly the above, with the new parameters optional. It gave the correct answer for every query in the table and typechecked. The whole `packages/quereus` spec suite passed (469 spec files, 11,471 passing, 0 failing) without any plan golden changing. The prototype was then removed; nothing of it is in the tree. The store-backed suite was not run.

Materialized views keep their composite key: `select T.id, s.id, s.value from T cross join lateral json_each(T.j) s` and the `items` equivalent are keyed on their first two columns, both before and after.

# TODO

- Add `planner/analysis/call-local-facts.ts` with `factsHoldPerLeftRowOnly`, and thread the flag through the call sites above. Check that the import into the node files adds no harmful module cycle (the prototype had no trouble loading).
- Update the doc comments of `propagateJoinFds`, `combineJoinKeys` and `analyzeJoinKeyCoverage`, which currently state the unconditional rule.
- Logic test: a new file beside `03.5.1-…`, holding the `json_each`, `json_tree`, `limit 1` and lateral `group by` queries from the table. Add an `order by` over a built-in only if it fails on `main`.
- Spec test, for what a logic file cannot register or see: `items` with a declared key (the `group by`, `order by` and `distinct … on s.tag = P.id` rows of the table), the composite key of a materialized view over `P cross join lateral items(P.j)`, and the index-nested-loop join above still reporting `c.id` as a key. That last one guards the exemption; assert that the plan really contains the seek (5 rows in `p`, 3000 in `c`, an index on `c.pid`, `analyze`).
- Docs: the join rows of the propagation table and the "Fan-out downgrades" paragraph in `docs/optimizer-fd.md`; the gate list in `docs/optimizer-joins.md` § Keyed cross/inner (and lateral) product keys; a new invariant in `docs/invariants.md` after OPT-065, next to OPT-040 in subject ("a right side recomputed per left row contributes no cross-row facts"), naming the new spec as its guard. `scripts/check-docs.mjs` checks that file.
- Run `yarn workspace @quereus/quereus run lint`, the engine suite, and `yarn test`.
