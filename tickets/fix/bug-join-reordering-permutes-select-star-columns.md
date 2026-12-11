---
description: When a query selects every column from two or more joined tables, the database sometimes returns the columns in the wrong order — the second table's columns first — because it is free to swap which table it reads first and nothing puts the columns back. The same query can even answer with one order the first time and the other order afterwards, and an `insert ... select *` writes the values into the wrong columns.
architecture: docs/invariants.md
files:
  - packages/quereus/src/planner/rules/join/rule-join-greedy-commute.ts            # swaps an inner/cross join's children; confirmed live
  - packages/quereus/src/planner/rules/join/rule-join-physical-selection.ts        # mirrored index-NL (confirmed live), hash build/probe swap (confirmed live), mirrored batched fan-out
  - packages/quereus/src/planner/rules/join/rule-quickpick-enumeration.ts          # rebuilds a 3+-relation join spine in a new order
  - packages/quereus/src/planner/rules/aggregate/rule-groupby-fd-simplification.ts # `restoreOutputOrder` — the fix pattern already exists here
  - packages/quereus/src/planner/building/select-modifiers.ts                      # `isIdentityProjection` elides the ProjectNode that would otherwise pin the order
  - packages/quereus/src/planner/nodes/join-node.ts                                # output attributes are strictly left ++ right
  - docs/invariants.md                                                             # OPT-012 is the nearest existing invariant; the new one belongs beside it
  - packages/quereus/test/fuzz.spec.ts                                             # the reporting test
difficulty: hard
repro: verified
---

# What happens

`select *` over a join can return the columns in the wrong order, and the order can change between two executions of the identical statement against an unchanged database.

Reproduced on a fresh in-memory database (no fuzz seed needed):

```sql
create table few  (f1 integer primary key, fk integer) using memory;
create table many (m1 integer primary key, mk integer) using memory;
insert into few values (1, 7);
-- 40 rows into many
select * from many inner join few on mk = fk;
```

Expected result columns `m1, mk, f1, fk`. Actual, on every execution: `f1, fk, m1, mk`. The plan is a hash join, and the rule picked `few` as the build side because it is smaller.

A second shape changes its answer between executions:

```sql
select * from a inner join c on a1 = c1;   -- a: 20 rows, c: 1 row
--   first execution:  a1, a2, c1, c2   (correct)
--   every one after:  c1, c2, a1, a2
```

The first execution plans a plain nested loop; once base-table row counts are warm the rule elects the *mirrored* index-nested-loop (scan `c`, seek `a`), which exchanges the sides.

The values are never wrong *for the names they are returned under* — the row objects stay internally consistent. What is wrong is the order, and anything that consumes the relation by position consumes it wrongly:

```sql
create table dst (x integer primary key, y integer, z integer, w integer) using memory;
insert into dst select * from big inner join small on b1 = s1;
--   wrote  {x:1, y:100, z:1, w:10}
--   should {x:1, y:10,  z:1, w:100}
```

That last one is a silent wrong-write, not just a cosmetic column shuffle.

# The reporting test

`packages/quereus/test/fuzz.spec.ts` — `Grammar-Based SQL Fuzzing > SELECT results are deterministic`

```
QUEREUS_FUZZ_SEED=1447500799 yarn workspace @quereus/quereus run test --grep "SELECT results are deterministic"
```

```
  1) Grammar-Based SQL Fuzzing
       SELECT results are deterministic:
     Error: Property failed after 2 tests
{ seed: 1447500799, path: "1", endOnFailure: true }
     Caused by: Error: Determinism violation at row 0
  SQL: select * from t2 cross join t1
      at packages/quereus/test/fuzz.spec.ts:753:16
```

The property runs each generated SELECT twice and compares `JSON.stringify(row)` per row, so a change in key order fails it. Instrumenting the throw site showed the two rows differ *only* in key order — same values, same names:

```
R1: {"c_any0":-62,"c_int1":6,"c_blob0":…,"c_text1":"u","c_real2":-5.5,"c_blob3":…,"c_any4":"hello"}
R2: {"c_blob0":…,"c_text1":"u","c_real2":-5.5,"c_blob3":…,"c_any4":"hello","c_any0":-62,"c_int1":6}
```

The seed only decides whether a generated shape happens to land on an affected join; the defect itself is not seed-dependent, and the `many inner join few` case above reproduces with no fuzzing at all. The `blob` / `any` column types in the counterexample are incidental.

# Root cause

A `JoinNode`'s output attributes are strictly `left ++ right` (`join-node.ts`), so exchanging its two children changes the relation's output column *order*. Five optimizer sites exchange join inputs, and none of them restores the original order:

| site | what it exchanges | reproduced |
| --- | --- | --- |
| `rule-join-greedy-commute.ts` | puts the smaller input on the left of an inner/cross join | yes — `select * from big cross join small` |
| `rule-join-physical-selection.ts` `rebuildWithMirroredNL` | mirrored index-nested-loop | yes — `select * from a inner join c on a1 = c1` |
| `rule-join-physical-selection.ts` hash build/probe swap | permutes `hashAttrs` to match probe-then-build emission | yes — `select * from many inner join few on mk = fk` |
| `rule-join-physical-selection.ts` `mirroredBatchedNL` | mirrored batched fan-out; passes no `preserveAttrs` so the node derives `[...right, ...leftRebuilt]` | not exercised; same construction |
| `rule-quickpick-enumeration.ts` | rebuilds a 3-or-more-relation join spine in a new order | not exercised; same construction |

Each of these is correct about attribute *identity* — attribute IDs survive, so every `ColumnReferenceNode` above still resolves to the right value. Each is wrong about attribute *position*. The belief is written down explicitly at the mirrored-index-NL site, and it is the thing to delete:

> `// Order is harmless: column references resolve by id at runtime, every` <br>
> `// positional consumer derives its row descriptor from this node's own` <br>
> `// getAttributes() at emit time, …`

It is not harmless, because some consumers bind by position and were fixed before the rewrite ran:

- the statement's result columns, whenever no `ProjectNode` sits above the join — `isIdentityProjection` in `select-modifiers.ts` deliberately elides it for a bare `select *`, so the join *is* the output relation;
- `insert ... select`, which maps source columns onto target columns positionally;
- set operations, which align their branches positionally.

The invariant is already understood elsewhere in the optimizer. `rule-groupby-fd-simplification.ts` permutes an `AggregateNode`'s output and caps itself with `restoreOutputOrder`, whose docstring names this exact failure mode: *"Attribute IDs survive the rewrite, so every id-bound consumer is already fine — but the statement result binds by POSITION when the aggregate is the query root, so a permuting rewrite needs the cap."* The join rules are the sites that never got the cap.

Note the interaction with plan stability: the permutation often appears only from the *second* execution, because the row-count estimates that decide the swap are not warm during the first plan. That is why this reads as nondeterminism in the fuzz harness while being a plain wrong-order bug underneath.

# Design constraints

- **File at the invariant, not at the five instances.** The class is "an optimizer rewrite permutes a relation's output attribute order while a positional consumer binds by position." Promote `restoreOutputOrder` out of `rule-groupby-fd-simplification.ts` into a shared helper (`planner/util/` sits beside the other attribute/key helpers) and apply it at every permuting site, rather than hand-patching each rule. The existing aggregate call site should then use the shared helper — one implementation, not two.
- **The helper must fail loudly, not silently.** The present implementation does `newIndexById.get(attr.id)!`. An original attribute missing from the rewritten node means the rewrite changed the attribute *set*, not just the order; that must raise `QuereusError(StatusCode.INTERNAL)`, not produce an `undefined` column index. (Existence-flag joins are excluded by the current guards, but the helper is about to acquire four more callers.)
- **Decide deliberately how the cost is paid, and record the decision.** An order-restoring `ProjectNode` is one extra row copy per emitted row on every commuted or mirrored join. The aggregate precedent accepted exactly that and left a `NOTE:` saying a permutation-only Project-over-Project could be collapsed later. The alternatives, if that cost is judged unacceptable: pin the order at the positional-consumer boundaries instead (stop eliding the identity projection for a `select *` whose source order is not provably stable, and make `insert ... select` and the set operations bind by attribute ID); or give `JoinNode` an explicit output permutation. The last one looks the most expensive — `computePhysical`, `getType`, `combineJoinKeys`, the FD/key shift and the equi-pair index arithmetic all assume output index equals left-then-right — and is not recommended. Whichever is chosen, say so in a `NOTE:` at the site so it is not re-litigated.
- **Correct the stale comments.** The "Order is harmless" block in `rule-join-physical-selection.ts` and the "swapping sides preserves semantics" safety argument at the top of `rule-join-greedy-commute.ts` both assert the thing this bug disproves. `property-planner.spec.ts` also records that the greedy commute is "not plan-observable through this diff" — true of the op/node_type stream it diffs, but it *is* observable in the result shape, which is worth a line there so the next reader does not re-derive this.
- **Expect plan-shape churn.** Inserting a node above these joins changes `query_plan` output. `test/plan/` and `test/optimizer/` carry plan-shape assertions over joins; budget for updating them, and check each diff is the expected extra Project rather than a changed algorithm choice.
- **Hash join's `hashAttrs` permutation is load-bearing and must stay.** Its `INVARIANT:` comment is right: a physical join's advertised attribute order *is* its emitted row layout, so the permutation is what keeps `emitBloomJoin`'s `[...leftRow, ...rightRow]` consistent with `getAttributes()`. The fix goes *above* the physical node (restore the logical order for consumers), never by un-permuting `hashAttrs`.

# Cross-cutting obligations

- **New invariant entry in `docs/invariants.md`.** Highest existing optimizer number is `OPT-064`, so `OPT-065`, placed near `OPT-012` (`withChildren` preserves attribute IDs) which it complements: IDs survive a rewrite *and* a rewrite that permutes output positions restores them before publishing. Needs the `code:` / `guard:` / `doc:` lines the other entries carry.
- **Guard test.** One test at the lowest layer that reproduces it: assert the result column order of `select *` over a join whose sides the optimizer wants to exchange, across the shapes that reach each permuting site (greedy commute, mirrored index-NL, hash build/probe swap, and a 3-table QuickPick spine). The `insert ... select *` wrong-write deserves one too — it is the data-corruption face of the same defect and the one a column-order assertion on a SELECT would not catch.
- **No determinism-edition bump, byte-format vector, golden fixture or migration.** Nothing persisted changes; this is plan-shape and in-memory row layout only. `docs/determinism.md` says nothing about column order and needs no edit (the invariant entry is the right home).
- The fuzz property that reported this needs no change. It is working correctly — it compares `JSON.stringify(row)`, which is key-order sensitive, and that is what caught a real wrong-order bug.

# Related

`tickets/backlog/bug-join-order-depends-on-wall-clock.md` covers the *other* QuickPick problem — a wall-clock-bounded search making plan choice depend on machine speed. It is a different root cause and should stay separate, but its claim that "this is not a wrong-answer bug — both plans return the same rows" is incorrect as written: with the defect in this ticket present, two QuickPick orderings of a `select *` differ in result column order. Whichever ticket lands second should drop or qualify that sentence.

# TODO

- Promote `restoreOutputOrder` to a shared helper, generalized from `AggregateNode` to `RelationalPlanNode`, with a loud failure when an original attribute is absent from the rewritten node; re-point the aggregate rule at it.
- Decide how the order is restored (order-restoring Project above each permuting join vs. pinning at the positional-consumer boundaries); record the decision and its rejected alternative as a `NOTE:` at the site.
- Apply the chosen fix at all five permuting sites: greedy commute, mirrored index-NL, mirrored batched fan-out, hash build/probe swap, QuickPick spine rebuild.
- Delete the "Order is harmless" comment block and the greedy-commute safety argument's position claim; add the result-shape caveat to `property-planner.spec.ts`'s note.
- Add `OPT-065` to `docs/invariants.md` with `code:` / `guard:` / `doc:` lines.
- Add the guard test, covering each permuting site plus the `insert ... select *` positional write.
- Re-run `QUEREUS_FUZZ_SEED=1447500799 yarn workspace @quereus/quereus run test --grep "SELECT results are deterministic"` and the full `yarn test`; update `test/plan/` and `test/optimizer/` plan-shape expectations and confirm each diff is only the added order restoration.
- Remove this failure's entry from `tickets/.pre-existing-known.md`.
