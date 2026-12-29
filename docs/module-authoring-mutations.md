# Module Mutation Statements

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

The `wantStatements` opt-in: the literal, fully resolved `mutationStatement` SQL the engine passes with each `update()` call, its format, its determinism guarantees, and replay at the module boundary; the columns an update changed (`changedColumns`); and the `UpdateResult` an `update()` call returns, including REPLACE displacement. A satellite of [Virtual Table Module Authoring Guide](module-authoring.md).

## Mutation Statements

Virtual table modules can opt-in to receive deterministic mutation statements for each row-level operation. This enables replication, audit logging, and change data capture with guaranteed reproducibility.

### Overview

When a module sets `wantStatements: true`, Quereus provides a `mutationStatement` string with each `update()` call. This statement:

- Represents the **bottom-level mutation** at the VirtualTable.update() level (not the top-level DML statement)
- Contains all values as **literals** (no parameters; non-deterministic source expressions like `random()` or `datetime('now')` are already resolved to the concrete per-row values the engine evaluated)
- Includes **resolved mutation context** values as literals in the WITH CONTEXT clause
- Is the **audit / transport encoding** of the resolved per-row primitive that hit the module; replay is the act of applying that primitive at the same module boundary on another instance — not re-parsing the captured SQL through the full DML pipeline (re-execution would re-fire CHECKs, default evaluation, and generated-column computation, which is explicitly not the supported replay path)

### Module Opt-In

Modules enable mutation statements by setting a property:

```typescript
class MyReplicatedTable extends VirtualTable {
  // Opt-in to mutation statements
  wantStatements = true;

  async update(args: UpdateArgs): Promise<Row | undefined> {
    // args.mutationStatement contains the deterministic SQL statement
    if (args.mutationStatement) {
      await this.replicationLog.append(args.mutationStatement);
    }

    // Perform the actual mutation
    return this.performUpdate(args);
  }
}
```

### Statement Format

Mutation statements use Quereus SQL syntax with all values as literals:

**INSERT Example:**
```sql
-- Original statement with parameters
insert into orders (id, amount) values (:id, :amount)

-- Logged mutation statement (per row)
insert into orders (id, amount) values (1, 100)
```

**INSERT with Mutation Context:**
```sql
-- Original statement
insert into orders (id, amount, created_at)
with context now = datetime('now')
values (1, 100, now)

-- Logged mutation statement (context resolved to literal)
insert into orders (id, amount, created_at) with context now = '2024-01-15T10:30:00Z' values (1, 100, '2024-01-15T10:30:00Z')
```

**UPDATE Example:**
```sql
-- Original statement
update users set name = :newName where id = :userId

-- Logged mutation statement (per row)
update users set name = 'Alice' where id = 1
```

**DELETE Example:**
```sql
-- Original statement
delete from sessions where user_id = :userId

-- Logged mutation statement (per row)
delete from sessions where user_id = 42 and session_id = 'abc123'
```

### Determinism Guarantees

The mutation statement system ensures determinism by:

1. **Resolving Execution Parameters**: All `:name` and `?` parameters are replaced with their literal values
2. **Resolving Mutation Context**: All context variables are evaluated once per statement and emitted as literals
3. **Resolving Defaults / Generated Columns**: DEFAULT and `GENERATED ALWAYS AS` expressions are evaluated per row and emitted as literal values — this is true even when the source expressions contain non-deterministic functions (allowed under `pragma nondeterministic_schema = true`; see [Determinism Validation](determinism.md))
4. **Preserving Order**: Mutations are logged in the order they're applied to the virtual table

Replay then means: take the captured primitive and re-apply it at the module boundary (e.g. feed `mutationStatement` rows back through `vtab.update()` on the replica), not re-execute the SQL through the full DML pipeline. The atomicity of the original commit — including deferred CHECKs that were evaluated once at commit time — is preserved by replaying the transaction's writes as a unit.

### Use Cases

**Replication:**
```typescript
class ReplicatedTable extends VirtualTable {
  wantStatements = true;

  async update(args: UpdateArgs): Promise<Row | undefined> {
    // Send mutation to replicas
    await this.replicator.broadcast(args.mutationStatement!);

    // Apply locally
    return this.storage.update(args);
  }
}
```

**Audit Logging:**
```typescript
class AuditedTable extends VirtualTable {
  wantStatements = true;

  async update(args: UpdateArgs): Promise<Row | undefined> {
    // Log mutation with timestamp and user
    await this.auditLog.record({
      timestamp: Date.now(),
      user: this.currentUser,
      statement: args.mutationStatement!
    });

    return this.storage.update(args);
  }
}
```

**Change Data Capture:**
```typescript
class CDCTable extends VirtualTable {
  wantStatements = true;

  async update(args: UpdateArgs): Promise<Row | undefined> {
    // Publish change event
    await this.eventBus.publish({
      table: this.tableName,
      operation: args.operation,
      statement: args.mutationStatement!
    });

    return this.storage.update(args);
  }
}
```

The database-level event system a module feeds — `getEventEmitter()`, the auto-event path,
transaction batching, and the row-shape / table-name / row-key contract across mid-transaction
ALTER — is documented separately in [Database-Level Event System](module-events.md).

**A module that raises its own data-change events owes two more guarantees**, on top of the
as-of-delivery ones above. A module without an emitter owes nothing here: the engine's
auto-event path produces both for it.

- **`key` is the primary key projected out of the event's own row image** — out of `newRow` for
  an `insert` and an `update`, out of `oldRow` for a `delete`. Never the pre-image key of an
  update, and never a key your storage layer normalized away from the values the row holds.
- **An `update` event never moves a row.** If a write relocates a row — its key values differ
  under the primary key's own comparator, which is per-column collation- and type-aware, not
  byte identity — emit a `delete` at the old key followed by an `insert` at the new key, in
  that order, instead of one `update`. Test relocation with the same comparator (or the same
  encoded key) your storage uses to address rows, never raw value equality: under a `NOCASE`
  key, rewriting `'apple'` to `'APPLE'` moves nothing and stays a single `update`, keyed by
  the post-image. Consumers are promised the ordering but **not** adjacency, so you may
  interleave other events between the pair.

Both are what lets a listener retire a row's old identity without knowing which columns form
the key — see [Event System § Subscribing to Data Changes](usage-events.md#subscribing-to-data-changes).

## Changed columns

An `update` call carries the whole new row in `values`, and in `UpdateArgs.changedColumns` the names of the columns whose value this update changes. The engine always sends it, for `update` statements, for the `do update` arm of an upsert and for foreign key cascades. A generated column whose value moved is listed. `set x = x` gives an empty list. The field is absent for inserts and deletes. On an `update`, absent means **unknown: take every column as changed**. A direct caller may leave it out, and `@quereus/isolation` does when it writes a row whole.

The columns that are not listed hold what the statement last read, which another writer may have replaced since. What a module does about that depends on how it works:

| Module | What to do |
|---|---|
| Stores whole rows, and its reads show the latest committed row | Ignore the field. Behind `@quereus/isolation`, the layer merges the listed columns onto the committed row before it calls `update()` ([design](design-isolation-layer.md#changed-columns)). |
| Its reads show the state as of the transaction's begin | Write only the listed columns. The layer's merge finds the old row, so without this an update still puts old values back. |
| Stores or replicates each column by itself | Write only the listed columns. Another change can arrive between the layer's lookup and your write, and comparing whole rows would then record an old value as a new edit. |
| Used without `@quereus/isolation` | The list arrives with each statement. A module that buffers whole rows until commit overwrites other writers' columns unless it keeps the lists too. |

A unique key over several columns can be broken by two updates that each changed one of them. Behind the isolation layer such a row arrives without `trustedWrite`, so check it and return a `constraint` result; the commit then fails.

## Update results and REPLACE displacement

`update()` returns an `UpdateResult`. On success (`{ status: 'ok', … }`) it reports what the call actually did through `row`, plus — via two **independent, additive, optional** channels — any rows this same call displaced through `OR REPLACE` conflict resolution. A module that reports neither displacement channel behaves exactly as it would have before they existed, so those two are purely opt-in; `row` is not.

```typescript
type UpdateResult =
  | { status: 'ok'; row?: Row; replacedRow?: Row; evictedRows?: readonly Row[] }
  | { status: 'constraint'; constraint: ConstraintType; message?: string; existingRow?: Row; onConflict?: ConflictResolution };
```

- **`row`** — **whether** you return it says a row really was written or removed; **what** you return is the row you stored. Leaving it out is how you report that nothing changed — a key-not-found UPDATE/DELETE, or a conflict you resolved as IGNORE — and the executor then skips the entire post-write pipeline and emits no row downstream. So return it on every real write, on all four operations. Its contents matter for INSERT/UPDATE: `row` is `args.values` after your own coercion to the declared column logical types. **If you coerce, return the coerced row.** The executor reports `row` — not the values it handed you — to every post-write consumer: `RETURNING`, change tracking, row-time materialized-view maintenance, FK cascades, and data-change events. Returning the raw input from a coercing module makes `RETURNING` disagree with a subsequent `select` of the same row (a `json` column would report the input TEXT while the table holds a parsed JSON value). Nothing is coerced above `update()`, so your pass is the only one — you will never be handed a value you already converted. A row whose width is not the table's column count makes the executor fall back to the proposed values. For DELETE the contents are never read (the OLD image comes from the source scan), so a PK-only placeholder is fine.
- **`replacedRow`** — the row displaced at the **same primary key** by a PK-collision REPLACE (the new row landed on an occupied PK; the old row had the same PK). The executor models it as an update-in-place of that PK slot: change-tracking as `update(replacedRow → newRow)` on the INSERT path (or `delete(replacedRow)` on a UPDATE move), with foreign-key actions fired as a *delete* of the old image.
- **`evictedRows`** — rows at **other primary keys** fully removed because REPLACE resolved a **non-PK UNIQUE** conflict for this same `update()` call. Report them in **user-facing schema** (no internal/overlay columns). The executor models **each** as a full DELETE — change-tracking, row-time materialized-view maintenance, foreign-key `ON DELETE` actions (CASCADE / SET NULL / …), and a delete event — fired **before** the new row's own bookkeeping, matching the substrate's evict-then-write order.

Report `evictedRows` whenever your `update()` internally deletes a row at a different PK to resolve a secondary-UNIQUE REPLACE; otherwise those cross-cutting effects (FK cascades, change subscriptions, events, covering-MV backing maintenance) silently do **not** run for the evicted row. Detection is necessarily module-specific (each module enumerates its current rows its own way), but the maintenance and cascades are **not** — reporting the eviction lets the engine's single post-write pipeline handle them uniformly. The two channels are independent and both appear on one result when a PK-collision REPLACE also evicts on a secondary UNIQUE: resolving the PK by REPLACE does **not** exempt the row from the table's other UNIQUE constraints — check each under its own action (statement OR > constraint default > ABORT) before writing, exactly as for a non-colliding insert. The executor handles both channels on one result.

On a violation, **`onConflict`** reports the action you resolved for this conflict: the statement's `args.onConflict`, else the violated constraint's own declared default, else ABORT. Resolve it per constraint, because each UNIQUE constraint and the primary key can declare a different action. The executor raises its error from this field, so `FAIL` and `ROLLBACK` take effect and any other value is a plain constraint failure. The field is optional: if you omit it, the executor falls back to the statement's `OR` clause alone, so `insert or rollback` still works but a declared `on conflict rollback` acts as ABORT.

> **`ON DELETE RESTRICT` / `NO ACTION` enforcement for evictions.** The executor enforces FK `RESTRICT` / `NO ACTION` for an evicted row alongside the FK *actions* (`CASCADE` / `SET NULL` / `SET DEFAULT`). The substrate has already physically deleted the row by the time it reports `evictedRows`, so there is no pre-mutation point to block at; instead the executor runs the transitive RESTRICT scan **post-eviction** (the child rows it keys off remain) and, on a violation, throws — the statement-scope savepoint then rolls back, unwinding both the eviction and the writing row. A secondary-UNIQUE REPLACE that would orphan a `RESTRICT` (or default `NO ACTION`) child therefore fails the statement and leaves data unchanged, matching SQLite. Enforced on the key-based memory, direct-store, and isolation-wrapped substrates; rowid-chained backends (lamina) remain out of scope (the post-eviction transitive recursion cannot dereference the already-removed parent), mirroring the documented SET-DEFAULT recursion gap.
