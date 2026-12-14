# Determinism Validation

> **Stability: Internal** — see [Stability Tiers](stability.md#tiers).

The real invariant Quereus needs in DEFAULT / CHECK / GENERATED clauses is not
"the source expression is deterministic" — it is "the captured artifact at the
`vtab.update()` frontier is fully resolved and replayable." That invariant is
satisfied by construction: defaults and stored generated columns are evaluated
per row before reaching the module, immediate row CHECKs fire at write time so
only passing rows reach `vtab.update()`, and deferred CHECKs evaluate once at
commit (their outcome decides commit-vs-rollback for the entire transaction,
so replay-via-module-layer cannot disagree with the commit outcome).

The prohibition on non-deterministic expressions in DDL is therefore a
**stricter-than-necessary proxy** for the replay contract, not a correctness
requirement. Quereus still defaults to strict rejection, with a single opt-in to
lift the gate.

> **Deterministic does not imply synchronous.** The validators below check
> `physical.deterministic` only. A scalar subquery over a table is deterministic
> within a statement, so it passes every gate — and its emitted evaluator returns
> a `Promise`. No runtime site may skip an `await` on the strength of having
> validated determinism; doing so writes the Promise object itself into the row.
> (This was a live defect in the UPDATE generated-column recompute; regression
> coverage lives in `test/logic/41-generated-column-extras.sqllogic` § 6–8.)

## The `nondeterministic_schema` option

| Option | Type | Default | Aliases |
| --- | --- | --- | --- |
| `nondeterministic_schema` | boolean | `false` | `allow_nondeterministic_schema_expressions` |

Set programmatically or via PRAGMA:

```sql
pragma nondeterministic_schema = true;
pragma nondeterministic_schema;
-- → [{"name":"nondeterministic_schema","value":true}]
```

```typescript
db.setOption('nondeterministic_schema', true);
```

When `true`, Quereus permits non-deterministic expressions in DEFAULT, CHECK,
and `GENERATED ALWAYS AS` clauses. Capture still happens at the resolved-row
frontier: the row stored in the table (and the literal SQL produced by
`buildInsertStatement` / `buildUpdateStatement` / `buildDeleteStatement` in
`util/mutation-statement.ts`) contains the concrete value the engine
evaluated for that row.

A CHECK or assertion that calls a non-deterministic function is enforced on every write with the value the call returns then, but the optimizer never treats it as a fact about the stored rows: two rows may have passed it with different values ([optimizer-fd.md § Check-derived contributions](optimizer-fd.md#check-derived-contributions)).

The option relaxes determinism only. It does not admit an `insert`, `update` or
`delete` nested in a DEFAULT, CHECK or generated-column body: that is refused in
both modes (see [Nested writes in column bodies](#nested-writes-in-column-bodies)).

One DEFAULT is checked for determinism **unconditionally**, outside this option:
the anchor key column's default of a decomposition whose advertisement declares
`SharedKey.derivation: 'row-derived'` ([lens-default-mapper.md § The module
mapping advertisement](lens-default-mapper.md#the-module-mapping-advertisement)).
That default is not only evaluated per inserted row — it is **re-evaluated** on
every UPDATE that changes a column it reads, to decide whether the row's stored
key still matches and, when it does not, where to move the row. A
non-deterministic one would therefore relocate the row somewhere different every
time, which is a property of the declaration rather than of any one statement.
`validateKeyDerivation` (`schema/lens-compiler.ts`) refuses it at deploy in both
modes, along with a `mutation_ordinal()` call — valid only during insert-default
/ mutation-context evaluation, which is not where a re-derivation evaluates. The
same default's *insert-time* build still goes through the ordinary gate, which
the option does lift.

The option is not baked into any persisted schema; toggling it affects
validation of *subsequent* DDL/DML only — already-created tables keep
whatever expressions they were created with.

## Strict-mode behaviour (default)

**Rejected in Constraints and Defaults:**
- `random()`, `randomblob()` - Random value generation
- `date('now')`, `time('now')`, `datetime('now')`, `julianday('now')` - Current time functions
- User-defined functions marked as non-deterministic
- Any expression containing non-deterministic sub-expressions

DML in a CHECK / DEFAULT / `GENERATED ALWAYS AS` body is not a determinism
question: it is refused in both modes by the nested-write check, which runs
before the determinism check so the error names the write (see
[Nested writes in column bodies](#nested-writes-in-column-bodies)). DML inside
an assertion's `check` is refused at `create assertion` by the stored-body
check (the same one that refuses DML anywhere in a view body — see
[sql-views.md](sql-views.md)).

**Allowed in Constraints and Defaults:**
- Constant literals: `42`, `'hello'`, `true`
- Deterministic built-in functions: `upper()`, `lower()`, `abs()`, `round()`
- Column references: `NEW.price`, `OLD.quantity`
- Mutation context variables: `context.timestamp`, `context.user_id`
- User-defined functions marked as deterministic (default)

## Using Mutation Context for Non-Deterministic Values

Pass the value in via mutation context instead of calling the function directly:

```sql
-- ❌ REJECTED: Non-deterministic default
create table orders (
    id integer primary key,
    created_at text default datetime('now')  -- ERROR
);

-- ✅ ACCEPTED: Use mutation context
create table orders (
    id integer primary key,
    created_at text default timestamp
) with context (
    timestamp text
);

-- Pass the timestamp when inserting
insert into orders (id)
with context timestamp = datetime('now')
values (1);
```

## Nested writes in column bodies

A DEFAULT, a CHECK (column- or table-level) or a `GENERATED ALWAYS AS` body may
not contain an `insert`, `update` or `delete` at any depth — a scalar or `in` /
`exists` subquery, a subquery's `from` source, a data-modifying CTE, a function
argument, or a write through a view. Such a body would repeat the write for every
row it is evaluated against. `nondeterministic_schema` does not lift this; a call
to a function registered with side effects is not a nested write and stays
governed by the determinism rule alone.

The refusal (`planner/building/reject-stored-body-writes.ts`) has two arms that
share one message, `<subject> contains a(n) <VERB> on '<target>'`:

- **Declaration** — an AST walk (`findNestedWrite` in
  `schema/declaration-calls.ts`) at `create table`, `alter table … add column`
  (its default, generated body and inline checks), `alter table … add constraint
  … check`, and `alter table … alter column … set default`; `apply schema` runs
  those statements, so it is covered by them; a `declare logical schema` table,
  which `apply schema` compiles into a lens instead, is checked when it is applied
  (`validateLogicalDeclaration` in `schema/lens-compiler.ts`). It runs at plan-build for the
  `alter table` forms, so the existing-row check scan and the per-row backfill
  never evaluate the body. It names the target as written — a view's name for a
  write through a view.
- **Write** — a plan walk wherever a column body is built for a write (the
  INSERT default projection, the NOT NULL default substitution, CHECK compilation,
  every generated-column build, and the view-write envelope checks and shared-key
  default). This catches a body that never met the declaration arm: one saved
  before it existed, or loaded through `importCatalog`. It names the base table.
  One of those sites is **conditional**: a NOT NULL column's DEFAULT is built only
  for a statement whose conflict action could substitute it (`buildNotNullDefaults`
  in `planner/building/constraint-builder.ts`), so a stored body-write in such a
  default is refused by this arm only on those statements. Nothing becomes
  runnable — a default that is not built is never evaluated — and the INSERT
  default projection still refuses the same body unconditionally when the column
  is omitted.
  A foreign key's `on delete` / `on update set default` cascade inlines the child
  column's default into its own `update` rather than building it as a default, so
  that statement's assembly (`fkChildWriteHead` in `runtime/foreign-key-actions.ts`)
  applies the declaration arm's AST walk to the default instead.

## Physical Properties System

Determinism is tracked through the `PhysicalProperties` system:

```typescript
interface PhysicalProperties {
    deterministic: boolean;  // Same inputs → same outputs
    readonly: boolean;       // No side effects
    idempotent: boolean;     // Safe to call multiple times
    constant: boolean;       // Directly produces constant result
}
```

**Propagation Rules:**
- A function node marks `deterministic: false` unless the registry sets
  `FunctionFlags.DETERMINISTIC`
- Properties propagate bottom-up through the expression tree
- Parent nodes inherit the most restrictive properties from children

**User-Defined Functions:**
```typescript
// Non-deterministic UDF
db.createScalarFunction("my_random",
    { numArgs: 0, deterministic: false },
    () => Math.random()
);

// Deterministic UDF (default)
db.createScalarFunction("my_upper",
    { numArgs: 1, deterministic: true },  // or omit (defaults to true)
    (text) => String(text).toUpperCase()
);
```

## Validation Timing

All determinism rejection sites described below are skipped when
`nondeterministic_schema = true`. The bind-parameter / column-reference
pre-walks, the CHECK / generated-column function-resolution walk and the
nested-write walk remain active in both modes (those are scope, resolution and
side-effect checks, not determinism checks). Like the other declaration gates,
the nested-write walk does not run on catalog reload; a reloaded body holding a
write is refused by the write-time arm the first time a write builds it (see
[Nested writes in column bodies](#nested-writes-in-column-bodies)).

**CREATE TABLE:**
- DEFAULT expressions are rejected if they reference bind parameters
  (`?`, `:name`) or a **bare** table column; both are detected via an AST
  pre-walk before expression building. A `new.<column>` reference is the
  exception — it explicitly reads a sibling value the INSERT supplies, so it
  passes the pre-walk and its build/determinism check is deferred to INSERT
  time (no row scope at CREATE TABLE), alongside the deferrals for
  mutation-context identifiers and self-referencing subqueries. A second,
  scope-aware pre-walk (the generated-column reference classifier) rejects,
  at any subquery depth and with or without a mutation context, a qualified
  reference to the row through its own table name (`t.b`, `main.t.b`) and a
  qualifier nothing binds (`zz.x`, `old.x`, `context.<name>` of an undeclared
  variable) — neither can resolve at INSERT time.
- DEFAULT expressions are then built and rejected if their physical
  `deterministic` property is false (e.g. `random()`).
- CHECK constraints are walked at DDL time. Every function call must
  resolve in the registry the way the write-time build resolves it (by name
  and argument count, falling back to a variadic registration; a window call
  against the window-function registry; a subquery's `from f(…)` to a
  table-valued function), and an aggregate call is rejected
  outside a subquery, since the body is evaluated per row — these hold in
  both `nondeterministic_schema` modes, so `check (nosuchfn(a) > 0)` or
  `check (abs(a, a) > 0)` is refused at CREATE TABLE instead of failing
  every later write. In strict mode each call must additionally be marked
  `DETERMINISTIC`. Bind parameters (`?`, `:name`) are rejected too. Column
  and table references inside CHECK predicates are validated at
  INSERT/UPDATE time, when the row scope exists — so a subquery naming a
  table created later is accepted.
- `GENERATED ALWAYS AS` expressions are walked the same way CHECK constraints
  are — an AST pass over function calls, not a build through the full
  expression pipeline, since a generated body is written in terms of the
  table's own columns and cannot be resolved against a scope this early.
- All three gates run on the **authoring** statement only, never on catalog
  reload. `nondeterministic_schema` is a session option, so a table declared
  while it was on must still open in a session that has it off; validating on
  reload would fail the whole catalog open instead of the one write that
  cannot be satisfied.

`ALTER TABLE … ALTER COLUMN … SET DEFAULT` routes the new default through the
**same** validator (`SchemaManager.validateAlterColumnDefault`): bind
parameters / bare columns / own-table and unbound qualified references /
non-determinism are rejected at `ALTER` time, and a
`new.<column>` default is accepted with the build/determinism check deferred to
INSERT time. `ALTER TABLE ADD COLUMN` routes its default through the same shared
validator (`SchemaManager.validateAddColumnDefault`, at plan-build time), so a
non-foldable but deterministic default (including `new.<column>`) is accepted.
A literal / NULL default is bulk-written to every existing row by the module's
`addColumn` (the fast path). A non-foldable default is **backfilled per existing
row**: the planner compiles it against the table's *existing* columns as the
"supplied" row (the same `buildRowDefaultScope` the single-source INSERT and
view-write key default use) and hangs the scalar on the `AlterTableNode`; the
emitter installs a row slot over each existing row and passes a per-row evaluator
to `module.alterTable`, so `new.<column>` resolves to the existing row's sibling.
Each module applies the evaluator while appending the column, staging locally
(memory builds a new tree, the store accumulates a batch) and publishing only after
every row migrates, and enforces the column's NOT NULL on the produced value before
commit.

`ALTER TABLE ADD COLUMN … GENERATED ALWAYS AS (…)` takes that **same** per-row route:
`buildAddColumnBackfill` sources its scalar from the `generated` clause when there is
one, so a generated column added to a populated table is computed for the existing
rows. The generated arm does not build its own scope: it hands the body to
`planner/building/generated-column-scope.ts`, the one builder every write site shares
(see below), so the ALTER accepts exactly the spellings a later write accepts. The
DEFAULT arm keeps `buildRowDefaultScope`. Beyond that, three differences from the
DEFAULT arm, all of them forced by a generated column having no stored `defaultValue`:

- It is **never** folded to a bulk-written literal — even `generated always as (2)` is
  evaluated per row, since there is no `defaultValue` for the module to write.
- Determinism is checked with `validateDeterministicGenerated` (message: *GENERATED
  ALWAYS AS for column …*) rather than the DEFAULT validator, and the shared
  `validateAddColumnDefault` pre-check is skipped — it rejects bare column references,
  which a generated expression is written with by definition.
- Unresolvable and self-referencing names are pre-flighted by
  `validateAddColumnGeneratedRefs` (`schema/table.ts`) before the compile, so they get
  the same two messages `CREATE TABLE` gives (*Column 'x' referenced by generated column
  …*, *Cyclic dependency in generated columns …*) instead of a generic `Column not
  found`. The emitter's own `withGeneratedColumnGraph` rebuild still runs, so the
  pre-flight only moves those rejections earlier.

An evaluator's presence — not the kind of DEFAULT written — is what each module's "NOT
NULL needs a value source" gate keys on, so a mandatory generated column is accepted on
a non-empty table and filled per row.

CHECK enforcement splits by value-source kind:

- **Literal / NULL default** — new CHECK constraints are validated against the
  backfilled rows by a post-`alterTable` scan, reverting the column add on a
  violation.
- **Per-row source (non-foldable default or `GENERATED ALWAYS AS`)** — each column-level CHECK is compiled at
  plan-build time (against the existing columns plus the new column) and evaluated
  *inside the per-row backfill hook* against `[...existingRow, backfilledValue]`,
  mirroring the per-row NOT NULL path. A violating row throws mid-loop, so the
  module's staged tree/batch is discarded before publication and the catalog is
  never mutated — no separate revert needed. The post-scan is skipped here (it
  would read a stale pre-backfill snapshot). Truthiness matches write-time CHECK
  semantics (fails on `false`/`0`, passes on truthy/NULL), and the new column's
  declared collation is carried into the predicate so comparisons resolve the same
  collation as at write time.

**Where the inline constraints end up.** All three kinds declarable inline on the
added column — UNIQUE, CHECK, FOREIGN KEY — are synthesized into the equivalent
*table-level* `AST.TableConstraint` over the new column (the three
`extractColumnLevel*` helpers in `schema/constraint-builder.ts`) and handed to
`module.alterTable({ type: 'addConstraint', constraint })`, one call each, in the
order UNIQUE → CHECK → FK. That is the **same** path `ALTER TABLE ADD CONSTRAINT`
takes, so the *module* owns the constraint exactly as it owns one written in `CREATE
TABLE`. Ownership is what makes it durable: every later structural ALTER (`DROP
COLUMN`, `RENAME COLUMN`, …) asks the module for the new table schema and installs
that answer in the catalog verbatim, so a constraint merged only into the engine's
catalog copy is dropped on the floor by the next one — silently, with bad data
accepted afterwards. Consequences of routing through the module:

- Existing-row validation is the module's for UNIQUE and FK (`addConstraint`
  re-validates both); for CHECK it is the engine's, run before the module is
  dispatched to — the literal-default CHECK scan above and `ADD CONSTRAINT … CHECK`
  share one helper, `validateChecksOverExistingRows`, so the module's CHECK arm is
  a schema append. The memory and store modules both call the
  shared `validateAddedForeignKeyOverExistingRows`, so the ADD COLUMN and ADD CONSTRAINT
  paths cannot drift. FK validation is MATCH SIMPLE (a fully-non-NULL backfilled
  value with no matching parent aborts; NULL satisfies) and pragma-gated (`pragma
  foreign_keys = false` skips the scan, leaves the new key unverified, and defers
  enforcement to later writes). It is
  correct for a self-referential FK and for the parent-absent case, both of which
  make every fully-non-NULL backfilled row an orphan.
- The engine still rejects a **conflicting child/parent collation** on the FK itself,
  before the module call, mirroring `runAddConstraintViaModule` — a pure schema check,
  so a rejected ALTER never reaches the module's persistence side effects.
- An unnamed constraint is auto-named by the **same** convention the `CREATE TABLE`
  spelling uses: `_check_<column>`, `_uc_<column>`, `_fk_<table>_<column>`. (The CHECK
  and UNIQUE names are set by the extractors, because the table-level `ADD CONSTRAINT`
  convention would otherwise name a CHECK `_check_<n>` — see below.) A name already
  taken — by another auto-name in the same statement or by a constraint already on the
  table — gets a deterministic collision-only `_<N>` suffix (`_check_b_2`), so the
  auto-name still addresses exactly one constraint. Non-colliding names are unchanged.

The table-level `ALTER TABLE … ADD CONSTRAINT` forms mint deterministically too, from
the table's current constraint names — one case-folded namespace across CHECK / UNIQUE
/ FOREIGN KEY, the same namespace `DROP CONSTRAINT` resolves in:

- An unnamed **FOREIGN KEY** takes the same `_fk_<table>_<cols>` mint and the same
  collision-only `_<N>` suffix as above, so `ALTER TABLE c ADD FOREIGN KEY (x) …` onto
  a column that already carries an unnamed key mints `_fk_c_x_2` rather than a second
  `_fk_c_x`. An unnamed **UNIQUE** takes `_uc_<cols>` the same way.
- An unnamed **CHECK** is named `_check_<n>`, where `n` starts at the number of CHECKs
  already on the table — the position it is appended at, so the name equals the
  `_check_<index>` label its violation reports — and is bumped upward until the name is
  free. The index bumps rather than taking a `_<N>` suffix (which on this base would
  read `_check_1_2`), and it is seeded from the count rather than scanned from zero — a
  table whose only CHECK is user-named mints `_check_1`, not a now-free `_check_0`.
  Bumping is what keeps a `DROP CONSTRAINT _check_0` (which shrinks the count) from
  making the next unnamed add re-mint the still live `_check_1`. `CREATE TABLE` names a
  table-level CHECK by the same rule (`n` = its position after the column-level
  CHECKs), and the shared mint is `mintTableCheckConstraintName` (`schema/table.ts`).
- The `ADD CONSTRAINT` emitter names an unnamed constraint once, before dispatching to
  the module (`nameAddedTableConstraint`), so the engine's pre-dispatch guards and
  existing-row scan, the module, and any wrapping layer all see one name.
- Any failure from the materialization onward goes through `revertAddColumn`: each
  CHECK / FK the module already accepted is handed back via `dropConstraint` (newest
  first), then the column is dropped, the batched events are un-remapped, and the
  original catalog entry is restored — so a violation leaves the table exactly as it
  was. An inline UNIQUE needs no explicit hand-back; both modules prune a UNIQUE over
  a dropped column.

> **Why validation runs against a column-only schema.** The optimizer trusts a
> DECLARED constraint as a proven invariant, which makes each existing-row validator
> fold away its own work if the new constraint is already live during the pass:
> - The FK validator issues a `NOT EXISTS` correlated subquery (the same form `ADD
>   CONSTRAINT` uses). The decorrelator may materialize it as an anti-join, which
>   `ruleAntiJoinFkEmpty` folds to `EmptyRelation` under the inclusion dependency
>   `child.fk ⊆ parent.pk`.
> - The literal-default CHECK scan issues `select 1 from <t> where not (<check>)`. A
>   declared CHECK `<p>` seeds a domain constraint on the scan, so `ruleFilterContradiction`
>   folds `where not (<p>)` to `EmptyRelation` (the domain `<p>` and predicate `not <p>`
>   are jointly unsatisfiable).
>
> Either fold makes validation trust the very invariant it is checking and silently admit
> a violating row. So ADD COLUMN registers the new **column with only the pre-existing
> (already-proven) constraints** — a `columnOnlySchema` omitting every new constraint —
> live for the whole validation window; each module holds its new constraint in its own
> cached schema until that constraint's validation passes, and the catalog learns of them
> only from the final schema published after the last one lands. The live schema the
> planner reads during validation therefore declares nothing new to fold against, so the
> validators read the freshly-backfilled column directly and surface real violations.
> This mirrors `ADD CONSTRAINT`, which likewise validates before swapping the constraint
> into the live schema.

**INSERT/UPDATE:**
- DEFAULT expressions validated when building row expansion
- CHECK constraints validated when building constraint checks (full
  column-scope resolution happens here)
- `GENERATED ALWAYS AS` expressions validated when building the generated
  column projection (INSERT), the `ON CONFLICT ... DO UPDATE` recompute,
  the assignment chain (UPDATE), or the ADD COLUMN backfill (`ALTER TABLE ADD
  COLUMN`, at plan-build — see above). All four compile the stored body through
  `planner/building/generated-column-scope.ts`, so the determinism check — and
  the set of accepted column spellings — is one decision, not four

**ALTER TABLE ADD CONSTRAINT:**
- Validation deferred to first INSERT/UPDATE (constraints may reference NEW/OLD)

## See Also

- [Runtime Documentation](runtime.md) - Execution model and context system
- [Module Authoring Guide](module-authoring.md) - Module-side mutation contract
- [Transactions](sql-txn.md) - Commit, rollback, and the replay contract
