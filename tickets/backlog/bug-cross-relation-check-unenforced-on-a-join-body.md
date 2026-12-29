description: A rule a developer declares across two columns of an application-facing table is silently ignored when the table is mapped onto two storage tables by a hand-written query, even though the very same rule over the very same two storage tables is enforced when the engine writes the mapping itself.
architecture: docs/lens-constraints.md#current-limitations
files:
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # constraintsForOp gate at l.383 + the unridden-constraint trace at l.386-394; buildMultiSourceInsert l.1146; the decomposition seam it should borrow is around l.1390
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # collectLensRowLocalConstraints (l.453) and requireLensLogicalRowAddress — the logical-row seam the decomposition path uses
  - docs/lens-constraints.md  # § Row-local checks on a decomposition write; § Current limitations (first bullet)
repro: verified
severity: wrong-result
likelihood: normal-use
tradeoffs: The behaviour is already recorded as a current limitation with a stated reason for declining the obvious fix, and the rule it drops is one a developer could instead express per storage table — so a maintainer may reasonably keep the gap and only sharpen the documentation.
----

# A CHECK spanning two relations of a join body is silently not enforced

## Terms

- **Logical schema / lens** — `declare logical schema x { table T {…} }` declares an application-facing table with its own constraints; `declare lens for x over main { … }` maps it onto tables of the basis schema `main`. Writes to `x.T` are lowered to basis writes and the logical constraints are added to those writes.
- **Join body** — a lens body whose FROM reads more than one basis table, either hand-written (`view T as select c.id, c.a, e.b from main.S_core c join main.S_ext e on e.id = c.id`) or, in the decomposition case, synthesized by the engine from a storage module's advertisement.
- **Per-op gate** (`constraintsForOp`, `planner/building/view-mutation-builder.ts`) — a write through a multi-relation body fans out into one basis write per relation; each synthesized logical constraint is attached to the one write whose target relation owns every write-row column the constraint reads.
- **Logical-row seam** — the alternative the decomposition write path uses for row-local checks: after the fan-out writes, re-read the whole logical row by its key and evaluate the check against that row image.

## What happens

A row-local `check` whose columns live on two different relations of a join body is owned by neither basis write, so the per-op gate attaches it to nothing and the write proceeds. Nothing is raised; a debug `log` records the drop.

The engine's own synthesized member join does **not** have this hole: its row-local checks go through the logical-row seam, which sees the whole row image and therefore does not care which member write supplied which column.

So the same declared rule over the same two basis relations is enforced or ignored depending only on whether a developer hand-wrote the body — which is the part that makes this worth a ticket rather than a documentation line.

## Measured

Run 2026-12-11 at `5dca96728` plus the review pass of `bug-override-on-advertised-table-drops-logical-rules`, each as a one-file `.sqllogic` probe (scratch files, deleted).

Logical table in every case:

```sql
table S { id integer primary key, a integer null, b integer null, constraint cross_rule check (a < b) }
```

| body | `insert into z.S (id, a, b) values (1, 9, 2)` |
| --- | --- |
| hand-written join over two plain tables (`S_core`, `S_ext`) | **accepted** — row readable as `a=9, b=2` |
| the same join authored as an override on a table those two relations advertise | **accepted** |
| the engine's synthesized member join over the same two advertised relations, no override | **refused** — `CHECK constraint failed: lens:cross_rule` |

The update arm drops it too: insert `(1, 1, 9)` through the hand-written join, then `update z.S set a = 100 where id = 1` is accepted and leaves `a=100, b=9`.

A single-relation check on the same join body **is** enforced on both arms — that is what `test/logic/52.1-lens-override-on-advertised-table.sqllogic` block B pins — so the gap is specific to a constraint spanning relations, not to join bodies carrying rules at all.

## Expected

A rule the developer declared on a logical table is either enforced on every write through the lens, or the deploy refuses it with a named reason. It is never accepted at deploy and then silently skipped at write time.

Two shapes satisfy that, in preference order:

1. **Carry the logical-row seam to the join write paths.** The decomposition path already evaluates cross-relation row-local checks against the re-read row image, which is why it has no hole. Reusing that seam closes the whole class — and it is not the alternative the existing limitation bullet declines. That bullet rejects *evaluating the rule at the insert envelope*, on the grounds that the envelope reads an unsupplied column as its logical default while the side insert stores its basis default, making insert stricter than update. The seam reads the stored row, so it does not have that defect.
2. **Refuse at deploy** (`lens.unrealizable-constraint`) any attached constraint that provably rides no base op of the body's fan-out. Strictly worse for the developer — a rule that is expressible gets rejected — but it is the sound floor, and it is the invariant worth asserting even if (1) lands: *no attached logical constraint is ever dropped silently*.

The second is the generalisation: the per-op gate currently has three outcomes (rides one op, rides the seam, rides nothing) and only the third is unobservable from SQL. Whatever fix lands, the "rides nothing" outcome should not be reachable for a constraint class that can change data.

**Option 2 has its own ticket:** `bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored`. After it, the deploy refuses a check over two relations of a hand-written join (`lens.unrealizable-constraint`), and the measured inserts above can no longer happen. What is left here is option 1: check the rule on the whole logical row, as the engine's own member join does, and remove the refusal for checks in the same change. The tests that expect the refusal then expect an enforced rule.

**A second arm at the same site:** a check that reads one table only, with a subquery over another table whose column has the same name as a logical column. Example, with `placed_on` read from `orders_core` and `shipped_on` from `orders_extra`: `check (not exists (select 1 from main.orders_extra x where x.shipped_on = placed_on))`. The list of columns a check reads (`collectColumnRefNames`) ignores the qualifier, so `x.shipped_on` counts as the row's own `shipped_on` and the rule seems to span both tables. Run on 2026-12-29: before the deploy refused it, rows that break it were accepted on insert and update; with the logical column renamed to `sent` the same rule was enforced. The deploy now refuses it. Checking the rule on the whole row fixes this arm too.

## Scope note

The first bullet of `docs/lens-constraints.md` § Current limitations already records the non-enforcement and the reason the envelope fix was declined. This ticket exists because that record predates two facts: the decomposition path's seam demonstrates a fix the bullet does not weigh, and an override on an advertised table now reaches the per-op gate at all (it previously dropped every rule — the bug the review of `bug-override-on-advertised-table-drops-logical-rules` closed), so the asymmetry is now reachable with a storage module in play rather than only with two hand-picked tables.
