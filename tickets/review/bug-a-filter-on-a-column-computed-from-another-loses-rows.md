---
description: When a subquery or view returned a column plus or minus a constant, or its negative, without the column itself, a filter or join on the result could lose rows, because the optimizer took facts about the original column for facts about the result. It now carries over only what stays true.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/util/key-utils.ts   # `deriveProjectionColumnMap`, `ProjectionMappingResult.bareMap`
  - packages/quereus/src/planner/util/fd-utils.ts   # `projectFds` (third parameter), `stripValueEquality`
  - packages/quereus/src/planner/nodes/project-node.ts
  - packages/quereus/src/planner/nodes/returning-node.ts
  - packages/quereus/src/schema/derivation-stamp.ts   # history line only
  - packages/quereus/test/logic/07.7.11-filter-on-computed-column.sqllogic   # new
  - packages/quereus/test/optimizer/fd-propagation.spec.ts
  - packages/quereus/test/optimizer/conditional-fds.spec.ts
  - packages/quereus/test/optimizer/inclusion-dependencies.spec.ts
  - packages/quereus/test/optimizer/keys-propagation.spec.ts
  - docs/optimizer-fd.md   # § Per-operator propagation, the `ProjectNode` row
  - docs/invariants.md   # OPT-038
  - docs/materialized-views.md   # "Physical vs logical key"
repro: verified
severity: wrong-result
likelihood: common
difficulty: medium
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# What was wrong

```sql
create table item (id integer primary key, qty integer not null check (qty >= 1));
insert into item values (1, 1), (2, 5);
select * from (select id, qty - 1 as spare from item) where spare = 0;   -- returned nothing
```

`x + c`, `x - c`, `c - x` and `-x` give a different result for each different `x`, so a key on `x` is a key on the result. One column map carried that over, and the same map also carried the value facts and the sort order of `x`.

# What was built

`deriveProjectionColumnMap` returns a second map, `bareMap`, with only the columns passed on unchanged. The comment at `ProjectionMappingResult` states which facts use which map.

| Fact | Map |
|---|---|
| Unique keys, unconditional dependencies (`x` determines `y`) | `map`, as before |
| Equal columns, constants, value ranges, foreign key inclusion, sort order | `bareMap` |
| The condition of a conditional dependency | `bareMap`; the dependency is dropped if the condition does not carry over |
| The marker "these two columns are equal" on a dependency (`valueEquality`) | `bareMap`; the dependency stays, the marker goes |

The last row is not in the original ticket. With `check (st <> 'x' or a = b)`, the filter `st = 'x'` turns the marked dependency into the fact `a = b`, so a projection of `a + 1` and `b` was taken to be equal. It lost rows in the same way.

`projectFds` takes `bareMapping` as an optional third parameter that defaults to the first map. The aggregate nodes omit it because they map plain columns only.

`BUILTIN_SEMANTICS_EDITION` stays 2, since it is already above the 1 of v6.4.0. The ticket's name is on its history line.

# Please look at this: views whose key changes

A stored key starts with the body's order, so `select id, v + 1 as w from t order by v` was keyed `(w, id)` and is now keyed `(id)`. The original ticket says the stored copy is dropped and filled again, once. That is true only for a plain view. I checked it by editing the saved definition in an in-memory store and opening it twice:

| Stored table | At each open |
|---|---|
| Plain | filled again with the new key, no error, maintained |
| With an index, or with a CHECK | error "output shape changed incompatibly … (primary-key column count 2 → 1)" in `RehydrationResult.errors`; the old rows stay readable and are no longer maintained |

By reading (`mustRefillInPlace`), a UNIQUE or foreign key rule, or a foreign key that references the table, has the same effect as a CHECK. This is the existing policy for a key change (docs/materialized-views.md § Shape-aware), so I left it and put the remedy in the release note: drop the table and create it again. If the upgrade should do that by itself, it needs a ticket.

# Tests

- `07.7.11-filter-on-computed-column.sqllogic` (new, 35 checks). On the source before the change, 19 fail when run one by one: all four forms under a CHECK and under a filter constant, column equality, both conditional CHECKs, the join on `-id` without `order by`, a view, `insert … select` from a view, and the materialized view cases. The rest guard results that were right already: the source column returned as well, `with` queries, `returning`, joins with a final `order by`, joins on `pos + 1`.
- `fd-propagation.spec.ts`: a renamed column keeps its constant, range, equality and order; a computed one has none of them but is still known to be constant. The existing test for the key on `id + 1` has a new title.
- `conditional-fds.spec.ts`: a dependency whose condition is on a computed column is dropped; the equality marker is dropped when one side is computed.
- `inclusion-dependencies.spec.ts`: a foreign key column plus one is not included in the parent.
- `keys-propagation.spec.ts`: `id - 1` added, which was the one form without a test; two existing map tests also check `bareMap`.

# Validation

All pass: the `packages/quereus` suite (11,637 tests, run as four parallel parts), the logic files in store mode, the suites of all other packages, full eslint, the type check with tests, and `yarn docs:check`. After those runs I rewrote the two conditional CHECK cases in the logic file and ran that file again in both modes.

Not run: `bench:gate` and the `--fork-strict`, `--context-strict`, `--repr-strict` and `--columns-strict` runs of `yarn check`.

# Known gaps

- `ReturningNode` got the same change, but no query shows a difference: in the plans I looked at, the write below it reports no such facts. The `returning` cases passed before too.
- `cast(x as integer)` on an integer column and `+x` do keep the value, but count as computed, so they lose the value facts and the order. No existing test depended on that.
- A join on `x + c` that used a merge can now use a hash table or a sort. The ticket accepts this; I did not measure it.
- `docs/optimizer-fd.md` and `docs/invariants.md` are both at exactly 12,000 words, the limit. `tickets/blocked/invariant-register-outgrows-word-cap` covers the second.
- The release note is in `.release-notes.pending.md`, which git ignores, so it is only in this checkout.
- `x + c` still counts as one to one when `c` is NULL or the sum rounds. I confirmed it and filed `backlog/bug-distinct-keeps-equal-values-when-an-added-constant-is-null-or-huge`.
