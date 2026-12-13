description: A query that keeps only the rows whose id appears in a list built at run time reads whole tables, where the same query with the ids written out literally reads only the few matching rows. Two independent planner mistakes cause it, and both need fixing.
architecture: docs/optimizer-rules.md
files:
  - packages/quereus/src/planner/nodes/key-set-semi-join-node.ts   # `seekPreservesTargetOrder` — the index-name comparison at l.76; `estimatedRows` / `computePhysical`
  - packages/quereus/src/vtab/index-descriptor.ts                  # `IndexDescriptor` — the home for the new "do these two descriptors impose the same order" helper
  - packages/quereus/src/planner/util/key-utils.ts                 # `analyzeJoinKeyCoverage` — the semi/anti branch at ~l.400 that returns no proven cap
  - packages/quereus/src/planner/nodes/join-utils.ts               # `estimateJoinRows` (the `semi` heuristic), `joinPhysicalRows` (unchanged)
  - packages/quereus/src/planner/rules/access/rule-key-set-seek.ts # the merge-arm gate at ~l.592 that reads the predicate (no edit expected)
  - packages/quereus/test/optimizer/key-set-seek.spec.ts           # `seekPreservesTargetOrder` describe (~l.640); compound-shape describe (~l.572)
  - packages/quereus/test/optimizer/join-row-estimates.spec.ts     # unit home for the semi-join cap
  - packages/quereus/test/vtab/_counting-memory-module.ts          # `rowCounts` — how the reproduction below measures rows read
  - docs/optimizer-rules.md                                        # `ruleKeySetSeek` (~l.40) — "the seek index IS the walk index"
  - docs/optimizer.md                                              # ~l.119 — same claim, user-facing phrasing
  - docs/optimizer-joins.md                                        # ~l.151 — same claim on the merge semi arm
  - docs/optimizer-fd.md                                           # ~l.204 — same claim in the KeySetSemiJoinNode property table
  - docs/optimizer-costing.md                                      # ~l.259 — "no key coverage, full outer, semi/anti" falls back to the heuristic
difficulty: medium
repro: verified — both causes reproduced in this repo on memory-backed tables, and both candidate fixes measured as throwaway edits (since reverted; the tree is clean)
----
Filed from the SiteCAD board (SiteCAD ticket `quereus-a-semi-join-on-a-key-from-a-short-list-reads-the-whole-table`). SiteCAD waits on a release carrying **both** arms below, then writes the list's type (`cast(value as integer)`) at about 215 call sites.

# What a user sees

One template row and N copies joined to it:

```sql
select e.id as id, t.name as template
  from Entity e join Instance i on i.entity_id = e.id join Entity t on t.id = i.prototype_id join Solid s on s.entity_id = t.id
 where e.id in (select cast(value as integer) from json_each('[150,151,152]'))
   and t.name in (select cast(value as text) from json_each('["Template"]'))
 order by e.id
```

Three rows come back. Written as `where e.id in (150, 151, 152)` the engine reads six `Entity` rows, three `Instance` rows and one `Solid` row. Written as the `json_each` list above it reads **304 `Entity` rows and 300 `Instance` rows** — every row of both tables — and gets slower in proportion to the table, not to the list.

## Measured in this repo

With 300 copies in `Entity`/`Instance`, memory-backed tables through `CountingMemoryModule`, after `analyze`:

| | Entity rows read | Instance rows read | Solid rows read |
|---|---|---|---|
| today | 304 | 300 | 1 |
| with arm 2 applied | 6 | 3 | 1 |

The single-table form, `select e.id from Entity e where e.id in (select cast(value as integer) from json_each('[150,151,152]'))`, already reads only 3 rows here — see arm 1 on why that case is fine on the shipped modules and broken on a module that names its access plans per plan.

The reproduction, as a throwaway spec (it is **not** to be landed — see *Tests* for what is):

```ts
// packages/quereus/test/scratch-repro.spec.ts, run with:
//   node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js packages/quereus/test/scratch-repro.spec.ts
import { Database } from '../src/core/database.js';
import { CountingMemoryModule } from './vtab/_counting-memory-module.js';

describe('scratch repro', () => {
	it('counts rows read', async () => {
		const db = new Database();
		const mod = new CountingMemoryModule();
		db.registerModule('countmem', mod);
		await db.exec('create table Entity (id integer primary key, name text) using countmem()');
		await db.exec('create table Instance (id integer primary key, entity_id integer, prototype_id integer) using countmem()');
		await db.exec('create table Solid (id integer primary key, entity_id integer) using countmem()');
		await db.exec('create index idx_inst_entity on Instance(entity_id)');
		await db.exec('create index idx_solid_entity on Solid(entity_id)');
		await db.exec('create index idx_entity_name on Entity(name)');
		// Entity 1 is the template, with one Solid. Entities 150.. are copies, each
		// with one Instance pointing at the template.
		await db.exec(`insert into Entity values (1, 'Template')`);
		await db.exec(`insert into Solid values (1, 1)`);
		for (let i = 0; i < 300; i++) {
			await db.exec(`insert into Entity values (${150 + i}, 'Copy${i}')`);
			await db.exec(`insert into Instance values (${150 + i}, ${150 + i}, 1)`);
		}
		await db.exec('analyze');
		mod.rowCounts.clear();

		const sql = `select e.id as id, t.name as template
  from Entity e join Instance i on i.entity_id = e.id join Entity t on t.id = i.prototype_id join Solid s on s.entity_id = t.id
 where e.id in (select cast(value as integer) from json_each('[150,151,152]'))
   and t.name in (select cast(value as text) from json_each('["Template"]'))
 order by e.id`;
		const rows: unknown[] = [];
		for await (const r of db.eval(sql)) rows.push(r);
		console.log('RESULT ROWS', JSON.stringify(rows));
		console.log('ROWS READ', JSON.stringify([...mod.rowCounts]));
		await db.close();
	});
});
```

# Arm 1 — the order check compares index names, and a per-plan name never matches

`seekPreservesTargetOrder` (`key-set-semi-join-node.ts`) decides whether a key-set multi-seek emits rows in the target leaf's own walk order. It is the merge anchor's gate in `rule-key-set-seek`: when it is false the rule logs `decline: merge join propagates the probe order and the seek cannot reproduce it` and the whole rewrite is abandoned, so the target table is walked end to end.

Its load-bearing clause (l.76) is a **name** comparison:

```ts
if (walk.index.name !== pushdown.accessPath.index.name) return false;
```

That is the wrong test, by the project's own rule. `IndexDescriptor`'s doc comment already says so: *"`name` is the module's own name for the index and is what appears in `idxStr`; it may be a per-plan alias that resolves to nothing in the table schema. `role` is therefore authoritative, not the name: a descriptor with `role: 'primary'` IS the table's primary key however it is named."*

A module that names each access plan uniquely — so that two plans over one index in one statement (one ascending, one descending) do not overwrite each other in its plan registry — therefore fails this clause on **every** seek it offers. The walk is `INDEX SCAN Entity USING primary` (descriptor `_primary_`); the module's answer to the seek probe is `_primary_4`, with `role: 'primary'` and the primary key's columns. Same index, same order, different spelling. Secondary indexes fail the same way (`_column_<c>_<n>` against `_column_<c>_<m>`).

Both shipped modules name the seek plan and the ordering walk with the same `index.name`, which is why nothing in this repo's suite catches it and why the single-table form above already seeks here.

## What to change

Replace the name comparison with a test on what the two descriptors *describe*. The order argument the predicate exists to make needs exactly one fact: **the seek index imposes the same single-column order as the walk index**. Put the test next to the type it reasons about, in `vtab/index-descriptor.ts`, so the next consumer that needs "are these the same index" reaches for it instead of `.name`:

```ts
/**
 * True when a walk of `seek` emits in the same order as a walk of `walk` — the
 * question an emission-order consumer actually has, which `name` does not answer:
 * a module may name each access plan uniquely, so one index arrives under several
 * spellings in one statement.
 */
export function imposesSameOrder(walk: IndexDescriptor, seek: IndexDescriptor): boolean
```

with three arms, in order:

- same `name` — today's answer, kept so every currently-accepted plan stays accepted unchanged;
- both `role: 'primary'` — the documented authority above: both descriptors are the table's primary key;
- both single-column, and their one key column agrees on `columnIndex`, on `desc` (normalize `undefined` to `false`), and on collation (`normalizeCollationName`, `util/comparison.ts`, treating `undefined` as BINARY).

Collation has to be in the third arm: `PhysicalProperties.ordering` is collation-blind (`{column, desc}` only), so two indexes on the same column under different collations emit in different orders while advertising the same `ordering`, and the claim the node makes from this predicate would be wrong.

Nothing else in `seekPreservesTargetOrder` changes. In particular keep both existing checks after it — the pushdown index must have exactly one key column, and the leaf's advertised `providesOrdering` must match that key column's index and direction. Those are what keep a composite index, a reversed walk (`order by pk desc` over an ascending key, whose `providesOrdering` flips while `keyColumns[0].desc` does not) and a leaf advertising something other than its key order out. With them in place the new second arm cannot be abused by a module whose descriptor misdescribes a composite primary key: a 2-column walk advertises a 2-entry ordering and fails the length check.

## Measured

Against a synthetic pushdown whose descriptor is renamed `_primary_4` (the pattern the spec's other `seekPreservesTargetOrder` cases already use), the predicate returns `false` today and `true` with the three arms above, while `v in (select …)` — seeking `idx_v` under a `_primary_` walk — still returns `false`.

# Arm 2 — a semi join over a unique key is estimated at half the probed table

`estimateJoinRows(leftRows, rightRows, 'semi')` returns `max(1, floor(leftRows × 0.5))`, whatever the key side holds. A 3-element key list against a 301-row `Entity` is therefore estimated at **150 rows**, and every join above it is planned for 150 rows: a hash join over a full `INDEX SCAN Instance`, another over a full `INDEX SCAN Entity`. With the ids written out literally the module reports the member count, the estimate is 3, and each later join is an index seek.

The number reaches the joins above through `KeySetSemiJoinNode.computePhysical` (which calls `estimateJoinRows` directly) and, when the rewrite does not fire, through `BloomJoinNode` / `MergeJoinNode` / `JoinNode` `computePhysical` → `joinPhysicalRows`, which falls back to the same heuristic because `analyzeJoinKeyCoverage` returns `estimatedRows: undefined` for semi and anti.

There is a cap to prove here, and `analyzeJoinKeyCoverage` is where proven caps live — its own doc says it *"only produces a number in the cases where it can prove a cap"*. For a semi join whose **probe-side join column is unique** (`isUnique(equiPairs.map(p => p.left), leftRel)`, the same read the inner/cross arms already do), each surviving row carries a distinct key value and each distinct key value must appear in the key side, so the output is bounded by the key side's row count. Duplicate and NULL keys only shrink it further, so `rightRows` is a sound bound.

## What to change

In `analyzeJoinKeyCoverage`'s `semi`/`anti` branch:

- report `leftKeyCovered` honestly instead of the hardcoded `false` it returns today (nothing outside `key-utils.ts` reads either flag — checked — so this is a field that should simply stop lying);
- for `semi` only, and only when the probe column is unique and both row counts are numbers, return `estimatedRows: Math.min(Math.floor(rightRows), estimateJoinRows(leftRows, rightRows, 'semi'))`.

Clamping the existing heuristic rather than replacing it keeps the estimate monotone against today's: it can only go down, never up. Call `estimateJoinRows` for the heuristic rather than restating `max(1, floor(left × 0.5))` — importing `nodes/join-utils.js` into `util/key-utils.ts` introduces no cycle (`join-utils` imports only `util/fd-utils` from `util/`).

`anti` keeps `estimatedRows: undefined`: an anti join emits the rows *not* found in the key side, which the key side's size does not bound at all.

A key side measured at 0 rows (an analyzed empty table) yields a cap of 0. That is deliberate and matches the file's stated invariant — `undefined` is the only spelling of unknown, and a numeric 0 is a measurement. A never-analyzed table reports `undefined` (verified: its scan's physical `estimatedRows` is `undefined`, not 0), so the clamp simply does not apply there.

`KeySetSemiJoinNode` must route both of its estimates — the logical `estimatedRows` getter and the `computePhysical` stamp — through the same analysis instead of calling `estimateJoinRows` itself, so the node and the joins it replaces cannot disagree:

```ts
private semiRows(targetPhysical, keyPhysical, targetRows, keyRows): number | undefined {
	const pairs = [{
		left: this.target.getAttributeIndex().get(this.targetAttrId) ?? -1,
		right: this.keySource.getAttributeIndex().get(this.keyAttrId) ?? -1,
	}];
	const coverage = analyzeJoinKeyCoverage(
		'semi', targetPhysical, keyPhysical,
		this.target.getType(), this.keySource.getType(),
		pairs, targetRows, keyRows,
		this.target.getAttributes().length,
	);
	return joinPhysicalRows('semi', coverage.estimatedRows, targetRows, keyRows);
}
```

`joinPhysicalRows` itself needs no change: it returns a proven cap unchanged and only falls back to the heuristic when there is none.

Leave `estimateJoinRows`'s own `semi` arm alone — it has no key information and backs the logical getters and `relativeRows` (`planner/util/relative-rows.ts`), which deliberately does not re-derive coverage for its relative comparison. Verified: the measured improvement below came with `relativeRows` still on the unclamped heuristic.

## Measured

With this arm applied as a throwaway (uniqueness-gated, routed through `analyzeJoinKeyCoverage` exactly as above), the reproduction drops from Entity 304 / Instance 300 to **Entity 6 / Instance 3**, and the plan changes from two hash joins over full index scans to nested-loop index seeks on `Instance` (`idx_inst_entity`), `Entity` (primary) and `Solid`. The full suite was green with it in place: `yarn test` → **10137 passing, 23 pending, 0 failing**, no plan-golden churn.

# Deliberately not in scope

`json_each`'s `value` column is typed `ANY`, and `rule-key-set-seek` refuses to seek an `INTEGER` key column with an `ANY` key list (`decline: INTEGER and ANY do not share a seek key space`, ~l.353). That refusal is sound and stays: text compares equal to a number by value in this engine, so a seek with a raw text key could miss a row the probe cannot resurrect. SiteCAD will cast its lists. Whether the engine should instead convert each key of an `ANY` list the way `=` compares — so a plain `select value from json_each(?)` seeks and SiteCAD drops its cast step — is a product call filed separately as `tickets/blocked/any-typed-key-list-does-not-seek`. Do not pre-empt it here.

Also out of scope, noted so nobody chases it: the key source's row estimate stays advisory. `json_each('[150,151,152]')` is const-folded into a `TableLiteralNode` whose `rowCount` is the pre-fold estimate the table-valued function gave (10), not the 3 rows materialization will actually produce — the materialization is deferred to run time, so no better number exists at plan time. Arm 2 therefore bounds the semi join at 10 rather than 3 in this shape, which is enough to move every join above it to a seek.

# Tests

Three, no more. Each is the reproduction of one arm at the layer where it goes wrong.

- **Arm 1** — one case in the existing `seekPreservesTargetOrder` describe of `test/optimizer/key-set-seek.spec.ts` (~l.640), following the synthetic-pushdown pattern its neighbours already use: take the planned `pk in (select id from small)` node, rebuild its pushdown with the descriptor renamed to a per-plan alias (`_primary_4`, `role` untouched), and assert the predicate still holds — while `v in (select id from small)`, which really does seek a different index, still returns `false`. Verified non-vacuous: the alias assertion fails on today's code.
- **Arm 2, the formula** — one case in `test/optimizer/join-row-estimates.spec.ts` beside its other `analyzeJoinKeyCoverage` / `joinPhysicalRows` unit cases: a `semi` analysis over a unique probe column is capped by the key side; the same analysis over a non-unique probe column still reports no cap. The second half is what keeps the cap from being applied where it would be wrong.
- **Arm 2, the consequence** — one plan-shape case in the `compound shape` describe of `key-set-seek.spec.ts` (~l.572), which already has the analyzed multi-table fixture and the idiom for this assertion (*"the only IndexScan left is the seek target's own walk leaf"*): over a three-table join filtered by an `in (select … from json_each(…))` list, assert the tables joined **after** the semi join are reached by `IndexSeekNode`, not walked by `IndexScanNode`. A stamped-estimate test alone would pass even if join selection stopped acting on the estimate, and rows-read is what the user feels.

Do **not** land the `CountingMemoryModule` reproduction above as a test — run it, record the numbers in the handoff, delete it. A rows-read assertion over a four-table join pins the whole cost model's current output, which is not this ticket's subject.

# TODO

- [ ] Add `imposesSameOrder(walk, seek)` to `src/vtab/index-descriptor.ts` with the three arms and the doc comment above, and use it in place of the name comparison at `key-set-semi-join-node.ts:76`. Leave the single-key-column and advertised-ordering checks that follow it untouched.
- [ ] Update `seekPreservesTargetOrder`'s doc comment: the load-bearing clause is now "the seek index imposes the walk index's order", and the subsequence argument holds for an index that imposes the same order, not only for the identical index. Say why the name cannot be the test (per-plan aliases).
- [ ] Report `leftKeyCovered` honestly in `analyzeJoinKeyCoverage`'s `semi`/`anti` branch, and return the key-side cap for `semi` when the probe column is unique and both counts are known. Document why `anti` is excluded and why a measured 0 is kept.
- [ ] Route `KeySetSemiJoinNode.estimatedRows` and its `computePhysical` row stamp through `analyzeJoinKeyCoverage` + `joinPhysicalRows` via one shared private helper, so the two readings cannot drift.
- [ ] Add the three tests above.
- [ ] Update the four docs that state the gate as "the seek index IS the walk index": `docs/optimizer-rules.md` (~l.40), `docs/optimizer.md` (~l.119), `docs/optimizer-joins.md` (~l.151), `docs/optimizer-fd.md` (~l.204).
- [ ] Update `docs/optimizer-costing.md` (~l.259): semi joins are no longer unconditionally in the "coverage proves no cap" list — a semi join over a unique probe column now has a proven cap, bounded by the key side.
- [ ] Run the reproduction spec above, record the before/after rows read in the handoff, then delete the file.
- [ ] `yarn lint` and `yarn test` from the repo root (an uppercase drive letter — see AGENTS.md). Both arms together; arm 2 alone was already measured green.
