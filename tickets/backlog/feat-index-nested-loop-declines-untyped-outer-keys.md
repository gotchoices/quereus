description: When a query joins a table to a list of values built at run time whose type cannot be known in advance, the engine reads the whole table instead of looking up only the rows it needs — the same gap just closed for the `IN (…)` spelling, but for the `JOIN … ON` spelling.
prereq: seek-an-untyped-key-list-by-storage-class
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/rules/join/index-nested-loop.ts  # `resolvePairs` ~l.294-333 — the per-pair seek-key-space gate
  - packages/quereus/src/types/builtin-types.ts                   # `sharesSeekKeySpace`, and `declaredValueClass` once the prereq lands
  - packages/quereus/src/runtime/emit/index-nested-loop.ts        # where a per-outer-row key would have to be checked
  - docs/optimizer-joins.md                                       # § Index-Nested-Loop Join, the decline list at l.166
tradeoffs: The outer key here is a fresh value per outer row rather than one materialized list, so the "drop a key that can never match" check has to run per row inside the seek construction rather than once — a hot-path cost paid by every index-nested-loop join to serve a shape (`join json_each(?) on t.id = value`) nobody has yet reported, and the retained ON condition already keeps the answer right, so the only thing at stake is speed.
----

# Look up rows for an untyped join key, instead of reading the table

## What happens today

`rule-key-set-seek` and `index-nested-loop` both refuse to turn a join key whose declared type is `ANY` into a storage lookup, because the two sides' types do not share one seek key space (`sharesSeekKeySpace`). `seek-an-untyped-key-list-by-storage-class` lifts that refusal for the key-set seek, which covers the common spelling:

```sql
select * from t where id in (select value from json_each(?))
```

The join spelling is still refused:

```sql
select t.* from json_each(?) je join t on t.id = je.value
```

so that query reads `t` end to end however short the list is. `json_each`'s `value` column is declared `ANY` because the function cannot know at plan time whether a caller's array holds numbers, strings or both — the same reason the `IN` spelling was refused.

## Why it is a separate change

In the key-set seek the keys are **materialized once** into a set before the target is opened, so "convert each key the way `=` compares, and drop a key no target value can equal" happens once per distinct key, off the per-row path. An index-nested-loop join seeks the inner table **once per outer row** with that row's own value, so the same check has to sit inside the per-row seek construction. That is a different piece of code, with a different cost argument, and the sibling ticket deliberately left it out rather than grow past one agent run.

The safety argument is also weaker in one respect and stronger in another. Weaker: there is no membership probe behind the seek — the join's retained `ON` condition is what re-checks each returned row, so an over-fetch is trimmed but an under-fetch is still unrecoverable. Stronger: with one key per seek, the memory layer's adjacent-equality dedup over a sorted key list — the hazard that makes the drop load-bearing for a *list* of keys — cannot bite, because there is no list to sort. What a mixed-class key would do instead is land a point seek on a window the column's comparator calls "equal to everything" (measured on the sibling ticket: `INTEGER_TYPE.compare('abc', 1) === 0`), which over-fetches rather than under-fetching, and the `ON` condition trims it. That is a correct answer reached by reading too much — which is the thing this ticket would be trying to avoid in the first place, so the drop is wanted here for performance rather than for correctness.

## What would need deciding

- Whether the per-row class check belongs in the emitter's seek-key construction or in a shared helper with the key-set path.
- Whether the check is worth paying on every index-nested-loop join, or should be installed only on a pair the plan marks as untyped.
- Whether `index-nested-loop`'s own decline list in `docs/optimizer-joins.md` and the key-set seek's entry should keep describing one shared gate or two now-divergent ones.

## Use case

The caller shape behind the sibling ticket passes a JSON array of ids as one bound parameter and filters with `IN`. A caller who writes the same thing as a join — natural when the list also contributes a column to the result, e.g. an ordering position — gets the whole-table read instead. Until someone reports that shape, this is speculative, which is why it is here and not in `plan/`.
