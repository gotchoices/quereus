# Window Function Implementation in Quereus

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

This document describes the architecture and implementation of SQL window functions in Quereus's Titan runtime system.

## Overview

Window functions perform calculations across a set of table rows related to the current row without collapsing them into a single result (unlike aggregate functions in GROUP BY). Quereus provides comprehensive window function support with a modern, extensible architecture that follows the Titan principles of immutable PlanNodes and instruction-based runtime execution.

**Supported window functions:**
- **Ranking Functions**: `ROW_NUMBER()`, `RANK()`, `DENSE_RANK()`, `NTILE()`, `PERCENT_RANK()`, `CUME_DIST()`
- **Navigation Functions**: `LAG()`, `LEAD()`, `FIRST_VALUE()`, `LAST_VALUE()`
- **Aggregate Functions**: `COUNT()`, `SUM()`, `AVG()`, `MIN()`, `MAX()` with OVER clause

## Architecture Components

### Parser Layer (`src/parser/parser.ts`)

The parser handles full SQL standard window function syntax:

```sql
window_function([arguments]) OVER (
  [PARTITION BY partition_expression [, ...]]
  [ORDER BY sort_expression [ASC | DESC] [NULLS FIRST | LAST] [, ...]]
  [frame_clause]
)
```

**Key Features:**
- Parses `PARTITION BY` and `ORDER BY` clauses
- Supports `NULLS FIRST/LAST` in ORDER BY
- Handles frame specifications: `ROWS BETWEEN ... AND ...`
- Creates `WindowFunctionExpr` AST nodes

### Planner Layer

**WindowNode (`src/planner/nodes/window-node.ts`):**
- Carries one window specification and the functions computed over it
- Converts AST expressions to `ScalarPlanNode` objects for proper attribute resolution
- Maintains separate collections for partition expressions, ORDER BY expressions, and function arguments

**Query Building (`src/planner/building/select-window.ts`):**
- Identifies window functions in SELECT lists (via `analyzeSelectColumns`)
- Emits one `WindowNode` per window specification group, then ONE projection above them all
- That projection is the query's select list — stars already expanded, in written order —
  rewritten so each window-function subtree becomes a `ColumnReferenceNode` bound to the
  `WindowNode`'s own output attribute for that function (matched by the identity of the
  `AST.WindowFunctionExpr` the parser produced, recorded as each node is built). The
  reference resolves by attribute id at runtime like every other column read, so it stays
  correct no matter what operators the optimizer later places between the WindowNode and
  the projection. Everything else passes through untouched, so `select *,
  row_number() over (…)` keeps the star's columns and an unaliased window column is named
  after the expression the user wrote.

**Grouped queries.** A window function in a grouped select list runs over the
**grouped rows** — the plan is `Aggregate → [HAVING Filter] → Window → Project`, so
`row_number() over (order by a) … group by a` numbers the groups. The window
specification and the function's arguments are therefore subject to the same GROUP BY
restriction as the rest of the select list.

The same holds for an aggregate query with **no** `group by`, including one whose only
trigger is a `having` (see [SELECT § 3.4](sql-select.md#34-having-clause)): it has one
implicit group, so the window runs over that single row. `select count(*) over () from t
having 1 = 1` is `1`, not the row count of `t`.

Those expressions are built against a scope that falls through to the *pre-aggregate*
select scope, so a grouping key spelled any way other than the one the aggregate output
scope registered (`wg.a` against `group by a`, or a non-bare key written out again)
binds to a base-table column the grouped row does not carry. Two passes fix and police
this, shared with every other post-aggregate clause of a grouped query:

1. the window phase passes each built specification and argument through
   `redirectPostAggregate` (`select-aggregates.ts`, the one entry point every
   post-aggregate expression uses), which rewrites every subtree that *is* a grouping
   key onto the AggregateNode's own output column for that key, matching either by
   identity fingerprint or, for a bare-column key, by base attribute id (so any
   qualifier spelling works);
2. `assertGroupedPlanCoverage` then walks the grouped query's **finished plan** (from
   the end of `buildSelectStmt`, stopping at the AggregateNode) and rejects anything
   still naming a pre-grouping column, with the same plan-time message a select-list
   entry gets.

Both passes descend through **relational** children too, because a window specification
may contain a subquery that correlates back to the grouping key (`over (order by (select
max(t.b) from wg t where t.a = wg.a))`). Inside such a subquery live two unrelated kinds
of column reference — the subquery's own columns, and correlated references pointing back
out — so both passes key off `aggregateInputAttrIds`: every attribute id produced in the
AggregateNode's *input* subtree, i.e. exactly the columns this query could read before it
grouped. Attribute ids are minted per relation instance, so a subquery's own `wg t` scan
and the outer `wg` scan never share one, and membership separates the two cases exactly:

- in the redirect, the base-attribute-id rule needs no guard at any depth (only a genuine
  reference to this query's grouping column can match). The *fingerprint* rule is
  unconditional above any subquery, where the expression is written in this query's own
  scope — that is what lets a whole correlated subquery be the grouping key and be named
  again in the specification. Inside a subquery it is guarded on "every column reference
  in this subtree is a pre-grouping column of this query", because there the same text can
  name something else: a bare `a` written inside the subquery names the subquery's own
  `t.a` and would otherwise be silently rewritten onto the outer group column;
- in the coverage check, only a pre-grouping attribute id that is absent from the
  aggregate's output is rejected. A reference to anything else — the subquery's own
  columns, or a correlated reference to an **enclosing** query — is legal here and passes
  through. That is what lets a grouped subquery's window specification correlate outward
  (`select … (select count(*) from (select row_number() over (order by i.b, o.a) … from wg
  i where i.a = o.a group by i.b) z) … from wg o group by o.a`).

The coverage check exempts an **aggregate**'s arguments from the GROUP BY restriction —
they read pre-grouping columns by definition — but only for this query's own aggregates,
which sit at the top level of the specification. An aggregate reached through a subquery
belongs to that subquery, so its arguments are checked like anything else: `over (order by
(select max(wg.b) from wg t))` reads an ungrouped column of the grouped query and is
rejected at plan time.

The one subtree both passes stop at is a **CTE definition**. A `with` clause builds it
once and every reference points at that same node, so when the grouped query and a
subquery in its window specification read the same CTE, the body is reachable from both.
A CTE body is a closed scope — it cannot name a column of the query referencing it — so
its internal attribute ids are excluded from `aggregateInputAttrIds` and neither pass
descends into it. Without that, `with c as (select a, b from wg where b <> '') select a,
row_number() over (order by (select count(*) from c z)) from c group by a` was rejected
with "Column 'b' must appear in the GROUP BY clause", naming a column that appears only
inside the CTE.

An aggregate inside a window specification of a grouped query must be one the select
list already computes — the window runs *above* the aggregation, so there is nothing
left to aggregate. Matching uses the same structural rule as HAVING (see
[SELECT § 3.4](sql-select.md#34-having-clause)): identifier case is folded, literals
and qualifiers compare exactly. A spelling that does not match any select-list
aggregate is rejected at plan time — `Aggregate function <name> in a window function's
<PARTITION BY | ORDER BY | arguments> is only supported when the same aggregate also
appears in the SELECT list` — rather than silently binding to a different aggregate.

### Runtime Layer (`src/runtime/emit/window.ts`)

Complete implementation following Titan architecture principles:

**Key Features:**
- **Attribute-based context resolution** - No hard-coded column mappings
- **Proper expression evaluation** - Uses callbacks for all expressions
- **Frame-aware execution** - Implements correct windowing semantics
- **SQL-compliant sorting** - Uses `compareSqlValues` for proper NULL handling
- **Collation-aware partitioning** - PARTITION BY and ranking keys use shared key serialization (`util/key-serializer.ts`) with per-column collation normalizers resolved against the connection's collation registry via `EmissionContext.resolveKeyNormalizer()` (e.g., NOCASE → case-insensitive grouping; a custom `registerCollation` normalizer is honored too)

**Execution Model:**
1. **Materialization**: Collects all input rows (required for window functions)
2. **Partitioning**: Groups rows by PARTITION BY expressions
3. **Sorting**: Orders rows within partitions by ORDER BY expressions
4. **Frame Processing**: Calculates window frames and computes function values
5. **Output**: Returns original rows augmented with window function results

## Frame Specification Support

The implementation correctly handles all SQL standard frame types:

```sql
{ROWS | RANGE} {
    UNBOUNDED PRECEDING |
    CURRENT ROW |
    <value> PRECEDING |
    <value> FOLLOWING |
    BETWEEN <start_bound> AND <end_bound>
}
```

**Default Frame Behavior:**
- **No ORDER BY**: Frame includes entire partition
- **With ORDER BY**: Frame is `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`

**RANGE vs ROWS:**
- **ROWS**: Frame bounds are physical row offsets from the current row
- **RANGE**: Frame bounds are value-based offsets on the ORDER BY value. `CURRENT ROW` includes all peer rows (rows with the same ORDER BY values). A numeric `n PRECEDING` / `n FOLLOWING` bound requires exactly one ORDER BY key, of numeric type; anything else raises when the statement is prepared (see below). RANGE frames bounded only by `UNBOUNDED` / `CURRENT ROW` accept any number of keys of any type

## Usage Examples

### Basic Window Functions

```sql
-- Row numbering
SELECT name, ROW_NUMBER() OVER (ORDER BY salary DESC) as rank
FROM employees;

-- Partitioned ranking
SELECT name, department,
       RANK() OVER (PARTITION BY department ORDER BY salary DESC) as dept_rank
FROM employees;
```

### Frame Specifications

```sql
-- Running totals
SELECT date, amount,
       SUM(amount) OVER (ORDER BY date ROWS UNBOUNDED PRECEDING) as running_total
FROM transactions;

-- Moving averages
SELECT date, value,
       AVG(value) OVER (ORDER BY date ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING) as moving_avg
FROM measurements;

-- RANGE frame: value-based window (include all rows within 10 of current value)
SELECT date, price,
       SUM(price) OVER (ORDER BY price RANGE BETWEEN 10 PRECEDING AND 10 FOLLOWING) as nearby_sum
FROM products;
```

Frame offsets must be non-negative **integer** literals, in `RANGE` as well as
`ROWS`; anything else (a fraction, a parameter, an expression) raises
`Invalid window frame offset`.

A `RANGE` offset is arithmetic on the ORDER BY value: `n PRECEDING AND m
FOLLOWING` covers `[v - n, v + m]` under an ascending key and the mirror image
`[v - m, v + n]` under `DESC`, since "preceding" means earlier in the sort. The
frame is checked against its ORDER BY when the statement is prepared, as in
PostgreSQL and SQLite:

- zero ORDER BY keys, or more than one, raise `RANGE with offset
  PRECEDING/FOLLOWING requires exactly one ORDER BY key`;
- a temporal key (`DATE`, `DATETIME`, …) raises an error saying an interval
  offset is required, which is not supported yet;
- any other non-numeric key type (`TEXT`, `BLOB`, `BOOLEAN`, …) raises
  `RANGE with offset PRECEDING/FOLLOWING requires a numeric ORDER BY key`;
- a NULL-typed key (`order by null`) is accepted — every frame is the peer
  group, per the NULL rule below;
- an `ANY`-typed key is accepted at prepare time and checked per value when
  the frame is computed: a non-NULL value that is not a number (text,
  including a numeric-looking string, blob, boolean, JSON) raises the same
  "requires a numeric ORDER BY key" error. Ranking functions (`row_number`,
  `rank`, …) never compute a frame, so they do not trigger this check.

In `RANGE` mode, a row whose ORDER BY value is NULL has no position on the
numeric line, so its frame is its peer group — every other NULL-keyed row, and
nothing else. Symmetrically, NULL-keyed rows never fall inside a non-NULL row's
`[v - n, v + m]` interval, not even one that spans zero.

### DISTINCT in a windowed aggregate

`count(distinct x) over (…)`, and likewise `sum`, `avg`, `min` and `max`, reads each
value once per frame. Each frame counts its own values, so a value
counts again once its earlier copy has left a sliding frame. Two values are the same
when the grouped `count(distinct x)` says so: by the argument's declared type and
collation (`'a'` and `'A'` under NOCASE, the timespans `'PT1H'` and `'PT60M'`), blobs
by content. NULLs are skipped as without DISTINCT.

DISTINCT is accepted but has no effect on ranking, navigation and value functions
(`row_number`, `lag`, `first_value`, …).

### Navigation Functions

```sql
-- Access previous/next row values
SELECT date, amount,
       LAG(amount) OVER (ORDER BY date) as prev_amount,
       LEAD(amount) OVER (ORDER BY date) as next_amount
FROM transactions;

-- With offset and default value
SELECT date, amount,
       LAG(amount, 2, 0) OVER (ORDER BY date) as two_back
FROM transactions;

-- First and last values in frame
SELECT date, amount,
       FIRST_VALUE(amount) OVER (PARTITION BY month ORDER BY date) as first_in_month,
       LAST_VALUE(amount) OVER (PARTITION BY month ORDER BY date
           ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) as last_in_month
FROM transactions;
```

### Statistical Ranking

```sql
-- Percentile ranking and cumulative distribution
SELECT name, score,
       PERCENT_RANK() OVER (ORDER BY score) as pct_rank,
       CUME_DIST() OVER (ORDER BY score) as cume_dist,
       NTILE(4) OVER (ORDER BY score) as quartile
FROM test_results;
```

### NULL Handling

```sql
-- Explicit NULL ordering
SELECT name, score,
       RANK() OVER (ORDER BY score DESC NULLS LAST) as rank
FROM test_results;
```

## Performance Optimizations

### Window Specification Grouping

`groupWindowFunctionsBySpec` puts window functions with identical specifications under
one `WindowNode` — a single sort pass and shared partition processing per unique
specification. The grouping key is the raw AST spec fragments with source-location data
stripped, so two textually identical `over (…)` clauses share a node wherever they were
written. Matching a function to its output *column* is independent of the grouping: each
function's window attribute is recorded under its `AST.WindowFunctionExpr` identity as
its node is built, so same-named functions sharing one node still resolve to their own
columns.

Grouping also makes the streaming decision (below) a shared fate: `rule-monotonic-window`
recognizes streaming modes per function but tags the node only when *every* function on it
is recognized, so `ntile(2) over (order by b), row_number() over (order by b)` — one
specification, one node — runs the whole node on the buffered path. That costs nothing
relative to one node per function (the unrecognized function forced a sort and a
materialization either way); it does mean adding a function to an existing `over (…)` can
turn streaming off for the ones already there.

### The query's final ORDER BY

The query's own `order by` is always a `SortNode` above the projection that ends the window phase (`applyOrderBy` in `planner/building/select-modifiers.ts`), never below a `WindowNode`: a window sorts and partitions its input again, so an order given to it from below does not survive. A sort key may name a source column the select list lacks. The `WindowNode` passes its input columns through, and the key reads them from the row the projection is working on — see `docs/runtime.md` § "The one binding that does depend on a source-attr context". A streaming window that reads ahead (`lead`, frames with following rows) sets its own row context before each row it emits, so the key belongs to the emitted row.

### Efficient Execution

- **O(n) ranking pre-computation**: After sorting each partition, a single linear pass (`precomputeRankings`) records each row's peer group boundaries (used by RANGE frame bounds) and computes RANK, DENSE_RANK, PERCENT_RANK, and CUME_DIST for all rows at once. Per-row ranking lookups are then O(1).
- **Pre-evaluated ORDER BY values**: Sort keys are evaluated once and cached in `orderByValues`, reused for sorting, peer detection, and frame bounds — no re-evaluation of expressions.
- **Partitioned functions**: Buffer only current partition
- **Aggregates carried from row to row**: The buffered path keeps each aggregate's accumulator (and its DISTINCT set) from one row to the next. A frame equal to the previous row's repeats its value; one with the same start and a later end steps in only the new rows; any other frame is added up from its first row. So every frame that starts at `UNBOUNDED PRECEDING`, and every frame that is the whole partition, costs one pass over the partition. A frame whose start moves (`3 PRECEDING AND CURRENT ROW`, `CURRENT ROW AND UNBOUNDED FOLLOWING`) is still added up again for each row.
- **Aggregate arguments evaluated once per row**: An aggregate's argument is evaluated at most once for each row of the partition, however many frames read the row. A non-deterministic argument therefore has one value per row: `sum(random()) over ()` gives every row the same total.

### Streaming fast path over `MonotonicOn`

When the source already arrives in `[PARTITION BY..., ORDER BY[0]]` order — its
`physical.monotonicOn` covers the leading ORDER BY key and `physical.ordering`
shows the partition keys as an emit-order prefix — `rule-monotonic-window` tags
the `WindowNode` with a `streaming` config and the runtime switches from the
buffer/sort path to a one-pass emitter (`runStreaming` in `runtime/emit/window.ts`).

The streaming emitter:

- Walks the source in source order, emitting in source order.
- Maintains `O(P)` per-partition state where `P` is the open partition (only one
  partition is alive at a time since input is partition-sorted), with sub-state
  per function: ranking counters, LAG ring buffers, LEAD read-ahead queues,
  FIRST_VALUE caches, and running-aggregate accumulators with peer-group
  buffering for RANGE-mode frames.
- Skips the sort entirely — `O(N log N)` per partition saved.
- Skips materialization — `O(N)` memory saved.
- Preserves the source's `ordering` *and* `monotonicOn` on the `WindowNode`'s
  output so downstream rules (`monotonic-limit-pushdown`,
  `monotonic-merge-join`, `monotonic-range-access`) compose cleanly above
  streaming windows.

#### What the `WindowNode` advertises as its emit order

`ordering` is the exact emit order (a list of `{ column, desc }`); `monotonicOn`
is the stronger per-attribute claim. `WindowNode.computePhysical` derives both
from one four-case split, because a consumer that trusts either one and gets a
stream in a different order silently returns wrong rows — a merge join above a
`desc`-ordered window used to stop matching after its first row.

| Case | What the emitter yields | `ordering` | `monotonicOn` |
| --- | --- | --- | --- |
| `streaming` config set | source order, row pass-through (`runStreaming`) | source's | source's |
| buffered, no PARTITION BY, no ORDER BY | source order (`sortRows` returns rows unchanged) | source's | source's |
| buffered, no PARTITION BY, ORDER BY present | sorted by the window's ORDER BY (`sortRows`) | derived from the window ORDER BY keys, via `extractOrderingFromSortKeys` — `undefined` if any key is not a plain column reference | leading key only |
| buffered, PARTITION BY present | partitions in first-seen order, sorted within each (`groupByPartitions` → `processPartition`) | none | none |

Column indices are positions in the *source* row, which are also their positions
in the window's output row: the window only appends columns.

Neither claim records where NULLs go; both mean the default, NULLs first. So a
window ORDER BY key with NULLS LAST yields no `ordering`, a NULLS LAST leading key
yields no `monotonicOn`, and `rule-monotonic-window` never streams a window that
asks for NULLS LAST, since no source can advertise that order
([OPT-063](invariants.md#opt-063--an-ordering-claim-means-nulls-first-a-nulls-last-key-has-none)).

**Recognized functions** (the rule fires only when *all* functions in a single
WindowNode are individually recognized):

| Function class | Recognized | Notes |
| --- | --- | --- |
| `ROW_NUMBER`, `RANK`, `DENSE_RANK` | yes | per-partition counter + last-key |
| `LAG`, `LEAD` | yes | offset must be a non-negative integer literal |
| `FIRST_VALUE`, `LAST_VALUE` | yes | LAST_VALUE only under default frame; both also stream under sliding frames (see below) |
| Running `SUM`, `COUNT`, `AVG`, `MIN`, `MAX` | yes | default frame (`UNBOUNDED PRECEDING TO CURRENT ROW`, ROWS or RANGE) |
| Sliding `SUM`, `COUNT`, `AVG`, `MIN`, `MAX`, `FIRST_VALUE`, `LAST_VALUE` | yes | `ROWS BETWEEN n PRECEDING AND m FOLLOWING`, or `RANGE BETWEEN n PRECEDING AND m FOLLOWING` over a single numeric ORDER BY key. `n` and `m` must be non-negative **integer** literals in both modes — that is the whole set of offsets Quereus accepts anywhere (a fractional RANGE offset raises `Invalid window frame offset`) |
| One-sided sliding (`n PRECEDING AND CURRENT ROW`, `CURRENT ROW AND m FOLLOWING`, `CURRENT ROW AND CURRENT ROW`) | yes | `CURRENT ROW` is the offset-zero case of the bound it replaces, so these run the same sliding state machine. The start-only spellings (`ROWS n PRECEDING`, `RANGE n PRECEDING`, `ROWS CURRENT ROW`) mean `... AND CURRENT ROW` and stream too |
| `NTILE`, `PERCENT_RANK`, `CUME_DIST` | no | need partition size up-front |
| Unbounded-on-one-side sliding (`UNBOUNDED PRECEDING AND m FOLLOWING`, `n PRECEDING AND UNBOUNDED FOLLOWING`) | no | future work — no bounded buffer |
| Any call with `DISTINCT` | no | future work; the buffered path computes it (see *DISTINCT in a windowed aggregate*) |

**Bail conditions** (any one drops to the buffered path):

- Any ORDER BY key asks for NULLS LAST (see above: no source advertises it).
- The leading ORDER BY key is not a trivial column reference, or doesn't match
  source's `monotonicOn` direction.
- Source's `physical.ordering` doesn't cover the full ORDER BY key set.
- PARTITION BY columns aren't an emit-order prefix of the source ordering. In
  practice this rules out *every* partitioned window today: a table access
  advertises `monotonicOn` for its leading unbound index column only, so on an
  index `(g, k)` the advertisement names `g` and the leading-ORDER-BY-key check
  fails for `partition by g order by k`. Widening that advertisement is what
  would unlock partitioned streaming windows.
- Any partition-by expression is non-trivial (not a column reference).
- Any function falls outside the recognized set.
- Frame is anything other than the default (or the explicit equivalent
  `UNBOUNDED PRECEDING TO CURRENT ROW`), or a supported sliding shape (see
  the table above). Note that `UNBOUNDED PRECEDING AND CURRENT ROW` keeps
  routing to the cheaper running-accumulator path, not to the sliding buffer.
- Frame carries an exclusion other than `NO OTHERS` (not currently parseable
  either — see *Future Enhancements*).
- For RANGE-mode sliding frames: more than one ORDER BY key, or a single key
  whose declared logical type is not numeric. A non-zero offset over such a key
  never gets this far — the builder rejects it (see *Frame Specifications*) —
  so two cases remain. An `ANY` key is checked per value only by the buffered
  walk, which raises on a non-numeric value where the streaming scan would
  coerce it. And the offset-zero shapes (`CURRENT ROW AND CURRENT ROW` and its
  one-sided kin) are legal peer-group frames over any key, but the streaming
  scan finds peers in `Number` space on the first key alone, which would merge
  peer groups the buffered walk keeps apart.
- A frame offset that is not a non-negative *integer* literal. The buffered
  frame walk raises `Invalid window frame offset` for those, so recognizing a
  wider set here would make the query's success depend on the chosen plan.

**Both paths must return the same rows.** A shape the rule recognizes runs a
different piece of code from the same shape with the rule disabled, so any
divergence is a bug in one of them, not a licensed difference. Two rules of
thumb keep them aligned: never recognize an offset the buffered walk rejects
(above), and treat a NULL ORDER BY key as *outside* every finite interval —
`NULL` is not zero, on either path. `test/plan/window-one-sided-frames.spec.ts`
runs every case on both shapes and deep-compares.

### Sliding-frame state machine

Under a sliding frame, `runStreaming` keeps a per-function `slidingBuffer` of
`{argVal, orderByVal0}` for rows currently in scope plus a list of pending
entries awaiting finalization. Each pending entry's slot is filled as soon as
its right edge has been seen. `rule-monotonic-window` normalizes every
recognized frame to a `(preceding, following)` offset pair before it gets here,
so a one-sided frame is simply that pair with a zero on one side — the state
machine below has no separate case for it.

- **ROWS** — entries finalize when row `j + following` arrives. An aggregate
  whose schema declares an `inverse` (SUM/COUNT/AVG) keeps one accumulator —
  the grouped aggregate's own (see *Aggregates as window functions* below) —
  stepping each arriving row in and inverting each departing row out, so
  SUM's exact-integer part slides without rounding. MIN/MAX (no inverse) and
  FIRST_VALUE/LAST_VALUE recompute from the live buffer slice — MIN/MAX by
  folding the slice through the *bound* schema's own `initial`/`step`/`final`,
  so they cannot rank differently from the buffered emitter.
  Memory is `O(preceding + following + 1)` per function per partition.
- **RANGE** — entries finalize when a later arrival's value strictly exceeds
  `v_j + following` (right edge has passed). Frame values are computed by
  scanning the buffer for rows with `v ∈ [v_j - preceding, v_j + following]`
  (finite `v_j`) or the contiguous non-finite peer span (NULL / non-numeric
  `v_j`), and folding every aggregate over that slice through the schema's
  `initial`/`step`/`final` — an empty slice finalizes the fresh accumulator
  (`0` for COUNT, NULL otherwise). Buffer is trimmed front-of-line as old rows fall out of every
  remaining pending entry's frame.

At partition close, all remaining pending entries are flushed with their
right edges clamped to the last row.

The rule id `monotonic-window` can be disabled via `tuning.disabledRules`. See
[Monotonic streaming-window recognition](./optimizer-streaming.md#monotonic-streaming-window-recognition).

## Testing

Window functions are comprehensively tested through SQL Logic Tests (`test/logic/07.5-window.sqllogic`):

- Basic functionality (ROW_NUMBER, RANK, DENSE_RANK)
- Partitioning with multiple expressions
- Complex ORDER BY with ASC/DESC and NULLS FIRST/LAST
- Frame specifications (ROWS BETWEEN, UNBOUNDED PRECEDING/FOLLOWING)
- Aggregate functions with window frames
- NULL handling and edge cases
- DISTINCT aggregates (whole-partition, running, sliding and empty frames; collation,
  timespan and blob arguments)
- Multiple window functions in single query
- Collation-aware PARTITION BY (NOCASE grouping)
- Collation-aware ranking (DENSE_RANK / RANK with NOCASE ORDER BY)
- NULL PARTITION BY grouping (SQL standard: NULLs group together)
- Navigation functions (LAG, LEAD with offset/default, FIRST_VALUE, LAST_VALUE)
- Statistical ranking (PERCENT_RANK, CUME_DIST with ties)
- NTILE bucket distribution
- RANGE BETWEEN value-based frames (CURRENT ROW peers, N PRECEDING/FOLLOWING),
  and rejection of a RANGE offset over a non-numeric, temporal, ANY-with-text,
  multi-key or missing ORDER BY
- Window functions in a GROUPED query (window over the groups, HAVING interaction,
  plan-time rejection of an ungrouped column in the window specification)
- The final ORDER BY on a column the select list lacks (LIMIT, DISTINCT, PARTITION BY,
  a window that reads ahead)
- `*` alongside a window column (position, duplicate-name disambiguation) — column
  names and order in `test/plan/grouped-projection-shape.spec.ts`

## Extensibility

New window functions can be added through the function registry system. A
registration is a single schema object (`WindowFunctionSchema`):

```typescript
registerWindowFunction({
    name: 'NEW_FUNC',
    argCount: 1,              // or 'variadic'
    returnType: { /* ScalarType */ },  // fallback type
    requiresOrderBy: false,
    kind: 'aggregate',       // 'ranking' | 'aggregate' | 'value' | 'navigation'
    initial: () => null,     // fresh accumulator; absent ⇒ null
    step: (state, value) => { /* update state */ },
    final: (state, rowCount) => { /* return result; must not change state, nor return
                                     anything a later step changes: it runs once per
                                     distinct frame, between steps */ },
    inverse: (state, value) => { /* remove one earlier step(…, value) */ }  // optional
});
```

**Aggregates as window functions.** `COUNT`, `SUM` and `AVG` are not written as
window functions at all: `registerAggregateAsWindowFunction`
(`func/builtins/builtin-window-functions.ts`) derives each from its grouped
aggregate's schema — its `stepFunction`, `finalizeFunction`, `initialValue`,
`returnType`, `validateArgTypes` and any `bindArgs`. So `sum(x) over (…)` returns
NUMERIC exactly as grouped `sum(x)` does (a `bigint` past 2^53, not a rounded
float), rejects the same argument types at prepare time and the same values at run
time, and avg divides the same exact total. The `inverse` is the
retraction the aggregate algebra defines, `merge(state, negate(step(initial,
value)))`, present when the aggregate declares both `merge` and `negate`; for
SUM the exact-integer part retracts exactly and the floating-point part in
float — so a slid ROWS frame over REAL values can differ from a fresh fold,
by more than rounding under cancellation (see the NOTE on
`aggregateWindowParts`). `test/window-aggregate-equivalence.spec.ts` checks every such registry
entry, on every execution shape, with and without DISTINCT, against the grouped
aggregate over the same frame, storage class included. A new aggregate meant to work with `OVER`
should be registered through the same adapter rather than given its own
`step`/`final` copy.

**Return-type inference.** Pass-through functions whose result is the argument
value verbatim (`MIN`, `MAX`, `FIRST_VALUE`, `LAST_VALUE`, `LAG`, `LEAD`) supply
an optional `inferReturnType(argTypes) => ScalarType` that derives the result
type from `argTypes[0]` (the value expression) rather than the fixed
`returnType`. For `LAG`/`LEAD` the offset and default arguments do not widen the
result. When no argument types are available the planner falls back to the
declared `returnType`.

**Comparison context.** A function whose result depends on how values *compare*
(`MIN`, `MAX`) also supplies `bindArgs(args) => { step?, final?, inverse? }`. The
emitter calls it once per call site — never per row — with each argument's
declared logical type and resolved collation, and runs the returned closures in
place of the declared ones (`bindWindowSchema`, `schema/window-function.ts`); an
omitted field keeps the declared default, except that a binding which replaces
`step` without its own `inverse` drops the declared inverse (the sliding path
then refolds, which is always correct). Route the comparison through
`createSemanticValueComparator` (`util/comparison.ts`) so the window ranks
exactly as the matching aggregate and `order by` do — see `docs/types.md`,
"Semantic ordering". Resolving a type or a collation inside `step` instead is a
bug: `step` runs per row.

## Future Enhancements

**Advanced Features:**
- Named window specifications (WINDOW clause)
- Custom frame exclusion options

The window function implementation provides a solid foundation for advanced SQL analytics while maintaining the architectural principles of the Titan runtime system. 
