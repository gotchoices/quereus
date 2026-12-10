description: A materialized view that groups by a number column puts rows whose group value is infinite, not-a-number or empty into one group, so the stored view disagrees with the same query run directly.
files:
  - packages/quereus/src/core/database-materialized-views-analysis.ts   # canonKeyValues (line ~148): the key builder, JSON.stringify with a bigint replacer
  - packages/quereus/src/core/database-materialized-views-apply.ts      # six call sites (lines ~436, 594, 638, 643, 717, 905) that dedup or accumulate by that key
  - packages/quereus/src/util/key-serializer.ts                         # serializeKeyNullGrouping: the keyer the query path uses for group by
  - packages/quereus/src/runtime/emit/hash-aggregate.ts                 # line ~175: the query path's grouping key
repro: verified
severity: wrong-result
likelihood: unusual
tradeoffs: Reaching it needs an infinite or not-a-number value in a grouping column of a materialized view (plain SQL can produce one with 1e309), which most schemas never hold, so a maintainer might defer it behind more common view-maintenance work.
----

# A materialized view merges the groups of NaN, +Infinity, -Infinity and NULL

## What is wrong

Incremental maintenance of a materialized view builds a string key from a tuple of values with `canonKeyValues` (`packages/quereus/src/core/database-materialized-views-analysis.ts`):

```ts
export function canonKeyValues(values: readonly SqlValue[]): string {
	return JSON.stringify(values, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
}
```

`JSON.stringify` writes `NaN`, `Infinity`, `-Infinity` and SQL `NULL` all as `null`, so a tuple holding any of the four gets the same key `[null]`. Where the key identifies a group, those groups are merged.

## Reproduction (observed against current source, memory backend, no store module involved)

```sql
create table t (id integer primary key, v real null, n integer);
create materialized view mv as select v, count(*) as c, sum(n) as s from t group by v;
insert into t values (1, 1e309, 1), (2, -1e309, 10), (3, null, 100), (4, 2.5, 1000);
select v, c, s from mv order by v;
```

Observed: two rows, `(2.5, 1, 1000)` and `(Infinity, 3, 111)`. Expected: four rows, `(NULL, 1, 100)`, `(-Infinity, 1, 10)`, `(2.5, 1, 1000)`, `(Infinity, 1, 1)`. The merged group sums the three rows `1 + 10 + 100`.

A later `insert into t values (5, 1e309, 5)` and `update t set n = n + 1 where id in (1, 2)` leave the merged group in place; observed `mv` then holds `(2.5, 1, 1000)` and `(Infinity, 4, 118)`. The same `select v, count(*), sum(n) from t group by v` run as an ordinary query against `t` (observed, without the view present) returns four distinct groups, so the view and its own defining query disagree.

Which of the six call sites below produced the merge in this run was not isolated; the group key of an aggregate view is keyed at the last one (by reading).

## What the key is used for

`canonKeyValues` is called in `packages/quereus/src/core/database-materialized-views-apply.ts` (by reading) at:

- line ~436, `collectForwardResidualKeys`: the backing-table primary-key columns of a changed row, to collect each affected key once per statement before recomputing it;
- line ~594, `collectLookupResidualKeys`: the join-lookup columns of a changed row, same purpose (a tuple containing `null` is skipped first when a candidate scheduler exists);
- lines ~638 and ~643, `staleCandidateDeletes`: the backing keys a recompute produced, versus candidate keys read from the source, to decide which backing rows to delete;
- line ~717, `collectPrefixDeleteKeys`: the base-table key columns of a changed row, for prefix deletes;
- line ~905, `accumulateDeltaAggregates`: the group-by columns of a changed row, to accumulate count/sum deltas per group.

At each, two tuples with the same string are treated as one key. For the last one that is a merged aggregate group; for the others it can drop a recompute or a delete for the second tuple (by reading; not run).

## Other values the key mishandles or merges (checked by running `canonKeyValues`)

- A `bigint` does not throw: it is written `"<digits>n"`. Text `"5n"` and `bigint 5n` produce the same string `["5n"]` (the same holds for text equal to any bigint's digits plus `n`). Reaching this needs an `any` column holding both.
- A blob is written as an object keyed by byte index, `{"0":1,"1":2}`. Two blobs of different content key apart. An empty blob and an empty JSON object would both be `{}` (by reading).
- A JSON object is keyed in insertion order: `{a:1,b:2}` and `{b:2,a:1}` give `[{"a":1,"b":2}]` and `[{"b":2,"a":1}]`, while `group by` treats them as equal. Such a pair would be kept apart here (by reading; not run end to end).
- `-0` and `0` both give `[0]`, and `group by` also treats them as one group; observed on a real group column with `0.0` and `-0.0` (view and query both returned one group `(0, 2, 11)`). No mismatch.
- `5` and `5n` cannot both appear (numeric form rule R1 in `docs/types.md`: a `bigint` only outside the safe-integer range).
- Observed with `bigint` group keys `9007199254740993` and `9007199254740995`, and with blob group keys `x'0102'` and `x'0103'`: the view and the query agreed, two groups each.

## Expected behaviour

The materialized view holds exactly the groups its defining `select` returns when run as a query: NaN, `+Infinity`, `-Infinity` and NULL are four distinct groups; `0` and `-0` are one.

## Key information about the fix shape

The query path groups with `serializeKeyNullGrouping` (`packages/quereus/src/util/key-serializer.ts`; the hash aggregate calls it at `packages/quereus/src/runtime/emit/hash-aggregate.ts` line ~175). Observed through `encodeRawPkIdentity`, which calls it: NaN, `Infinity`, `-Infinity` and NULL give the distinct strings `n:NaN`, `n:Infinity`, `n:-Infinity` and `N:`. By reading `canonicalNumeric`, `-0` and `0` share a string, number and `bigint` forms of one value share a string, JSON objects are keyed with sorted keys, and text is normalized per collation (the call takes one normalizer per column). So it is the keyer whose identity equals what `group by` returns, and it requires a collation normalizer per key column. The other candidate is the type-faithful `encodeKeyTuple` in `packages/quereus/src/util/key-tuple-codec.ts`, which is injective but has the same non-finite defect today (see the sibling ticket) and does not normalize collation or numeric forms.

## Related tickets

Ticket `bug-nonfinite-real-primary-keys-collide-in-change-log` fixes the same mistake (`JSON.stringify` mapping NaN and the infinities to `null`) in the change-log key codec, a different site. No open ticket names `canonKeyValues`; backlog tickets `debt-mv-shape-analysis-blind-to-pushed-predicates`, `feat-mv-scalar-aggregate-adds-inserts-without-a-recompute` and two others mention the same source files but not this key.
