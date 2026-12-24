---
description: Looking up rows of a view by a column of the row a query is currently on reads every row of the view's tables when the view joins two tables, even though the same lookup against a fixed value reads one row of each. Make the lookup against the current row just as cheap.
architecture: docs/optimizer-rule-families.md#predicate-analysis-and-pushdown
files:
  - packages/quereus/src/planner/rules/predicate/rule-join-predicate-pushdown.ts   # the one code change: `attributeSide` and its call; also the header's "Refusals" NOTE
  - packages/quereus/src/planner/analysis/equi-correlation.ts   # `collectDefinedAttrIds` — used, not changed
  - packages/quereus/src/planner/analysis/scalar-subqueries.ts   # `hasRelationalDescendant` — used, not changed
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts   # `canPushBelowProject` — the same three-way classification, already shipped for a projection
  - packages/quereus/test/optimizer/rule-join-predicate-pushdown.spec.ts   # where the tests go
  - docs/optimizer-rules.md   # l.58, `ruleJoinPredicatePushdown` entry
  - docs/optimizer-rule-families.md   # l.159 "Split across a Project" — add the join counterpart beside it
difficulty: easy
repro: verified
---

# Cause

`rule-join-predicate-pushdown` moves a `where` conjunct onto one side of a join only if every attribute id it reads belongs to that side. In a correlated sub-query, `x.id = o.id` also reads `o.id`, a column of the enclosing query's row, which belongs to neither side. `attributeSide` returns null, the conjunct stays above the join, and the join reads both tables whole for each outer row.

The refusal is unnecessary. An outer column resolves by attribute id from the enclosing row's runtime context, which is installed before the join opens, so it reads the same value on a branch as above the join. `rule-predicate-pushdown` (across a projection) and `rule-set-operation-predicate-pushdown` already rely on this.

# Correction to the NOTE in the rule's header

The NOTE says to swap the id walk for `predicate-dependencies.ts` because "its `correlated` set is exactly the outer ids". It is not. `correlated` holds the ids that *sub-query operands* of the predicate read from outside themselves, which can be columns of either join side. The outer id in `x.id = o.id` is in the `direct` set. Do not make that swap; replace the NOTE.

# Fix

Sort each id the conjunct reads into one of three kinds, as `canPushBelowProject` does:

- **an output of the left or right branch** — votes for that side; votes for both sides keep the conjunct above, as today;
- **defined in the join's subtree but output by neither branch** (an `exists … as` flag the join itself computes) — the conjunct stays above, as today;
- **defined nowhere in the join's subtree** — an outer column: ignore it.

A conjunct with a sub-query in it keeps today's treatment exactly: any id in neither side's set declines it. That matters because the sub-query's own ids are also "defined nowhere in the join". Keep the existing whole-subtree walk (`collectSubtreeAttributeIds`) rather than refusing every sub-query up front: a conjunct such as `x.id = (select count(*) from t)` is pushed today, and seeks because of it.

A conjunct reading only outer columns gets no vote for either side and stays above.

The prototype that was tested (since reverted):

```ts
/** The one side supplying every join-side id in `ids`; null when they span both or `isOuter` rejects one. */
function attributeSide(
	ids: ReadonlySet<number>,
	leftIds: ReadonlySet<number>,
	rightIds: ReadonlySet<number>,
	isOuter: (id: number) => boolean,
): JoinSide | null {
	let side: JoinSide | null = null;
	for (const id of ids) {
		const idSide: JoinSide | null = leftIds.has(id) ? 'left' : rightIds.has(id) ? 'right' : null;
		if (idSide === null) {
			if (!isOuter(id)) return null;
			continue;
		}
		if (side !== null && side !== idSide) return null;
		side = idSide;
	}
	return side;
}

// in the rule body; the subtree walk runs at most once, and only if some id is in neither side
let definedIds: Set<number> | undefined;
const definedInJoin = (): Set<number> => (definedIds ??= collectDefinedAttrIds(join));
// at the call
const side = attributeSide(ids, leftIds, rightIds,
	id => !hasRelationalDescendant(conj) && !definedInJoin().has(id));
```

Which sides may receive a conjunct (`pushableSides`), the side-effect refusal and the termination argument are unchanged.

# Measured with the prototype

Memory tables, 100 rows each, `row_trace` counts, one outer row found by key. `A`, `B`, `C`, `O` and the views are those of the original report: `create table A (id integer primary key, v integer)` and so on; `JoinView` is `A left join B on b.id = a.id`; the query is `select o.id, (select x.id from V x where x.id = o.id limit 1) from O o where o.id = 99`.

| view | before | after |
|---|---|---|
| `JoinView` (left join) | `IndexScan(A)=99 IndexScan(B)=100` | `IndexSeek(A)=1 IndexSeek(B)=1` |
| `InnerJoinView` | `IndexScan(A)=99 IndexScan(B)=100` | `IndexSeek(A)=1 IndexSeek(B)=1` |
| `LateralView` (`cross join lateral json_each`) | `IndexScan(A)=99` | `IndexSeek(A)=1` |
| three tables, inner then left | `IndexScan` of all three | `IndexSeek` of all three, 1 row each |
| `union all` of two joins | `IndexScan(A)=99 IndexSeek(B)=99` | `IndexSeek(A)=1 IndexSeek(B)=1` |
| full join | unchanged | unchanged (correct: both sides are null-extended) |

- 46 query shapes were compared before and after: scalar sub-query, `exists` / `not exists` / `in`, lateral joins, range and `or` conjuncts, nested correlation, CTEs, existence flags, right and full joins. Rows were identical in all 46, and none read materially more rows.
- The `exists` / `in` to join rewrites still fire: that pass runs top-down, so the enclosing filter is rewritten before this rule reaches the sub-query's body.
- The whole `packages/quereus` suite passed with no existing test edited (11,455 passing across parallel processes, 0 failing), and `tsc -p tsconfig.test.json` was clean on an earlier variant of the prototype. eslint and `test:store` were not run.

# What this does not settle for SiteCAD

A reconstruction of SiteCAD's `EffectiveParameter` view (union of keyed reads, lateral `json_each`, left join to `EntityProp`) now seeks `Solid`, `Instance` and `Component` for a correlated `entity_id`. `EntityProp` (2,000 rows) is still read whole once per outer row, because the planner picks a hash join there. It does the same for `entity_id = 1002`, so correlated and literal now behave alike in the reconstruction. SiteCAD reports that its literal lookup seeks every table, so its real view should too, but that was not checked against the real view or over Lamina. Say so in the review handoff.

# TODO

- Change `attributeSide` and its call in `rule-join-predicate-pushdown.ts`.
- Rewrite the header's "Refusals" bullets: remove the NOTE and its bullet about outer columns, and state the three kinds and why an outer id is safe. Correct any wording that says an id in "neither side's set" always declines, including the flag sentence above "Refusals".
- Add to `rule-join-predicate-pushdown.spec.ts`:
  - the reproduction: a correlated equality over an inner join, a left join (preserved side) and a lateral cross join, asserting an index seek on the owning table, no filter above the join, and the rows;
  - the one new refusal branch: a conjunct mixing an existence flag with a left column (such as `hasT or e.id = 1`) stays above and returns the right rows. Existing tests cover only a flag on its own, which would stay above even without the check.
- Update `docs/optimizer-rules.md` l.58 and add a join bullet beside l.159 of `docs/optimizer-rule-families.md`.
- Run the quereus tests and `yarn lint`. If you shard the suite with mocha's `dot` reporter, confirm each shard prints its pass count: one shard's summary was lost twice although all its tests ran; the `spec` reporter printed it.
