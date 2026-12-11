---
description: When a storage module accepts one comparison on a column but refuses another comparison on the same column, the planner can still use the refused comparison's value to look up rows in the module's index, so the module receives a value it said it could not use and either fails or returns the wrong rows.
files:
  - packages/quereus/src/planner/rules/access/rule-select-access-path.ts   # selectPhysicalNodeFromPlan — handledByCol / isHandled and the per-role pickers (eqBySeekCol, findPrefixEq, findLower, findUpper, the OR_RANGE find)
  - docs/module-authoring.md                                                # "Claiming handledFilters — the positional contract"
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Modules can work around it by refusing to advertise a seek column that carries any comparison they declined, and the current per-column rule is documented as the positional contract, so a maintainer may prefer to keep the contract and leave the guard to modules.
---

# Seek argument taken from a constraint the module did not handle

Filed from the lamina board (`seek-candidates-match-engine-argument-pick`, plan stage). Lamina works around it on its side; this ticket is the engine-side fix.

## What happens

`selectPhysicalNodeFromPlan` decides which constraint supplies each seek argument by role: the first `=` / non-empty `IN` on each advertised seek column, else (prefix-range) the first single-value equality per prefix column plus the first lower and first upper bound on the trailing column, else the first lower / upper bound on the leading column, else the first `OR_RANGE`. "Handled" is tested per **column** (`handledByCol`), not per constraint. So when a module claims `handledFilters[j]` for one comparison on column `a` and leaves `handledFilters[i]` false for another comparison on `a` that comes earlier in the constraint list, the picker can choose constraint `i` and pass its value to `xFilter` / `query()` as the seek argument.

The module said it could not enforce constraint `i`, typically because the value does not belong to the column's type. It now receives that value anyway, in a slot it laid out for constraint `j` — possibly in a different role (an equality value in the slot the module expects for a lower bound).

## Measured from lamina (quereus 4.20.2)

Table `d (id integer primary key, a integer)`, rows 1..40 with `a = id`. Lamina declines a comparison whose value would change when converted to the column's type:

- `where a = x'01' and a = 1` — lamina claims `a = 1`, the engine seeks with `X'01'`; lamina's conversion of the seek argument throws "Cannot convert object to INTEGER". The memory module returns no rows.
- `where a = true and a > 0` — lamina claims `a > 0` (a range plan), the engine's equality arm fires on `a = true` and delivers its value; lamina binds it as the range's lower bound (`a > 1`), so the row `a = 1` is lost. Lamina returns no rows; the memory module returns `[1]`.

## Expected

A seek argument comes only from a constraint whose `handledFilters` entry is true. Constraints on an advertised column that the module did not handle are skipped by every picker and re-applied above the seek, as they already are.

## Notes

- `docs/module-authoring.md` documents the first-`=` rule as the positional contract; it should say the rule is over handled constraints once this lands.
- Lamina mirrors the current pickers (`engineSeekPickFor` in lamina's `packages/lamina-quereus/src/planner.ts`, once that ticket lands); after a publish with this fix, lamina can simplify that mirror.

## Second symptom: rows come back unsorted when the unclaimed comparison is a range bound under another collation

Measured 2026-12-11 against the engine source on `main` at commit `09b1dcbc9`. Found while planning `feat-prefix-range-seek-judges-prefix-equalities-as-equalities`; that ticket does not fix it.

Same root cause as above: the pickers test "handled" per column. Here the picked constraint is a range bound the module did not claim, and the effect is a missing sort instead of a bad seek argument. The query returns the right rows in the wrong order, with no error.

### Reproduction

The module is the stock memory module with one change: before it plans, every filter whose `collation` is `'NOCASE'` is presented to it as unusable, so it claims none of them. Nothing else differs, and the module still runs every scan itself.

```ts
class ClaimsOnlyBinaryFiltersModule extends MemoryTableModule {
	override getBestAccessPlan(db: Database, tableInfo: TableSchema, request: BestAccessPlanRequest): BestAccessPlanResult {
		const filters = request.filters.map(f => f.collation === 'NOCASE' ? { ...f, usable: false } : f);
		return super.getBestAccessPlan(db, tableInfo, { ...request, filters });
	}
}
```

Registered as `later_bound`:

```sql
create table m (id integer primary key, name text) using later_bound;
insert into m values (1, 'd'), (2, 'b'), (3, 'c'), (4, 'B');
create index idx_m on m (name);
select id, name from m where name > 'a' collate nocase and name < 'm' order by name;
```

`name` and `idx_m` are BINARY. The planner sends the module two filters on `name`: `> 'a'` under NOCASE and `< 'm'` under BINARY, with a required ordering on `name` ascending. The module answers `handledFilters: [false, true]`, `indexName: 'idx_m'`, `seekColumnIndexes: [1]`, `providesOrdering: [{ columnIndex: 1, desc: false }]`. That answer is sound on its own terms: a range seek on `idx_m` with the upper bound `'m'` returns rows in `name` order, and the lower bound stays in a filter above it.

Plan observed (`select op, detail from query_plan(?)`, scalar nodes left out):

```
FILTER  | WHERE name > 'a' collate nocase
FILTER  | WHERE name > 'a' collate nocase and name < 'm'
SEQSCAN | SEQ SCAN m
```

There is no `SORT` node and no index access.

Rows returned: `(1, 'd'), (2, 'b'), (3, 'c'), (4, 'B')`, which is primary-key order.

Rows expected: `(4, 'B'), (2, 'b'), (3, 'c'), (1, 'd')`. All four rows satisfy the predicate, and `order by name` compares under BINARY, where `'B'` sorts before `'b'`.

Control: the same table and module with `select id, name from m where name < 'm' order by name` plans `INDEXSEEK | INDEX RANGE m USING idx_m ORDER BY 1` and returns the expected order.

The order of the two comparisons in the `where` clause makes no difference: `where name < 'm' and name > 'a' collate nocase order by name` gives the same plan and the same unsorted rows (the module then answers `[true, false]`). A lower bound and an upper bound are different roles, so the picker takes the first lower bound on the column wherever it stands.

### The two code sites that disagree

- `packages/quereus/src/planner/rules/access/rule-select-access-path.ts:729` and `:733-734`. `isHandled` asks whether the constraint's **column** carries any handled filter, and `findLower` returns the first `>` / `>=` on such a column. The leading-range arm (`:1021-1048`) therefore picks `name > 'a' collate nocase`, which the module did not claim, as the seek's lower bound. Its collation check (`:1038-1048`) compares that bound's NOCASE with the index's BINARY, finds a mismatch, and replaces the seek with a sequential scan (`:1045`).
- The same file at `:1915`, inside `orderingClaimSurvivesCollation` (`:1900-1923`). For a range bound it reads `accessPlan.handledFilters[i]`, the **constraint's own** flag. The NOCASE lower bound is not claimed, so it is skipped, nothing else mismatches, and the function answers that the module's ordering claim holds. `planDeliversOrdering` (`packages/quereus/src/planner/rules/retrieve/rule-grow-retrieve.ts:620-628`) removes the `Sort` on that answer.

So one function decides the seek will be built from the module's claimed filters and drops the sort, and the other builds the seek from a filter the module did not claim and then abandons it for a scan that has no order.

### What the fix in *Expected* does here

If every picker skips constraints whose `handledFilters` entry is false, the leading-range arm seeks `idx_m` with the upper bound alone (BINARY against BINARY, no mismatch), the seek emits rows in `name` order, and the unclaimed lower bound is re-applied above it as it already is. The two sites then read the same flag. No separate change to `orderingClaimSurvivesCollation` is needed for this case; a test for the fix should include this query and assert the row order.

### Notes

- The module in this reproduction does what `docs/module-authoring.md` (the bullet "Only the first filter of each role on a column counts") tells authors not to do: when the first lower bound on a column fails the collation test, claim nothing on that column. Both bundled modules follow that advice (`findRangeMatch` in `packages/quereus/src/vtab/memory/module.ts`, `rangeServedOn` in `packages/quereus-store/src/common/store-module-access-plan.ts`), so neither reaches this plan. The `tradeoffs:` line above applies to this symptom as well.
- The same per-column pick is used for the trailing bounds of a prefix-range seek (`:934-935`) and for the legacy primary-key range arm (`:1276-1281`, which filters on `handledByCol`), so the same result is expected there. Only the leading-range arm on a secondary index was measured.
- In the plan above the lower bound appears in both filters. That duplication is harmless here and is not part of this symptom.
