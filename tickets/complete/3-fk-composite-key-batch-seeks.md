description: The persistent store now looks up a list of multi-column keys through an index, and deleting many parent rows of a multi-column foreign key now sends the child-side work in batches of 16 keys instead of one statement per key. Reviewed: correct on both storage modules, with one pre-existing planner inefficiency filed separately.
prereq: or-of-key-tuples-seek
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus-store/src/common/store-module-access-plan.ts (`EQUALITY_ROLE` / `RoleOps`, `firstRoleFilterIndex`, `resolveEqualityPins` on `resolveEqualityPrefix`, `pkPrefixPlan` cut, `leadingPkRangePlan` guard)
  - packages/quereus-store/src/common/store-table-scan.ts (doc comment)
  - packages/quereus-store/test/pushdown.spec.ts
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch.comparesBareChildColumn`)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`COMPOSITE_ACTION_CHUNK_MAX`, `actionKeysPerStatement`)
  - packages/quereus/src/runtime/foreign-key-actions.ts
  - packages/quereus/test/logic/41.19-fk-composite-key-batch.sqllogic
  - docs/runtime-dml.md, docs/store.md, docs/module-authoring.md
  - tickets/backlog/debt-fk-restrict-composite-probe-planning-cost.md, tickets/backlog/bug-ordered-query-duplicates-collapsed-or-residual.md
----
# Store seeks key-tuple lists; composite FK action batches go 16 keys per statement

## What landed

The work is in `ticket(implement): fk-composite-key-batch-seeks`.

**Store module.** The store now picks a column's equality the same way the engine does, through the shared `equalityRoleFilterIndex` / `resolveEqualityPrefix`. A `TUPLE_IN` (an OR of whole keys) is claimed on every equality arm. A secondary index multi-seeks it, one key per listed tuple, or multi-seeks the projected keys when the index covers only part of the tuple, and the engine re-checks the OR. The primary-key multi-seek takes a key list only when, together with any other equalities, it pins every primary-key column. The prefix arm cuts at the first multi-valued pick. The seek-cap decline message now reads `seek-key count N exceeds the 1000-seek cap`.

**Out-of-scope crash fix.** `leadingPkRangePlan` now offers nothing when the leading primary-key column also carries an `=` or `IN`. Before, `a in (1, 2) and a > 0` over `primary key (a, b)` threw `Malformed multi-seek FilterInfo … seekWidth 1`.

**Foreign-key batch.** `actionKeysPerStatement` picks one of three chunk sizes:
- 512 for a one-column key;
- 16 for a composite key whose every column compares the bare child column;
- 1 for a composite key with a `collate` operand or a child-side type conversion.

`docs/runtime-dml.md` § Batched FK actions has the measurements: 1,000 keys cascaded into a 40,000-row child took 152 → 111 ms on memory and 1,408 → 1,063 ms on LevelDB with the child indexed on `(a, b)`. RESTRICT is unchanged; its planning cost is filed as `debt-fk-restrict-composite-probe-planning-cost`.

## Review findings

Read the implement diff first, then the handoff. Ran `yarn build`, `yarn lint` and `yarn test` (all workspaces pass), plus `41.1*` logic files under both memory and `QUEREUS_TEST_STORE=1`. I did not re-run `yarn test:store` in full: my changes are a logic test and a comment, and the implementer's full run passed.

**Correctness, checked and holding:**
- *Store claim vs. engine pick.* The engine's `pickSeekEquality` sees a `TUPLE_IN` only when it is claimed, and otherwise picks the first `=` / `IN` on a claimed column. The store's claim goes through the same first-match pick, so for the store's arms the two agree on which filter serves each column. One gap remains: the shared helper requires `usable` and the rule's `=` / `IN` pick does not. No in-tree producer sets `usable: false`, and the memory module already behaves this way, so I left it.
- *`leadingPkRangePlan` guard.* Checking the raw filters for `=` / `IN` is right, because the rule ignores an unclaimed `TUPLE_IN` and would seek the column's `IN`. A lone key list plus a bound is fine: the key list stays unclaimed and the rule seeks the bound only. I verified the guard both ways. With the pre-ticket planner temporarily swapped in, `((a = 1 and b = 1) or …) and a in (1, 2, 3) and a > 1` threw the malformed multi-seek error; the current code returns the right rows. The file was restored to HEAD afterwards.
- *Primary-key multi-seek on a key list that covers only part of the key* (`b = 10 and ((a = 1 and z = 'x') or …)` over `primary key (a, b)`): it seeks the projected `a` × `b` and re-checks the OR, and the rows are correct.
- *LIMIT pricing.* The engine docs say a module must not price a partly covered key list against `request.limit`. The store follows that: a key list always lands in a multi-seek arm, and neither the secondary nor the primary-key multi-seek calls `rowsToProduce`.
- *Padding.* Composite chunks are now padded with repeated tuples for the first time. Both modules drop repeated seek keys (`seekKeysInWalkOrder` on memory, encoded-key dedup in `scanMultiSeekPrimary` and the cross-window set on the store).
- *`comparesBareChildColumn`.* It matches the operand actually built: a scalar child of a JSON parent gets a `cast` on the child, and `crossTypeCoercion` reports `side: 'left'` for it, so that key stays at one key per statement. The lens fallback's `true` is correct, since its operand is the bare quoted column.

**Fixed in this pass (minor):**
- `41.19-fk-composite-key-batch.sqllogic` said its 20 keys went "16 + 4 (padded)", but 4 is already a power of two, so padding never ran. It now deletes 19 keys (16, then 3 padded to 4), which covers repeated tuples in a composite OR. It passes on memory and store.
- Rewrapped an over-long doc-comment line in `store-table-scan.ts`, and stated the "with any other equalities" condition there.

**Filed:**
- `backlog/bug-ordered-query-duplicates-collapsed-or-residual`: when an ORDER BY is absorbed by the table's own order, a residual built from a collapsed OR (`IN` or `TUPLE_IN`) is applied twice (`FILTER WHERE c > 0 and a in (1, 2) and a in (1, 2)`). It happens on memory and store, and predates this ticket (the pre-ticket store planner shows it). The likely site is `assembleResidual`'s identity-based dedup. FK statements carry no ORDER BY and are unaffected.

**Tests:** The implementer's three store cases and the logic test meet the bar. They pin the key-list claim (a regression would scan silently with correct rows), the whole-key vs. partial-key branch of the primary-key arm, and the crash reproduction. I cut nothing and added nothing beyond the padding change above.

**Docs:** I read `docs/runtime-dml.md` (§ Batched FK actions, § Batched RESTRICT, § ON UPDATE CASCADE), `docs/store.md` § Query Planning and `docs/module-authoring.md`. They match the code. The measurements appear both in `actionKeysPerStatement`'s doc comment and in `runtime-dml.md`. That duplication is accepted, since the comment justifies the constant at its site, and the handoff says to revisit both together if the planner's wide-OR cost is fixed.

**Considered, no action:**
- File size: `store-module-access-plan.ts` is 2,067 lines (`wc -l`), 9 fewer than before. It is already covered by `backlog/debt-oversized-source-files`.
- Unindexed composite children still cost about 8 s at 16 keys for the measured workload, and a collated or child-converted composite key stays at one key per statement. Both are recorded in the handoff and by the `NOTE:` at `actionKeysPerStatement`; they are not defects.
- Leading-column `IN` plus a bound over a composite primary key now scans instead of crashing. Seeking that prefix `IN` is `backlog/feat-store-primary-key-prefix-in-list-seek`.

**Resource cleanup, error handling, type safety:** Nothing new to find. No new resources or async paths were added; the guard only returns null; the new field is a non-optional `boolean` that every `FkColumnMatch` producer sets.
