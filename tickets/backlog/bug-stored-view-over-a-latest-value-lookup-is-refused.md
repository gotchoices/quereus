---
description: A stored view that looks up the latest value at or before a time for each row is refused with "no provable unique key", although each row still has its own id. The refusal comes only from the fast way of running that lookup.
architecture: docs/optimizer-fd.md
files:
  - packages/quereus/src/planner/nodes/asof-scan-node.ts   # `getType` passes no keys; `computePhysical` leaves the left side's key out on purpose
  - docs/optimizer-fd.md   # the `AsofScanNode` row of the propagation table
difficulty: easy
repro: verified
severity: edge-case
likelihood: normal-use
tradeoffs: Nothing returns wrong rows, the message is clear, and a `group by` on the id works around it.
---

# Reproduction

```sql
create table trades (id integer primary key, ts integer);
create table quotes (ts integer primary key, bid real);

create materialized view mv as
  select t.id, q.bid from (select id, ts from trades order by ts) t
  left join lateral (select bid from quotes q where q.ts <= t.ts order by q.ts desc limit 1) q on true;
```

This fails with "materialized view 'mv' cannot be materialized: its body has no provable unique key". `select distinct` in front fails the same way. With the rule `lateral-top1-asof` switched off (`tuning.disabledRules`), both are accepted and hold the right rows. It was run with `quotes` keyed `ts desc`; the direction of that key should make no difference.

# Why

The optimizer replaces this join with an `AsofScanNode`. That node gives out at most one row for each left row, so whatever identifies a left row also identifies an output row. `AsofScanNode.getType` nevertheless reports no keys, and a comment in `computePhysical` says that adding right columns loses the left side's uniqueness. For a node with at most one match per left row that is not so, with or without null padding.

With `distinct`, the likely order of events (not traced) is that the `distinct` is dropped first, because the plain join proves the key, and the rewrite then loses the key that justified dropping it.

# Expected

A key of the left side is still a key after the lookup, as it is for the plain lateral join, and the stored view above is accepted.
