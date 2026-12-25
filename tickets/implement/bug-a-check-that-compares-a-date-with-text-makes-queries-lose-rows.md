---
description: When a CHECK compares a timestamp, date or number column with a quoted value, the optimizer reads the text itself as the column's limit. A query whose filter the rows satisfy then returns nothing, and a delete with that filter reports success and removes nothing.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts   # every `literalValue` call: 346-347, 369, 435, 455, 490, 494, 601, 606, 620, 624, 697, 715; column = column at 424-431 and 679-693
  - packages/quereus/src/planner/analysis/null-rejection.ts   # `literalSqlValueOf` 29
  - packages/quereus/src/planner/util/fd-utils.ts   # `constantValueOf` 1670
  - packages/quereus/src/schema/lens-prover.ts   # the PutGet enumeration, about 1370-1390
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (32)
  - packages/quereus/test/logic/15.1.6-check-literal-conversion.sqllogic   # new
  - packages/quereus/test/logic/55.5-lens-authored-inverse.sqllogic
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - packages/quereus/test/optimizer/predicate-contradiction.spec.ts
  - docs/optimizer-fd.md
  - docs/types-ordering.md
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: unusual
difficulty: hard
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table events (id integer primary key, ts timestamp, check (ts >= '2020-01-01'));
insert into events values (1, '2024-06-01');
select id from events where ts < '2025-01-01';   -- nothing; expected 1
delete from events where ts < '2025-01-01';      -- succeeds; removes nothing
```

`=` and `between` fail the same way. So do a quoted number on a numeric column (as a range, an `in` list or an equality), a `datetime` limit written with `Z` (the row at exactly that instant is lost), and an assertion of the form `not exists (select 1 from events where ts < '2020-01-01')`.

# Why

The optimizer takes limits, value lists and equalities out of CHECKs and uses them to replace a filter that can never match with an empty result. It keeps each literal as it was written. Enforcement and queries first convert the literal to the column's type (`insertCrossTypeCoercion`). So the text `'2020-01-01'` is compared with a query's number, and since text sorts above every number, the filter looks impossible.

`check (int_col = text_col)` has the same fault in another form. The row `(5, '05')` passes it, because the text is converted for the comparison. The extraction records that the two columns hold equal values, predicate inference turns `int_col = 5` into `text_col = 5`, and the row is lost.

# Expected

A fact taken from a CHECK or an assertion is the one enforcement tests. When the compared value cannot be stated as a value of the column, no fact is recorded.

| CHECK | Fact |
|---|---|
| `ts >= '2020-01-01'` | the limit as the timestamp enforcement compares |
| `int_col >= '1.5'` | 1.5, not 1 |
| `text_col <= 5` | none: the column is the side that converts |
| `n >= ''`, `n in (1, null)` | none: the comparison can be unknown, which a CHECK admits |
| `ts < 'junk'` | the text stays text, as enforcement compares it |
| `int_col = text_col` | none |

A real contradiction, such as `ts < '2019-01-01'` above, still becomes an empty result.

# Direction

In `check-extraction.ts`, one function takes the literal, the column and the columns' types and returns the value enforcement compares, or nothing. It uses `crossTypeCoercion` and `comparandConverter`, the functions enforcement itself uses, and replaces every `literalValue` call. A second function answers whether a pair of columns converts, and an equality between two such columns is not recorded.

Two readers of these facts must convert as well, or this change breaks them:

- `planner/mutation/set-op.ts` tests the branches of a set operation before constants are folded. `literalSqlValueOf` and `constantValueOf` report the literal inside a cast unconverted, so with `check (ts <= '2030-01-01')` the branch `where ts = '2024-06-01'` would look empty and the write would skip it. Both must report the value the cast gives.
- The lens prover writes each value of a CHECK's `in` list through the authored inverse. The value must carry the column's type, and text read back must be converted before the comparison. Otherwise a `datetime` list and mapping that both use `Z` are refused with `lens.putget-violation`.

Do not make the contradiction test answer "unknown" for values of different storage classes instead. It would not cure the `datetime` case, where both values are text, and it would drop correct results, because the engine does order values by storage class.

Raise `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and add this ticket to its history line. A maintained table whose body has such a filter was filled with rows missing, and its stored rows must not be adopted. One rise per release is enough for all changes of this kind. The key-value store does not compare the edition when it reopens, so there such a view needs one `refresh materialized view`. No row or message format changes. The fingerprint stored with a `lens.getput-lossy` acknowledgement includes the `in` list, so that notice can appear once more where conversion changes a listed value.

# Related faults, each for its own ticket

Found by reading, not run.

1. `query-rewrite-matcher.ts` compares a materialized view's filter with the query's filter through literals as written. With a view over `where qty >= '10'` and a query `where qty >= '9'`, the view may be used although it lacks the row 9. `debt-mv-join-rewrite-ignores-body-where` is about the join half of the same file and is a different fault, but the check it proposes for joins is the one that has this fault.
2. `compilePredicate` (`vtab/memory/utils/predicate.ts`) does not convert the literals of a partial index's filter, so `create unique index … where ts >= '2020-01-01'` covers no timestamp row. `partial-unique-extraction.ts` keeps raw literals to match. Change the two together or not at all.
3. `check (text_col = a + 1)` still records that `a` determines `text_col`, although `'6'` and `'6.0'` both pass for `a = 5`.
4. `proveForwardInjective` compares the inverse's image with the basis CHECK's list without converting the image, so a provable key may stay unproved.

# Tests

- New `15.1.6-check-literal-conversion.sqllogic`: the results of every case above, the delete, and a delete through a view over a set operation.
- `55.5`: a `datetime` list written with `Z` through an authored inverse.
- `check-derived-fds.spec.ts`: the facts in the table. `conditional-fds.spec.ts`: guards on text columns with text literals.
- `predicate-contradiction.spec.ts`: a satisfiable filter keeps its scan and a real contradiction does not, for a CHECK and for an assertion.
