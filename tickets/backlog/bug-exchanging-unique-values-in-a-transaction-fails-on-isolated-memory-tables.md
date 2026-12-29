---
description: Two rows that exchange a unique value inside one transaction are valid at the end, but on an in-memory table behind the transaction-isolation layer the commit fails with an internal error. The same transaction succeeds on the persistent store.
architecture: docs/design-isolation-layer.md
files: packages/quereus/src/vtab/memory/layer/manager.ts, packages/quereus/src/vtab/memory/table.ts, packages/quereus/src/vtab/table.ts, packages/quereus-isolation/src/flush.ts, packages/quereus-store/test/isolated-store.spec.ts
difficulty: medium
repro: verified
severity: edge-case
likelihood: unusual
tradeoffs: The in-memory module handles transactions by itself, so wrapping it is mostly done in tests, and the commit fails cleanly without storing anything.
---

# What happens

```js
import { Database, MemoryTableModule } from '@quereus/quereus';
import { IsolationModule } from '@quereus/isolation';
const db = new Database();
db.registerModule('m', new IsolationModule({ underlying: new MemoryTableModule() }));
```

```sql
create table t (id integer primary key, u integer unique) using m;
insert into t values (1, 1), (2, 2);
begin;
update t set u = 3 where id = 1;
update t set u = 1 where id = 2;
update t set u = 2 where id = 1;
commit;
-- today: "Isolation flush update on 't' (pk=[1]) hit a unique constraint … this indicates an isolation-layer invariant violation."
-- expected: (1, 2), (2, 1)
```

# Cause

At commit the isolation layer writes the final rows one by one. It has already checked them together, so it sends each with `UpdateArgs.trustedWrite`, which asks the module to skip its own unique check: while the rows are being written, the first one still collides with the old value of the second. The store module honours the flag. The memory module never reads it (`MemoryTableManager.performInsert` and `performUpdate` do not receive it), so its check refuses the first row.

# Expected

The memory module honours `trustedWrite` as its contract in `vtab/table.ts` describes: no key or unique check, but index and event upkeep as usual. Two rows may then hold one unique value for a moment, so its unique indexes must take both entries and keep the right one when the second row is written.

`quereus-store/test/isolated-store.spec.ts` has the tests for this over the store ("UNIQUE-value swap", "partial-UNIQUE value swap"). They describe the expected behaviour for the memory module too.
