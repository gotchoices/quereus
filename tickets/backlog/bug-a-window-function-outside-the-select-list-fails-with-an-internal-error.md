---
description: A window function such as `row_number() over (…)` works only in the list of selected columns. Used to sort the result, which is valid SQL, or in a filter, which is not, it fails with an internal error that says nothing about the cause.
architecture: docs/window-functions.md
files:
  - packages/quereus/src/planner/building/expression.ts   # `case 'windowFunction'`: builds the call in every clause, without asking whether the clause can hold one
  - packages/quereus/src/planner/building/select-window.ts   # gives the calls of the select list to a window node
  - packages/quereus/src/runtime/emitters.ts   # raises the internal error
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: Nothing wrong is stored or returned, and selecting the window value in a subquery and sorting or filtering outside it works around it.
---

Found by the review of `bug-deleting-through-a-grouped-join-view-removes-rows-it-does-not-show` (2026-12-29).

# Reproduction

With `create table t (id integer primary key)` and two rows, each of these fails with `No emitter registered for WindowFunctionCall`:

| Statement | Expected |
|---|---|
| `select id from t order by row_number() over (order by id desc)` | the rows, sorted by that value |
| `select id, row_number() over (order by id) as r from t order by row_number() over (order by id desc)` | the same |
| `select id from t where row_number() over (order by id) = 1` | an error that names the clause |
| the same call in `having`, in a join's `on`, in `delete … where`, or as the value of `update … set` | an error that names the clause |

A write through a view reaches the same error when its predicate names a window column of the view: `delete from (select l.id as id, row_number() over (order by l.id) as rn from o join l on l.order_id = o.id) as v where rn = 1`. The write replaces `rn` with its expression, which puts the call in a filter. This should be refused with a view-write diagnostic for the column. `docs/vu-operators.md` (Window Functions) describes today's behaviour.

# Why

A window call produces a value only when a window node computes it, and only calls in the select list are given to one. In any other clause the expression builder still accepts the call, and the failure comes later, when the plan is turned into instructions.

# Expected

A window call is computed or refused while the statement is planned, in every clause, so that it never reaches the emitter. `order by` computes it. The clauses evaluated before windows refuse it, with the position in the statement.
