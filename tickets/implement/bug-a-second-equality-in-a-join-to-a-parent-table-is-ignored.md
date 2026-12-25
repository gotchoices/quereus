---
description: An inner join, `exists` or `not exists` that follows a foreign key and has a second equality in its condition can ignore that equality. The query returns rows that do not match, or leaves out rows that do. There is no error.
prereq: bug-stored-view-rows-survive-the-fix-of-the-bug-that-computed-them
architecture: docs/optimizer-joins.md
files:
  - packages/quereus/src/planner/nodes/join-node.ts   # `extractEquiPairsFromCondition` (64-107): skips an equality it cannot use and does not say so
  - packages/quereus/src/planner/rules/join/rule-join-elimination.ts   # 86-90, 373-377; the inner join part of `tryEliminate` (257-263); `isAndOfColumnEqualities` (193)
  - packages/quereus/src/planner/rules/subquery/rule-semi-join-fk-trivial.ts   # 49-71
  - packages/quereus/src/planner/rules/subquery/rule-anti-join-fk-empty.ts   # 51-72
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts   # `recognizeBranch`, 491-495
  - packages/quereus/src/schema/derivation-stamp.ts   # `BUILTIN_SEMANTICS_EDITION` (line 32)
  - packages/quereus/test/optimizer/rule-join-elimination.spec.ts
  - packages/quereus/test/optimizer/ind-existence.spec.ts
  - packages/quereus/test/optimizer/parallel-fanout.spec.ts
repro: run on v6.3.0. The cause was read in the source at v6.4.0, where the code is the same.
severity: wrong-result
likelihood: unusual
difficulty: easy
---

Filed from the SiteCAD board (SiteCAD ticket `quereus-the-release-with-the-bug-pass-fixes`, 2026-12-25).

# Reproduction

```sql
create table p (id integer primary key, code text collate nocase);
create table c (id integer primary key, pid integer not null references p(id), code text);
insert into p values (1, 'x');
insert into c values (10, 1, 'y'), (11, 1, 'x');
```

| Query | Today | Expected |
|---|---|---|
| `select c.id from c join p on p.id = c.pid and p.code = c.code` | 10, 11 | 11 |
| `select id from c where exists (select 1 from p where p.id = c.pid and p.code = c.code)` | 10, 11 | 11 |
| `select id from c where not exists (select 1 from p where p.id = c.pid and p.code = c.code)` | no rows | 10 |

`count(*)` over the join is wrong in the same way. The fault needs a trusted foreign key, no column of `p` in the result, and a second equality of one of these kinds:

- the two columns are not both compared as BINARY, as above;
- both columns are on one side: `on p.id = c.pid and c.code = c.code2`;
- one column belongs to an outer query: `(select count(*) from c join p on p.id = c.pid and p.g_id = g.id)`;
- the two types compare through a conversion, such as a `timespan` column and a text column.

An ordinary second equality between the two tables is handled correctly.

# Why

Several rules drop the parent side of a join, because a foreign key guarantees that the parent row exists. That is only right when the condition holds nothing but the key.

`extractEquiPairsFromCondition` returns the equalities that can serve as join keys and passes over the others in silence. The rules then ask `isAndOfColumnEqualities`, which is true for any `and` of column equalities, usable or not. So a condition with one key pair and one unusable equality looks like the key alone.

# Expected

A rule that treats a join as "the parent always exists" does so only when every part of the condition became a key pair.

# Direction

- `join-node.ts`: a function `splitEquiPairsFromCondition` that returns `{ pairs, hasResidual }`. `hasResidual` is true when any part of the condition gave no pair. `extractEquiPairsFromCondition` stays and returns `.pairs`, for the callers that only want to know the keys.
- `rule-join-elimination.ts`: an **inner** join is not removed when there is a residual. A left or right join still can be: it needs only "at most one match", and an extra condition cannot add matches.
- `rule-semi-join-fk-trivial.ts` and `rule-anti-join-fk-empty.ts`: decline on a residual.
- `rule-fanout-lookup-join.ts`: a branch of the fan-out reads only the outer row. A residual on the outer row's columns can stay in the branch. A residual that names a column of a sibling lookup cannot, so the rule declines there. By reading, such a query fails today with "No row context found". It applies only to tables whose storage declares a latency.

These callers were read and are right as they are: `rule-semijoin-existence-recovery.ts` 513 (needs only "at most one"), `coverage-prover.ts` 754-772 (compares the counts already), `rule-join-key-inference.ts` 35 (a diagnostic).

# What else changes

- The affected queries read the parent table, which they skipped until now. That is the correct plan and it costs a lookup for each row.
- No storage or message format changes.
- **The result of a query changes.** Raises `BUILTIN_SEMANTICS_EDITION` if no change since the last release did, and adds its name to the history line.

# Tests

- `rule-join-elimination.spec.ts`, each with the rows and with `count(*)`: a NOCASE column, two columns of the child, two columns of the parent, a column of an outer query. A left join with the same extra equality is still removed. An inner join on the key alone is still removed.
- `ind-existence.spec.ts`: `exists` and `not exists` with a NOCASE column, with a nullable foreign key, and with a `timespan` against a text column.
- `parallel-fanout.spec.ts`: a residual on an outer column still forms the cluster and filters; a residual on a sibling's column does not form it and returns the right rows.
- `docs/optimizer-joins.md`, `docs/optimizer-rules.md`, `docs/optimizer-rule-families.md`: say that a residual stops these rules.

# Not verified

- Whether an existing plan test expects a removal that no longer happens. None was found by reading.
- The fan-out failure was read and not run.
