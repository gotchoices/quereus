description: When a query reads a whole table and finds it holds a thousand rows or fewer, the engine throws that count away and keeps guessing one thousand — so a join to a small or empty table is planned as a join to a thousand-row table, and the other side of the join gets read from end to end. Keep the exact count instead.
architecture: docs/progressive-optimizer.md#34-when-an-observation-is-recorded-and-when-it-shifts-plans
files:
  - packages/quereus/src/core/database-cardinality-feedback.ts   # `record()` ~l.348: `if (Math.max(before, rows) <= policy.minRows) return;` — the one line to remove, plus its doc comment
  - packages/quereus/src/planner/optimizer-tuning.ts   # `cardinalityFeedback.minRows` (~l.257 doc, ~l.366 default 1000) — the knob's documented meaning narrows to floors and rows-per-key
  - packages/quereus/src/runtime/cardinality-observations.ts   # `recordFloor` (~l.70) is the sink-side copy of the gate; it applies to FLOORS only and stays as it is
  - packages/quereus/src/planner/stats/table-cardinality.ts   # `plannedRowCount` already relays a real 0; `costedRows` in planner/util/row-estimates.ts floors a 0 at one row for costing
  - packages/quereus/test/optimizer/cardinality-feedback.spec.ts   # l.83 `records past the floor and shifts only on a 10x move from the baseline` pins the gate and must change; `describe('precedence')` is the home for the new plan test
  - docs/progressive-optimizer.md   # §3.4 record policy, and the Determinism bullet (~l.185) which scopes history-dependence to tables larger than minRows
repro: verified
----

# What happens

`CardinalityFeedbackManager.record` is offered the exact size of every table a query enumerated in full. It drops the observation when neither the observed count nor the count planning would have used exceeds `cardinalityFeedback.minRows` (1,000):

```ts
const before = this.plannedBefore(table, existing);
if (Math.max(before, rows) <= policy.minRows) return;
```

A table with no statistics plans at `defaultRowEstimate` (1,000), so `before` is 1,000 for every unmeasured table, and any observed count at or below 1,000 — **0 included** — is discarded. Reading a table and finding it empty teaches the planner nothing.

The stated reason (docs/progressive-optimizer.md §3.4) is that "below that size every plan finishes fast, so a tiny table keeps the numbers it plans with today". That premise holds for a plan that only reads the small table. It fails for a join: the small table's size is a multiplier for every estimate above it, and getting it wrong by 200× makes the planner read the *other*, large table whole.

## Measured (current tree, memory module, which reports no table sizes)

```sql
create table Boundary (entity_id integer primary key);
create table CutLimit (entity_id integer primary key);
create table Entity (id integer primary key, component_id integer);
-- Entity: 1501 rows; Boundary and CutLimit: none

select count(*) from Entity;     -- Entity's exact size is recorded (1501 > 1000)
select * from Boundary;          -- records nothing
select * from CutLimit;          -- records nothing

select B.entity_id, E.component_id
from Boundary B
  join CutLimit F on F.entity_id = B.entity_id
  join Entity E on E.id = B.entity_id;
```

The join returns no rows and reads 1,501 `Entity` rows (`select operation, count(*) from row_trace(?) group by operation` shows one `IndexScan(Entity)` per row). `select * from cardinality_feedback()` after the three reads holds one entry, `Entity`. The plan prices `Boundary` and `CutLimit` at 1,000 each, so the inner join is estimated at 100,000 rows and `rule-join-physical-selection` picks a merge join over a full `Entity` scan (logged: `nl=15110000, hash=41200.8, merge=30450.3, index-nl=180000` for `100000 x 1501` rows).

With the gate removed — the two empty tables recorded at 0 — the same statement plans as a nested loop with `INDEX SEEK Entity` and reads **0** `Entity` rows.

### Blast radius, measured

The gate's second stated purpose is keeping the SQL logic test corpus (largest generated table: 200 rows) from changing plans. Measured rather than assumed: with the line disabled, `yarn workspace @quereus/quereus run test` reported **4664 passing, 1 failing** — the one failure being `cardinality-feedback.spec.ts:88`, the first assertion of the test that pins this very gate (`overlay.record(t, 1000)` then expecting no entry). No golden plan, sqllogic or optimizer test moved.

### Small but non-empty is the same bug

With exact sizes of 5, 3 and 1,506 supplied, the join still reads all 1,506 `Entity` rows — the planner now knows the sizes but `rule-monotonic-merge-join` takes the join before `rule-join-physical-selection` can price a per-row seek. That half is a separate ticket (`monotonic-merge-join-prices-a-per-row-seek`, which has this one as its prereq); recording the counts is what makes it reachable.

# The change

Remove the `minRows` gate from `record()` — an exact count from a complete read is kept whatever its size — and leave the other two gates alone:

- **Floors** (`recordAtLeast`) keep `rows <= before || rows <= policy.minRows`. A floor is not a size; the gate is what stops a partial read of an unmeasured table from making it look smaller than the default it plans at, and the sink (`CardinalityObservations.recordFloor`) drops such floors before they reach the overlay. Unchanged.
- **Rows per key** (`recordRowsPerKey`) keeps `before <= policy.minRows`. Unchanged — but note the consequence: because the table's *size* gate now opens for small tables too, a small table can start learning rows per key where it could not before. That is consistent (the gate asks whether the table is worth learning about, and the answer is now yes for any table whose size is known) but it is a second behaviour change riding on this one, so say so in the doc.
- **Shifts** are unchanged: `shiftIfMoved` has no size gate of its own, so recording a 0 against a baseline of 1,000 is a shift (`spread(0, 1000) = 1001`) and re-plans cached statements that read the table, which is the intended behaviour. `checkReportedSizeShift`'s own `Math.max(now, rows) > minRows` guard is about module-reported sizes and is out of scope.

`plannedRowCount` already relays a real 0 unchanged, and the sites that turn a count into a cost already floor a measured 0 at one row (`costedRows`, `planner/util/row-estimates.ts`), so no reader needs changing.

## Two tripwires to record at the site, not chase

- **Overlay pressure.** Every small table a query scans now takes one of the overlay's `maxTables` (512) slots, least-recently-used evicted — so a schema with hundreds of small tables could evict a large table's entry, which is the valuable one. There is already a `NOTE:` in `record()` about exactly-module-sized tables taking slots; extend that thought rather than adding a second note, and state the revisit condition (if `maxTables` pressure is ever measured, prefer keeping large tables' entries).
- **Staleness.** A table observed empty, then written to without another complete read, keeps planning at 0 until a complete read, a schema swap, or auto-analyze (`auto_analyze` defaults on, `auto_analyze_min_mutations` 500) replaces the schema object and silences the entry. So the exposure is bounded to fewer than 500 mutations, in the row range where costing already floors a 0 at one row. This is the same staleness the overlay already accepts for larger tables (§3.2); the ticket widens it, it does not introduce it.

# Scope notes

- Do not change `minRows`' default or remove the knob — it still governs floors and rows per key.
- Do not touch the emitter or any join rule; the other two tickets own those.
- Do not add a new tuning knob for "record small counts". The gate either serves the record policy or it does not, and the measurement above says it does not.

# TODO

- Remove the `minRows` gate from `record()` in `packages/quereus/src/core/database-cardinality-feedback.ts` and rewrite its doc comment: the record rule for an exact count is now "ignored under a superseded schema, otherwise recorded".
- Extend the existing `NOTE:` in `record()` with the overlay-pressure tripwire above; add the staleness sentence where the doc comment explains what an entry means.
- Narrow the `cardinalityFeedback.minRows` doc comment in `packages/quereus/src/planner/optimizer-tuning.ts` to the two gates it still governs (floors, rows per key).
- Update `docs/progressive-optimizer.md` §3.4: the count bullet, the sentence about the SQL logic corpus (replace it with the measured result above), and the knock-on for rows per key. Update the Determinism bullet (~l.185), which currently says plan history-dependence happens "in practice only through a table larger than `minRows`".
- Check whether `packages/quereus/src/runtime/cardinality-observations.ts`'s `recordFloor` doc comment still reads correctly now that only floors are gated (it already says "a floor at or below it can never be recorded", which stays true).
- Rewrite the first arm of `records past the floor and shifts only on a 10x move from the baseline` (`packages/quereus/test/optimizer/cardinality-feedback.spec.ts`, l.83): `overlay.record(t, 1000)` now records 1,000 and the baseline arithmetic that follows must be re-derived from there. Keep the test's purpose — the shift rule — and let it pin the new record rule in the same arm.
- Add one test in that file's `describe('precedence')` block, in the style of `an observed size reaches the plan: the join flips from hash to a primary-key seek`: a large table and an empty one joined on their primary keys, asserting the plan shape (`getPlanShape().nodeTypes`) holds `IndexScan` and no `IndexSeek` before the empty table is scanned, and `IndexSeek` after. Assert the plan, not just rows read — the sibling ticket `merge-join-streams-its-right-input` makes the row count 0 either way, so a rows-read assertion would stop discriminating once it lands.
- Run `yarn workspace @quereus/quereus run test` and `yarn workspace @quereus/quereus run lint`. Any further test that moves is a plan change to inspect, not to paper over: say in the handoff which plans changed and why each is better or neutral.
