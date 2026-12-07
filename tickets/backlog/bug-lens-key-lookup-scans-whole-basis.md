description: Looking up one row of a logical table by its key (for example `select * from x.T where id = 1`) reads every row of the storage table and filters afterwards, instead of jumping straight to the row through the primary-key index, whenever the lens has proved or enforces that key. Results are correct; key lookups through a lens cost a full scan.
architecture: docs/lens-constraints.md
files:
  - packages/quereus/src/planner/rules/predicate/rule-predicate-pushdown.ts (`tryPushDown` — moves a Filter across Alias, Sort, Distinct, eligible Project and into Retrieve, but not across `AssertedKeysNode`)
  - packages/quereus/src/planner/nodes/asserted-keys-node.ts (the pass-through node `planner/building/select.ts` wraps an inlined lens body in when the lens asserts a key)
  - packages/quereus/src/planner/rules/access/rule-lens-auxiliary-access.ts (already walks through Alias / AssertedKeys as pass-throughs — a second hand-written list of the same node kinds)
repro: verified
severity: edge-case
likelihood: normal-use
tradeoffs: The answers are right and small tables barely notice, and the cleaner fix (one shared notion of a row-preserving pass-through node that every such rule consults) touches more than the one missing case.
----
Found while measuring plans for `constraint-trust-key-correlation-reads-column-state`.

## Observed

Single-source lens over a memory table, default settings:

```sql
create table T (id integer primary key, a text);
insert into T values (1, 'x'), (2, 'y');
declare logical schema x { table T { id integer primary key, a text } };
apply schema x;
select op, detail from query_plan('select * from x.T where id = 1');
```

```
FILTER        WHERE id = 1
ASSERTEDKEYS  ASSERTED KEYS (1)
PROJECT       SELECT id, a
INDEXSCAN     INDEX SCAN T USING _primary_ ORDER BY 0
```

The same happens over a decomposition lens (anchor + members): the filter stays above the whole merge-join tree and every member is scanned. When the lens does not assert the key (for example a decomposition whose stitch keys are both nullable, so the prover cannot prove the logical key), the same query plans as an `INDEX SEEK` on the anchor — so asserting the key makes a key lookup slower.

## Expected

`where <key> = <value>` through a lens reaches the basis table's primary-key index as a seek, as it does through a plain view.

## Cause

`AssertedKeysNode` is a planning-time pass-through: same attributes, same rows, it only adds the lens's key facts to the FD surface (docs/lens-constraints.md § FD contribution to the optimizer). `tryPushDown` in the predicate-pushdown rule lists the node kinds a Filter may move below one by one (Alias, Sort, Distinct, Project, Retrieve) and has no arm for it, so the Filter stops there. Moving a Filter below it is sound: a functional dependency that holds on a relation holds on any subset of its rows.

## Direction

Prefer one shared answer to "this unary node preserves rows and attributes" (a node characteristic, say) that both the pushdown rule and `rule-lens-auxiliary-access.ts` (which keeps its own Alias / AssertedKeys list) consult, so the next pass-through wrapper does not repeat the gap; the minimal fix is an `AssertedKeysNode` arm in `tryPushDown` beside the `AliasNode` one. Pin with a plan assertion that a lens key lookup is a seek.
