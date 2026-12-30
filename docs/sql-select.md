# SQL Queries — SELECT, Clauses & Expressions

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

Part of the [Quereus SQL Reference](sql.md) — see [Topic documents](sql.md#topic-documents) for the full map.

## Topic documents

| Document | Covers | Written for |
| --- | --- | --- |
| [WITH Clause (Common Table Expressions)](sql-select-cte.md) | CTE syntax and visibility, data-modifying CTEs, recursive CTEs and their semi-naïve evaluation, materialization hints, and common patterns. | A user writing `with` queries, or an engine developer changing CTE planning. |

## Query expressions

A **query expression** is anything that produces a relation. Quereus accepts
the same five forms at every relation-producing site:

| Form                                 | Notes                                                         |
| ------------------------------------ | ------------------------------------------------------------- |
| `SELECT …`                           | The canonical relational query.                               |
| `VALUES (…), …`                      | A literal row set. Body-supplied / binding-site names apply.  |
| `INSERT … RETURNING …`               | DML re-projected through `RETURNING`.                         |
| `UPDATE … RETURNING …`               | DML re-projected through `RETURNING`.                         |
| `DELETE … RETURNING …`               | DML re-projected through `RETURNING`.                         |

Each of these may appear at any **relation site**:

- Top-level statement
- FROM-clause subquery source (`… FROM (<query-expr>) AS t [(cols)]`)
- Scalar / row subquery (`(<query-expr>)`)
- `IN (<query-expr>)` and `NOT IN (<query-expr>)`
- `EXISTS (<query-expr>)`
- Compound legs (`<query-expr> UNION [ALL] | INTERSECT | EXCEPT | DIFF <query-expr>`), where
  either leg may itself be a parenthesized query expression (see the set-operation section)
- CTE body (`WITH cte(cols) AS (<query-expr>) …`)
- View body (`CREATE VIEW v[(cols)] AS <query-expr>`)

**RETURNING is required for DML at non-top-level positions.** The outer
position consumes a relation, so a `RETURNING`-less DML is rejected at parse
time outside top-level.

**All five forms run at every relation site**, with one exception: DML
(`INSERT/UPDATE/DELETE … RETURNING`) is rejected as a view body. A view
re-evaluates on every reference, and replaying a write per read is incoherent
with view semantics; the mutation belongs in the statement that references
the view, not in the view body. The rejection fires at view-creation time.

**Run-once + full-drain contract for impure subqueries.** When a DML appears
in scalar / `IN` / `EXISTS` position, the runtime applies two contracts that
do not apply to pure inners:

- **Full drain.** The emitter consumes every row of the inner iterator —
  no short-circuit on first row (`scalar`), on match (`IN`), or on
  `EXISTS = true`. The pure-inner optimization survives unchanged.
- **Run once per statement execution.** If the outer expression is
  re-evaluated (correlated subquery, per-row scan), the inner DML executes
  exactly once and subsequent evaluations replay the memoized result.

**`LIMIT` over a writing source drains too.** The same rule covers a `LIMIT`
whose source subtree carries a write — most visibly a DML FROM-subquery,
`select … from (insert … returning …) limit n`. The `LIMIT` caps how many rows
the query RETURNS; it does not cap how many rows the statement WRITES. Once the
limit is reached the emitter stops yielding but keeps consuming the source, so
the DML runs to completion — including under `LIMIT 0`, which returns nothing
and still performs every write. A row count that is rejected (NULL, negative —
[§3.6](#36-limit-and-offset-clauses)) is the opposite case: the error is raised
before the source is first pulled, so the write never starts. This matches what a data-modifying CTE already
does (`test/logic/13.6-cte-dml-runs-once.sqllogic`) and what PostgreSQL does for
data-modifying CTEs. Pinned end-to-end in
`test/logic/01.9.1-limit-over-dml-subquery.sqllogic`. The gate asks whether the
whole source *subtree* writes, not whether its immediate child does, so an outer
`LIMIT` over an inner `LIMIT` over a DML drains through both.

A `LIMIT` over a **pure** source keeps its early stop, and stops precisely: it
pulls exactly `offset + limit` rows and never asks the source for the row past
the last one it emits (`test/runtime/early-stop-consumption.spec.ts`).

*Scope.* "Runs to completion" means *when the statement is run to completion* —
`exec()`, or an iteration that reaches the end of the result. Abandoning the
iteration early stops the writes with it, because the engine is lazy end to end:
a caller that reads one row of `select … from (insert … returning …) limit 5`
and breaks has performed one insert. That is not specific to `LIMIT` — the same
caller breaking out of the same statement *without* a `LIMIT` gets the same one
insert. `LIMIT 0` is the exception in the other direction: it drains on the first
`next()`, so every write happens before the caller can abandon anything.

All of these contracts are gated by `physical.readonly === false` on the inner
subtree, so pure inners are unaffected. See `docs/runtime.md` for the
emitter-level mechanics.

**Conflict resolution does not propagate inward.** An outer
`INSERT OR REPLACE … (insert into inner … returning …)` does not flow its
`OR REPLACE` into the inner DML — each DML carries its own
`onConflict` from its own AST.

**Limitation: per-row DML in an outer DML is not supported.** Expressions
of the form `update outer set x = (insert into inner … returning y)` where
the scalar subquery is evaluated *per row of an outer DML* are not yet
supported. The ordering semantics (does the inner see the outer's mid-flight
writes?) are subtle and the engine errs on the side of refusing rather than
guessing. Use a CTE pre-pass or a two-statement form instead.

**Column naming for unnamed bodies.** When a `VALUES` (or any other form
without explicit projection aliases) appears at a site that binds columns,
the precedence is:

1. Binding-site column list — `(VALUES (…)) AS t(a, b)`, `WITH t(a, b) AS …`,
   `CREATE VIEW v(a, b) AS …` — wins absolutely.
2. Body-supplied names — SELECT/RETURNING aliases or column refs. `VALUES`
   has none.
3. Synthesized fallback — `column_0`, `column_1`, … (today's default).

Persistent named relations (top-level CTE bodies, view bodies) with neither
binding-site nor body-supplied names silently fall back to the synthesized
form; they do **not** error.

## 2.1 SELECT Statement

The select statement retrieves data from one or more tables or views.

**Syntax:**
```sql
[ with [recursive] with_clause[,...] ]
select [distinct | all] select_expr [, select_expr ...]
[ from table_reference [, table_reference...] ]
[ where condition ]
[ group by expr [, expr...] ]
[ having condition ]
[ order by expr [asc | desc] [, expr [asc | desc]...] ]
[ limit count [offset skip] | limit skip, count ]
[ union [all] select_statement ]
+| [ intersect select_statement ]
+| [ except select_statement ]
+| [ diff select_statement ]
[ with schema schema_name [, schema_name...] ]
[ with defaults (column = expr [, ...]) ]

select_expr:
  { * | table.* | expr [ [as] alias ] [ with inverse (column = expr [, ...]) ] [ with column tags (key = literal [, ...]) ] }
```

**Options:**
- `with clause`: Common Table Expressions (CTEs) for temporary named result sets
- `distinct`: Removes duplicate rows from the result set
- `all`: Includes all rows (default behavior)
- `select_expr`: Column expressions to be returned; `*` for all columns. A result column may carry two trailing core-`select` extensions, in either order: `with inverse (...)` supplying authored write-back expressions for updatable-view write-through (see [Result-column inverses](#result-column-inverses-with-inverse) below), and `with column tags (...)` attaching informational metadata to that one output column (see [Result-column tags](#result-column-tags-with-column-tags) below)
- Output columns follow the written select-list order, with each `*` / `table.*` expanded in place — `select v, * from t` returns `v` followed by every column of `t` (including `v` again, disambiguated), not the star's columns first. This holds for grouped queries too (see [§3.3 GROUP BY Clause](#33-group-by-clause)).
- `from`: Tables, views, or subqueries to retrieve data from
- `where`: Filters rows based on a condition
- `group by`: Groups rows that have the same values
- `having`: Filters groups based on a condition
- `order by`: Sorts the result set
- `limit/offset`: Restricts the number of rows returned
- `union`/`intersect`/`except`/`diff`: Set operations combining two result sets
- `with schema`: Specifies an ordered search path for resolving unqualified table names (see [§2.1.1 Schema Search Path](#211-schema-search-path-with-schema))
- `with defaults`: Trailing clause binding the whole query expression; declares per-column omitted-insert defaults for updatable-view write-through (see [Insert defaults](#insert-defaults-with-defaults) below)

**Set operations:**
- `union all`: Concatenation (bag semantics)
- `union`: Union with deduplication (set semantics)
- `intersect`: Common rows (set semantics)
- `except`: Rows in left not in right (set semantics)
- `diff`: Symmetric difference = (A except B) union (B except A) (set semantics)

**Parenthesized operands.** A parenthesized query expression `( <query-expr> )` is a
valid operand on **either side** of a set operation, and equally as a view body, CTE body,
or top-level query — so `(select 1) union (select 2)`, `(A union B) union (C union D)`, and
`create view v as (select 1) union (select 2)` all parse. The inner expression is a full
query expression: it may carry its own `WITH`, a nested compound, and its own trailing
`ORDER BY` / `LIMIT` (which bind **inside** the parentheses). Redundant grouping collapses:
`(select 1)` ≡ `select 1`, and a simple `(select 1) union (select 2)` carries the same AST
as the unparenthesized `select 1 union select 2`.

**Clauses of one operand.** `with`, `with schema`, `order by`, `limit` and `offset` written inside an operand's parentheses apply to that operand only, on either side:

```sql
-- the three oldest open orders and the newest closed one
(select id from open_orders order by placed limit 3) union all (select id from closed_orders order by placed desc limit 1)
```

- An `order by` inside an operand decides which rows its `limit` keeps, not the order of the combined result. For that, write `order by` after the last operand, outside the parentheses.
- Without parentheses, the clauses after the last operand belong to the whole set operation, also when that operand starts with `with`: `a union all with n as (…) select … from n limit 3` returns three rows. A `with schema` is not accepted there; write it after the first operand, where it covers all of them.
- A statement that starts with a parenthesis takes no clause after its last operand. Put the set operation in a CTE and sort or limit the query that reads it: `with u as ((A) union (B)) select * from u order by 1`.

> **Note (associativity):** Parenthesized operands group **as written** (left-associative):
> `(A) union (B) union (C)` evaluates as `(A union B) union C`. Unparenthesized chains keep
> their existing **right-leaning** grouping: `A except B union C` evaluates as
> `A except (B union C)`, not `(A except B) union C`. Parentheses are the escape hatch — use
> them (or CTEs/subqueries) to force a specific left-to-right evaluation order.

**Trailing clauses.** The last `order by`, `limit` and `offset` of a set operation apply to the combined result. They may name:
- in `order by`, the output columns, by position or by name without a table name. An output column wins over a column of an enclosing query with the same name. `limit` and `offset` are read before any row, so they cannot use an output column;
- parameters, positional or named;
- a column of an enclosing query, written with its table name: `(select amount from orders union all select amount from returns order by abs(amount - c.target) limit 1)` inside a query over `c`. Without the table name it is an error, because `order by target` would sort by a constant. The `limit` and `offset` of a recursive `with` member also accept it without the table name.

A column of an operand's own table that is not an output column is not visible there.

### Set-operation membership columns

Between a set-operation keyword (`union [all]` / `intersect` / `except`) and its right
leg, a compound may expose **membership columns** — a clean `{true,false}` NOT NULL flag
per branch telling you whether the result tuple is a member of that immediate operand of
the binary combinator (the row analogue of the join [existence column](#existence-columns-on-outer-joins)):

```sql
-- which branch(es) did each result row come from?
select id, x, inA, inB
from a union exists left as inA, exists right as inB select id, x from b;
```

- The clause sits **after the operator keyword (and any `all`) and before the right leg**.
  `exists left as <name>` names the leg already parsed before the operator; `exists right
  as <name>` names the operand that follows. Comma-separated; either or both may be
  exposed. `exists` here is **always** followed by `left` / `right` — never `(` — so one-token
  lookahead distinguishes it from the `exists (<subquery>)` predicate (which never legally
  begins a compound leg). This is additive grammar — it occupies previously-unused space and
  breaks nothing.
- Applies to `union` / `union all` / `intersect` / `except`. **Rejected on `diff`** (symmetric
  difference desugars to `(A except B) union (B except A)`, so branch membership is ambiguous
  over the two `except`s).
- The flag is derived **at the combinator** by a per-branch semijoin probe over the operand
  *data* relations (`inA ≡ tuple ∈ A`), never stored in a branch (a stored flag would re-enter
  the union schema and dedup, perturbing set identity). For `union all` the probe is against a
  set, so the flag is the boolean "present ≥ once". `except` reads `inLeft = true, inRight =
  false`; `intersect` reads all flags `true`.
- The binary combinator always names its **own** two operands; the n-way case is covered by
  **nesting** (no global positional "middle branch" naming).
- **Writable (binary, non-nested).** A membership column **is** the branch presence, so
  *writing* it drives the branch's existence — `set inB = true` over a row absent from B
  inserts it into B; `set inB = false` over a row in B deletes the matching B row; **both
  false** removes the row from the view. For `except` (`A except B`), `set inRight = true`
  inserts into B (pushing the row out of the view) and `set inLeft = false` deletes from A;
  for `intersect`, `set inB = false` deletes from B (dropping the row). A membership value
  must be a boolean literal. Data-column writes and `delete from`s **fan out** to every
  branch the row is a member of (via the runtime membership probe); `insert into` routes by
  the supplied flags (a true flag inserts into that branch). `column_info` reports each
  column `is_updatable = 'YES'` with null base (writable through an *effect*, not a base
  mapping). Nested / n-way set-op writes and non-literal membership values are deferred.
- **Flag-less predicate-honest writes (the preferred surface).** A flag-less set-op body
  whose legs carry *regular projected columns* — plain base columns plus literal
  **discriminators** (`'red' as kind`) — is writable WITHOUT any `exists … as <flag>`
  column: a flat `union all` of literal-discriminator legs (and a binary `intersect` /
  `except`) routes INSERT to, and fans DELETE / data-UPDATE across, the legs each row is
  consistent with — decided at plan time by the leg's σ-facts + literal discriminators
  (`checkSatisfiability`). The literal discriminators are **read-only** (a `set kind = …`
  is `no-inverse`); plain data columns are writable. This coexists with — and is preferred
  over — the `exists`-membership path above. See
  [docs/view-updateability.md](view-updateability.md) § Set Operations.

**Examples:**
```sql
-- Basic select with where clause
select id, name, age from users where age > 21;

-- Select with join
select u.name, o.product 
  from users as u
  inner join orders as o on u.id = o.userId
  where o.status = 'shipped';

-- Group by with aggregates
select department, count(*) as employeeCount, avg(salary) as avgSalary
  from employees
  group by department
  having count(*) > 5
  order by avgSalary desc;

-- With CTE and union
with active_users as (
  select * from users where status = 'active'
)
  select name, email from active_users where age < 30
  union all
  select name, email from premium_users where subscriptionStatus = 'paid';

-- Symmetric difference (DIFF)
select value from set_a
diff
select value from set_b
order by value;

-- Table equality check using DIFF
select not exists(
  select * from (
    select * from a
    diff
    select * from b
  )
) as tables_equal;

-- Query with explicit schema search path
select * from users, orders
with schema sales, main;
```

### Result-column inverses (WITH INVERSE)

A result column may carry a trailing `with inverse (column = expr, ...)` clause — a
**core `select` extension**, not a view-only feature — that supplies authored write-back
expressions for [updatable-view](sql-views.md#29-updatable-views) write-through. Each assignment names
a base column of the FROM sources and gives the expression that computes it from the
written view row, referenced through the mandatory `new.` qualifier:

```sql
-- target names the BASE column (code5); new.* names the OUTPUT column (code)
select
  case code5 when 'A1' then 'A' when 'A2' then 'A' end as code
    with inverse (code5 = case new.code when 'A' then 'A1' end),
  first || ' ' || last as full_name
    with inverse (first = substr(new.full_name, 1, instr(new.full_name, ' ') - 1),
                  last  = substr(new.full_name, instr(new.full_name, ' ') + 1))
from people;
```

- Upgrades an otherwise **read-only computed column** to writable on both `update` and
  `insert` (a registry-invertible column such as `v + 1` is writable on `update` only; the
  authored inverse is the hook that also makes the column insertable).
- Targets must be base columns of the FROM sources; every `new.*` reference must be an
  output column of the select. Both are **validated at build time wherever the clause
  appears**, so a typo fails loudly even when the relation is never written through.
- Because the clause lives on the core `select`, it parses at every relation site — view
  bodies, CTE bodies, subqueries-in-`from`, and lens bodies — and is **inert metadata
  until the relation is an actual write target**.
- An inverse expression's `new.` references are **inert to schema-rename propagation**:
  they name the enclosing select's output row, so neither renaming a real table called
  `new` (or one of its columns) nor dropping it touches or is blocked by them. They follow
  exactly one thing — a shift of the enclosing select's **own published output name**
  (e.g. `alter table … rename column` moving a bare passthrough projection's name), and
  that shift stops at a nested select's own `with inverse` clause, whose `new.` refs
  track the nested outputs instead. Table and column references inside an inverse
  expression's *subqueries* propagate normally.

See [vu-inverses.md § Authored inverses](vu-inverses.md#authored-inverses-with-inverse)
for the law treatment (PutGet / GetPut) and the per-shape consumption.

### Result-column tags (WITH COLUMN TAGS)

A result column may carry a trailing `with column tags (key = literal, ...)` clause — **informational metadata describing that one output column**, with the same shape and the same meaning as the `with tags (...)` a table column already carries. It lets a view say in its own body what a computed column holds, so the description cannot drift from the column it describes:

```sql
create view FenceLayout as
  select post_spacing with column tags (unit = 'm'),
         run_length * 3.28084 as run_length_ft with column tags (unit = 'ft')
  from Fences;
```

- The engine **never interprets** a tag. A free-form key is carried verbatim. A reserved `quereus.*` key is validated against the registry at the `result-column` site — where **no** reserved key is legal — so a mis-sited reserved key fails loudly instead of sitting silently inert (see [schema-rename-detection.md § Build-time paths](schema-rename-detection.md#reserved-tag-validation-on-the-declarative-path)). Validation is eager and position-independent: it runs when the projection is built, which for a view or materialized view body is at `create view` / `create materialized view` — the body is planned there anyway, to check an explicit column list's arity and reject a DML body. So a mis-sited key is refused by the authoring statement, unlike the view's own `with tags`, which is only checked lazily on the write path.
- Because the clause lives on the **core select**, it parses at every relation site — view bodies, CTE bodies, subqueries in `from`, lens bodies, and a DML `returning` list — and is inert everywhere: nothing in the planner reads it. On a `returning` list the reserved-key check above does not run either (a `returning` column list is built by each DML statement rather than by the shared projection builder), so a `quereus.*` key written there is accepted and ignored instead of refused; `with inverse` on a `returning` column is unvalidated for the same reason.
- Both result-column clauses may stand on one column, in **either authored order**, each at most once (a repeat is a parse error naming the clause). The emitter renders them in one canonical order, `with inverse` then `with column tags`, whatever order they were written in.
- `*` and `t.*` **reject** the clause (a star names no single output column), with a diagnostic naming it.
- An empty list `with column tags ()` is accepted and equivalent to no clause; the emitter omits it, as it does every other empty tag list.
- The tags live in the body AST and its rendering only. `schema()` / `column_info` / `view_info` do **not** report them as column metadata.
- A result-column tag rides a schema rename: the rename walkers rewrite a view body in place and the stored text is re-rendered from that AST, so the clause stays on the column it was written on (see [sql-alter-rename.md](sql-alter-rename.md)).

**Why `with column tags` and not the bare `with tags`.** The bare spelling is already taken at that position. A view's own trailing `with tags (...)` is parsed immediately after its body, and when the body has no `from` — `create view v as select 1 as a with tags (p = 't')` — that is the very position a result-column clause would occupy, with the body's column list parsed first. A bare result-column clause would therefore capture the view's own tags. That is not a matter of taste: a view's tags are **persisted as rendered DDL and reparsed when the database is reopened**, so moving the reading would silently relocate the stored view tags of every existing database. Each clause keeps its own spelling, and both may stand on one statement:

```sql
create view v as select 1 as a with column tags (unit = 'm') with tags (purpose = 'test');
--                                ^ the column's                ^ the view's
```

A view-level tag on a `from`-less body is still written exactly where it is written today — trailing, or via `alter view v set tags (...)`. The cost of the split is a poor diagnostic for the wrong spelling: `select a as b with tags (u = 'm') from t` reports a confusing leftover-`WITH` error, because the result-column parse must leave a bare `with tags` for a possible DDL owner.

> **NOTE (accepted tradeoff):** a result-column tag is part of the body text, so editing one changes a view's rendered body and a materialized view's `bodyHash` — the declarative differ then recreates the view / rebuilds the materialized view. That is the price of the body being the view's single source of truth; a named table constraint avoids it only because it has a separate `set tags` diff channel, and a result-column tag has none by design. Revisit if materialized-view rebuilds on tag-only edits become a real cost.

### Insert defaults (WITH DEFAULTS)

A query expression may carry a trailing `with defaults (column = expr, ...)` clause — bound
to the **whole compound**, after `order by` / `limit` and before any DDL-level `with tags`
— declaring per-column **omitted-insert defaults** for [updatable-view](sql-views.md#29-updatable-views)
write-through. Like `with inverse`, it is a clause of the **core select**, not a view-only
construct:

```sql
create view NewUsers(uid, label) as
  select id, name from Users
  with defaults (created = epoch_ms('now'));

insert into NewUsers (uid, label) values (7, 'Bob');   -- created defaults to epoch_ms('now')
```

- Each entry names a base column the view projects away (the dominant case) or a
  `base`-lineage view column, and supplies a **self-contained** expression (literals,
  function calls, subqueries — it cannot reference the inserted row's columns; that rule
  is documented, not rejected at create time, and schema-rename propagation pins it the
  same way it does `with inverse`: a bare `new.` / `old.` in an entry expression is never
  treated as a reference to a table so named). At
  write-through it fills a still-omitted column *after* the user value / equality-predicate
  constant / EC sources and *ahead of* the base column's declared `default`.
- Column names must be distinct (a duplicate is a parse error); the target is resolved —
  and a typo rejected — at **write time**, not create time.
- It parses wherever a select parses and is **inert where no write path consumes it** — a
  bare top-level `select … with defaults (…)` runs and ignores the clause; only a view or
  CTE-name INSERT target fires it. It is the **only** insert-default surface (the former
  `insert defaults (…)` spelling and the `quereus.update.default_for.*` tag are both removed).

See [vu-inverses.md § View defaults](vu-inverses.md#view-defaults).

### 2.1.1 Schema Search Path (WITH SCHEMA)

Quereus supports flexible schema resolution through search paths. Unqualified relation names are resolved by searching schemas in a specified order.

**Resolution Hierarchy:**
1. **Qualified names** (`schema.table`) - Always used exactly as specified
2. **WITH SCHEMA clause** - Per-query explicit search path
3. **PRAGMA schema_path** - Session-level default search path
4. **Default search order** - `main`, then `temp`

**Tables, views and materialized views resolve identically.** The path applies to every unqualified relation name written *anywhere in the statement that declares it* — in a `FROM` clause, as an `INSERT` / `UPDATE` / `DELETE` target, and inside that statement's other clauses (a subquery in `RETURNING`, in an `INSERT`'s `VALUES` row, in `SET` / `WHERE`). The path is walked **one schema at a time**, and each entry's tables *and* views are checked **together** before moving to the next entry; the first entry holding an object of that name wins, whatever its kind. So a table named `x` in an earlier path entry beats a view named `x` in a later one. (A table and a view of the same name inside one schema is impossible — `create table` and `create view` reject a name the other already holds.)

**Anything written in an object's own definition is the exception** — it resolves against that object's schema, never the calling statement's `WITH SCHEMA` path, in two grades:

- A **view / materialized-view body** resolves unqualified names against the **owning object's schema first**, then the session default path. A view declared next to its tables in a non-`main` schema therefore reads correctly under any session path, and `refresh materialized view` is path-independent.
- A **schema-authored expression** — a column `DEFAULT`, a generated-column expression, a `CHECK` constraint, a foreign-key existence check — is stricter: the **owning table's schema only**, with no fallback to the default path. So a `DEFAULT (select count(*) from c)` on a table in `temp` always counts `temp.c`, whatever the writing statement's path, and one naming a relation in another schema must qualify it.

**DDL landing vs. read resolution (deliberate asymmetry):** unqualified DDL (`create table` / `create view` / `create index` / `drop …` / `alter … tags`) lands objects in the **current schema** (`SchemaManager.setCurrentSchema`, an embedder API — there is no SQL surface for it), while unqualified *reads* resolve only via the search path above, which does **not** consult the current schema. An embedder that sets a non-`main` current schema must also set `schema_path` (or qualify references); otherwise objects it creates are invisible to unqualified reads. Pure-SQL users are unaffected — the current schema is always `main` unless an embedder changes it.

**WITH SCHEMA Syntax:**
```sql
SELECT ... FROM table1, table2
WITH SCHEMA schema1, schema2, schema3;
```

The `WITH SCHEMA` clause specifies an ordered list of schemas to search when resolving unqualified table names. The first schema containing a matching table is used.

**Examples:**

```sql
-- Explicitly search sales schema, then main
SELECT * FROM orders, customers
WITH SCHEMA sales, main;
-- If 'orders' exists in 'sales', uses sales.orders
-- If 'customers' only exists in 'main', uses main.customers

-- Works with CTEs
-- Note: WITH SCHEMA applies only to the outer query.
-- The CTE (recent_orders) uses the connection/database default schema path.
WITH recent_orders AS (
  SELECT * FROM orders WHERE date > date('now', '-7 days')
)
SELECT * FROM recent_orders
WITH SCHEMA sales, archive, main;

-- To apply schema path to the CTE query itself, use a nested WITH SCHEMA:
WITH recent_orders AS (
  SELECT * FROM orders WHERE date > date('now', '-7 days')
  WITH SCHEMA sales, archive
)
SELECT * FROM recent_orders;

-- DML operations also support WITH SCHEMA
UPDATE inventory SET quantity = quantity - 1
WHERE sku = 'ABC123'
WITH SCHEMA warehouse, main;

INSERT INTO logs (message) VALUES ('Order processed')
WITH SCHEMA audit, main
RETURNING id;

DELETE FROM temp_data WHERE expired = 1
WITH SCHEMA workspace, main;
```

**Error Messages:**

When a table is not found, Quereus provides helpful diagnostics:

```sql
-- Table not in search path
SELECT * FROM products WITH SCHEMA sales, finance;
-- Error: Table 'products' not found in schema path: sales, finance
--        Did you mean 'main.products'?
--        Or add 'main' to your schema path?

-- Table doesn't exist anywhere
SELECT * FROM nonexistent WITH SCHEMA main, sales;
-- Error: Table 'nonexistent' not found in schema path: main, sales
```

**Best Practices:**

- Use qualified names (`schema.table`) when you need precision
- Use `WITH SCHEMA` for cross-schema queries without qualification
- Set `PRAGMA schema_path` for session-wide defaults
- Default to `main` schema for simple, single-schema applications

**Order Independence:**

The `WITH CONTEXT` and `WITH SCHEMA` clauses can appear in any order:

```sql
-- Both are valid:
INSERT INTO table VALUES (...) WITH CONTEXT (x = 1) WITH SCHEMA sales;
INSERT INTO table VALUES (...) WITH SCHEMA sales WITH CONTEXT (x = 1);

UPDATE table SET col = val WITH SCHEMA main WITH CONTEXT (x = 1);
DELETE FROM table WHERE id = 1 WITH CONTEXT (x = 1) WITH SCHEMA main;
```

## 3. Clauses and Subclauses

### 3.1 FROM Clause

The from clause specifies the data sources for a query.

**Syntax:**
```sql
from table_reference [, table_reference...]

table_reference:
  table_name [[as] alias]
| function_name ([arg[,...]]) [[as] alias]
| (select_statement) [[as] alias]
| (mutating_statement) [[as] alias]
| table_reference join_type join table_reference [join_specification]
```

**Source names:**
Each source exposes a name for qualified references (`t.x`, `t.*`): its alias, else its table, view or function name (without the schema). A view exposes only its own name, never those of the tables inside its body. These names must be distinct within one FROM clause — `from t join t`, `from t join u as t` and `from main.t join s2.t` are errors (`table name "t" specified more than once in FROM clause`), so a self-join needs an alias on at least one side. A subquery without an alias gets a generated one and never collides. A subquery in the WHERE or select list has its own FROM clause and may reuse an outer name, shadowing it.

**Mutating Statements:**
Quereus supports **relational orthogonality** - any statement that results in a relation can be used anywhere that expects a relation value. This includes:
- `(INSERT ... RETURNING ...) AS alias`
- `(UPDATE ... RETURNING ...) AS alias` 
- `(DELETE ... RETURNING ...) AS alias`

This allows for powerful compositions where the results of data modifications can be immediately used in queries.

**Join Types:**
- `[inner] join`: Matches rows when join condition is true
- `left [outer] join`: Includes all rows from left table, plus matching rows from right table
- `right [outer] join`: Includes all rows from right table, plus matching rows from left table
- `full [outer] join`: Includes all rows from both tables
- `cross join`: Cartesian product of both tables

**Join Specifications:**
- `on condition`: Join condition
- `using (column[,...])`: Join on equal named columns. Shorthand for the `on
  left.col = right.col and …` predicate, and identical to it in every respect
  (type coercion, collation resolution, NULL handling, plan shape). Unlike SQLite,
  the shared column is **not** merged into one output column — both sides' columns
  remain selectable, so an unqualified reference to the shared name is ambiguous.
  A named column absent from either side is an error.

#### Existence columns on outer joins

After a complete `on` / `using` predicate, an outer join may expose **existence
columns** — a clean `{true,false}` NOT NULL flag per non-preserved side telling you
whether that side matched the current row (Dataphor's `include rowexists`):

```sql
-- non-preserved (right) side of a LEFT join; `exists as` resolves the side
select c.id, hasOrder
from customers c left join orders o on o.cust = c.id exists as hasOrder;

-- explicit side; required for FULL (both sides null-extendable), comma-separated
select a.id, aOnly, bOnly
from a full join b on b.k = a.k exists left as aOnly, exists right as bOnly;
```

- The clause appears **only after a finished `on` / `using` predicate**, and
  `exists` here is always followed by `as` or a side token — never `(` — so it never
  collides with the `exists (<subquery>)` predicate (one-token lookahead
  distinguishes them). The comma form is recognised only when the next token is
  another `exists`, so a genuine new FROM-source comma is unaffected.
- `exists as <name>` resolves to the unique non-preserved side of a `left` / `right`
  join. A side is **required** for `full outer` (both sides null-extend); `inner` /
  `cross` and the preserved side of a `left` / `right` join are **rejected** (no
  null-extension ⇒ the flag would be a meaningless constant `true`).
- The flag is derived **at the join** from the actual match, never stored in the
  operand and never a re-evaluation of the predicate (which would be unsound on a
  null-extended row). **Writing it drives the non-preserved side's existence** through
  an updatable view: `set hasOrder = true` over a null-extended row inserts the matching
  side (join key via the equi-join equivalence class, other columns defaulted), `= false`
  over a matched row deletes it, and it is consumed as a routing directive on insert
  (`insert into v (…, hasOrder) values (…, false)` ⇒ preserved-only) — never stored to a
  base column. Only a **boolean literal** (`true`/`false`) is supported; a per-row branch
  on a non-literal value is deferred. See [vu-operators.md § Existence columns](vu-operators.md#existence-columns-on-outer-joins).

**Examples:**
```sql
-- Multiple tables
select u.name, p.title 
from users as u, posts as p
where u.id = p.user_id;

-- Inner join
select e.name, d.name as department
from employees as e
inner join departments as d on e.dept_id = d.id;

-- Left join
select c.name, o.order_date
from customers as c
left join orders as o on c.id = o.customer_id;

-- Using clause
select p.title, c.content
from posts as p
join comments as c using (post_id);

-- Multiple joins
select o.id, c.name, p.name as product
from orders as o
join customers as c on o.customer_id = c.id
join order_items as oi on o.id = oi.order_id
join products as p on oi.product_id = p.id;

-- Subquery in from
select avg_dept.department, avg_dept.avg_salary
from (
  select department, avg(salary) as avg_salary
  from employees
  group by department
) as avg_dept
where avg_dept.avg_salary > 50000;

-- Mutating subquery: INSERT with RETURNING as table source
select new_user.id, new_user.name, 'created' as status
from (
  insert into users (name, email) 
  values ('Alice', 'alice@example.com')
  returning id, name
) as new_user;

-- Mutating subquery: UPDATE with RETURNING in JOIN
select u.name, updated.old_email, updated.new_email
from users u
join (
  update user_profiles 
  set email = lower(email)
  where email != lower(email)
  returning user_id, email as old_email, lower(email) as new_email
) as updated on u.id = updated.user_id;

-- Mutating subquery: DELETE with RETURNING for audit trail
insert into audit_log (action, deleted_user_id, deleted_name)
select 'user_deleted', deleted.id, deleted.name
from (
  delete from users 
  where last_login < date('now', '-365 days')
  returning id, name
) as deleted;

-- Table-valued function
select key, value 
from json_each('{"name":"John","age":30}');
```

### 3.2 WHERE Clause

The where clause filters rows returned by a query.

**Syntax:**
```sql
where condition
```

The condition is an expression that evaluates to a boolean result. If true, the row is included in the result set.

**Examples:**
```sql
-- Simple comparison
select * from products where price < 50;

-- Multiple conditions with AND/OR
select * from employees 
  where (department = 'Sales' or department = 'Marketing')
  and hire_date >= date('2020-01-01');

-- Pattern matching with LIKE
select * from customers where email like '%@gmail.com';

-- Range check with BETWEEN
select * from orders where order_date between date('now', '-30 days') and date('now');

-- NULL checking
select * from users where last_login is null;

-- Subquery in WHERE
select * from products
  where category_id in (select id from categories where parent_id = 5);

-- EXISTS subquery
select * from customers as c
  where exists (
    select 1 from orders as o
      where o.customer_id = c.id and o.status = 'shipped'
  );
```

### 3.3 GROUP BY Clause

The group by clause groups rows that have the same values into summary rows.

**Syntax:**
```sql
group by expression [, expression...]
```

**Behavior:**
- Each expression in the group by must be a column name, an expression, or a positive integer representing a position in the select list.
- A positional reference binds to the select list's Nth **output column**, not to that column's name. A select-list alias, or a same-named column from another table in the FROM clause, therefore cannot capture it: in `select t2.*, count(*) from t1 join t2 on t1.k = t2.k group by 1, 2` the ordinals name `t2`'s columns even though `t1` exposes the same column names.
- A positional reference may carry a `collate` suffix: `group by 1 collate nocase` groups by the first output column's expression under `nocase`, exactly as if that expression had been written with the suffix (`group by a collate nocase`). It is held to the same coverage rule as that spelling, so `select a, count(*) from t group by 1 collate nocase` is rejected just as `group by a collate nocase` is, while `select a collate nocase k, count(*) from t group by 1 collate nocase` is accepted.
- Aggregate functions (`count()`, `sum()`, etc.) can be used with group by to calculate summary statistics for each group.
- Columns in the select list that are not aggregated must appear in the group by clause.
- The restriction covers **every** clause evaluated after grouping — the select list, `having`, the `order by`, window specifications, and the `limit`/`offset` expressions — and reaches inside a correlated subquery written in any of them: `select a, (select count(*) from t2 where t2.b = t.b) from t group by a` names the ungrouped `t.b` and is rejected, while the subquery's *own* columns and references correlated to an *enclosing* query are unaffected. All of these raise `Column '<name>' must appear in the GROUP BY clause or be used in an aggregate function`; `having`'s own bare references keep their dedicated message (see [§3.4](#34-having-clause)), but only when the select list is itself clean — the select list is checked first, so a query whose select list *and* `having` both name an ungrouped column reports the select-list one.
- A non-bare grouping key (`group by a || '!'`) is recognised elsewhere in the query by matching the whole expression, written the same way. Identifier case does not count as a difference (`group by A || '!'` covers a later `a || '!'`), but a quoted literal's case does: `a || 'X'` and `a || 'x'` are different keys. A **qualifier** difference does count: under `group by a || '!'`, a later `t.a || '!'` does not match the key and is rejected as an ungrouped reference to `a`. Two positional parameters are different too, because each `?` can hold another value: `select a % ?, count(*) from t group by a % ?` is rejected as an ungrouped reference to `a`, even when both values are equal. Write `group by 1` instead, or use one named parameter in both places (`a % :n`). Bare-column keys are exempt — `group by a` is named by `a`, `t.a` or `w.a` alike.
- A group by with no aggregate function anywhere is legal and yields one row per distinct group.
- A query with aggregates **or a `having`**, and **no** `group by`, has one implicit group, and the same restriction applies to it with the empty set of grouping keys. The line it draws is **column-free expression versus column reference**, not aggregate versus non-aggregate — the implicit group's row carries the aggregate results and no base-table column, so:
  - An item that references **no column of the query's input** is legal beside an aggregate, because there is nothing uncovered in it. `select 'total' as label, count(*) from t`, `select 1 + 1, count(*) from t`, `select abs(-1), count(*) from t`, `select case when count(*) > 1 then 'many' else 'few' end, count(*) from t` and `select (select count(*) from t), count(*) from t` all run. This is standard SQL and matches SQLite and PostgreSQL.
  - A **column reference** is rejected, wherever it sits — bare (`select a, count(*) from t`), qualified (`t.a`), buried in an otherwise column-free expression (`'p' || a`, `length(a)`), or expanded from a star (`select *, count(*) from t`). Quereus does not adopt SQLite's permissive "bare columns" rule, which answers such a query with an arbitrary row of the group.
  - `select count(*) from t limit b` and `select count(*) as c from t having (select max(u.a) from u where u.b = t.b) = 'x'` are rejected for the same reason, and under the same message, which names the `group by` clause even though the query has none. See [§3.5](#35-order-by-clause) for which `order by` shapes sit above the aggregation and which sort the input rows below it.
- Output column order follows the select list, not the group by list. `select *` over a grouped query therefore emits the source columns in table order even when `group by` names them in another order.
- The output is exactly the select list — a grouping key the select list does not name is not returned. `select count(*) from t group by g` yields one column.
- A window function in a grouped select list runs over the **grouped result rows** — one row per group — not over the underlying rows. `select a, row_number() over (order by a) from t group by a` numbers the groups, and `count(*) over ()` returns the number of groups. Its window specification (`partition by` / `order by`) and its arguments are subject to the same group by restriction as the rest of the select list: they may reference only grouping keys and aggregate results. A grouping key may be named there by **any** spelling that denotes it — bare (`a`), table-qualified (`t.a`), alias-qualified (`w.a`), the whole grouped expression written out again (`a || '!'` against `group by a || '!'`, identifier case immaterial), or the select-list alias of the column that selects it (`select a as k, row_number() over (order by k) … group by a`) — regardless of how the group by itself spelled it. The alias spelling works for an *aggregate* too (`select a, count(*) as c, row_number() over (order by c) …`). An aggregate spelled out inside a window specification must also appear in the select list.

**Examples:**
```sql
-- Simple grouping
select department, count(*) as employee_count
from employees
group by department;

-- Multiple grouping expressions
select department, job_title, avg(salary) as avg_salary
from employees
group by department, job_title;

-- Grouping with expression
select 
  substr(email, instr(email, '@') + 1) as domain,
  count(*) as user_count
from users
group by domain;

-- Grouping with DATE function
select 
  strftime('%Y-%m', order_date) as month,
  sum(total) as monthly_sales
from orders
group by month
order by month;
```

### 3.4 HAVING Clause

The having clause filters groups based on a condition.

**Syntax:**
```sql
having condition
```

The condition is applied after grouping, allowing filtering on aggregate values. References to columns are restricted: only columns that appear in `group by` and aggregate expressions are valid; bare references to ungrouped columns raise an error. The same restriction applies to the implicit single group when the query has aggregates but no `group by`.

**A `having` makes the query an aggregate query on its own.** A `having` with neither aggregates nor a `group by` is not a second `where`: as in SQLite and PostgreSQL, the query has one implicit group over all input rows and `having` filters that single group, so it returns at most one row. Everything above the aggregation is then subject to the restriction above with an empty set of grouping keys — the implicit group carries no base-table columns at all, so `select a from t having a = 'x'` and `select * from t having 1 = 1` are both rejected, while `select 1 from t having 1 = 0` is legal and returns no rows. The group exists even over an empty table, and a `where` that removes every row does not remove it either — `where` runs *below* the aggregation — so `select 1 from t where 1 = 0 having 1 = 1` still returns one row. Quereus does not adopt SQLite's permissiveness of answering the rejected form with an arbitrary row's value; see [§3.3](#33-group-by-clause).

**Such a query's `order by` may name aggregates.** `select 1 from t having 1 = 1 order by count(*)` is legal: the `having` alone makes this an aggregate query, so an aggregate is as valid a sort key here as it is for `select count(*) from t order by max(a)`. The aggregate is computed with the group and stripped from the output. (A sort key that names a base-table column instead takes the documented pre-aggregation route — see [§3.5](#35-order-by-clause).)

The restriction is about **this** query's own columns. A `having` written inside a subquery may name a column of an *enclosing* query, exactly as `where` may — `select w.b, (select count(*) from wg t group by t.a having t.a = w.a) from wg w` is legal, with and without a `group by` on the inner query. This is the same line [§3.3](#33-group-by-clause) draws for the general post-grouping restriction. The enclosing query keeps its own rule: if *it* is grouped and the correlated reference names one of *its* ungrouped columns, the query is still rejected — by the enclosing query's restriction, and so under the `Column '<name>' must appear in the GROUP BY clause` wording rather than the `having` message.

**Select-list aliases are visible here.** A grouped query's output columns can be named in `having` (and in a window specification of the same query) by their select-list alias — an aggregate's alias (`select a, count(*) as c … having c > 1`) and a grouping key's alias (`select a as k … having k = 'x'`) alike. This is SQLite-style permissiveness; strict SQL admits an alias only in the statement's top-level `order by`. Two consequences worth knowing:

- An alias **shadows** a same-named base-table column: under `select a as b … group by a`, a bare `b` in `having` is the grouping key `a`, not the table's own `b`.
- An alias is the **lowest-precedence** name there. It never outranks a grouping key's own name or an aggregate's alias, so `select a as b … group by a, b having b = '1'` filters on the grouping key `b`. The same holds for a grouping key's *qualified* name, which matters only for a quoted alias containing a dot: under `select wg.a as "wg.a" … group by wg.a`, `"wg.a"` in `having` is the grouping key, not the alias. Two aliases naming *different* grouping keys collide and make the shared name ambiguous.

The select list itself is **not** widened: a select-list column still cannot name a sibling column's alias (`select a as k, k as k2 … group by a` is an error), matching SQLite and PostgreSQL.

**Reusing a select-list aggregate.** An aggregate spelled out in `having` (or in a top-level `order by`, or in a window specification of the same query) reads the value the select list already computed when the two spellings denote the *same* aggregate; otherwise it is computed as an additional aggregate. Sameness is structural: column and table names compare case-insensitively (`sum(B)` is `sum(b)`), whitespace and redundant parentheses are ignored, and `distinct` participates — but every literal compares exactly, so `count(nullif(b, 'A'))` and `count(nullif(b, 'a'))` are two different aggregates. Each positional parameter counts as different from every other, whatever values are bound: `sum(b * ?)` in `having` or `order by` is computed separately from `sum(b * ?)` in the select list, and in a window specification it is rejected, because there the same aggregate must be in the select list. A named parameter is the same wherever it is repeated: `sum(b * :rate)` is one aggregate. A qualifier is part of the spelling too: `sum(w.b)` and `sum(b)` do not match even when `w` is the only table in scope, so the `having` / `order by` form simply computes its own aggregate over the same column.

**Examples:**
```sql
-- Filter groups with HAVING
select department, count(*) as employee_count
from employees
group by department
having employee_count > 10;

-- HAVING with aggregate function
select product_id, sum(quantity) as total_sold
from order_items
group by product_id
having total_sold > 100
order by total_sold desc;

-- HAVING with multiple conditions
select category, avg(price) as avg_price
from products
group by category
having avg_price > 50 and count(*) >= 5;
```

### 3.5 ORDER BY Clause

The order by clause sorts the result set.

**Syntax:**
```sql
order by expression [asc | desc] [nulls first | nulls last]
       [, expression [asc | desc] [nulls first | nulls last] ...]
```

**Options:**
- `asc`: Ascending order (default)
- `desc`: Descending order
- `nulls first`: NULL values sort before non-NULL values
- `nulls last`: NULL values sort after non-NULL values
- Expression can be a column name, alias, expression, or a positive integer representing a position in the select list (1-based; out-of-range raises an error)
- A name without a table name means the output column of that name when there is one, whatever the other keys are and whether or not their columns are selected: `select -a as a from t order by a, c` sorts by the negated value. This holds for a column without an alias too (`select t1.v from t1 join t2 … order by v, t2.x` is not ambiguous), for a name inside an expression or a subquery, and in a query with a window function. Qualify the name (`order by t.a`) for the source column
- An output column whose expression is non-deterministic or writes is computed once for each row, and a key that names it sorts by the value that is returned: `select random() as r from t order by r, id`. An application function counts as non-deterministic unless it is registered with `deterministic: true`. When another key is an unselected column that a view, subquery or joined parent table supplies, such a query can fail with `No row context found for column …`; select that column too. A position beside an unselected column (`order by 1, id`) computes such an expression a second time for the sort
- A positional reference binds to the select list's Nth **output column**, not to the name of the expression that produced it — `order by 2` is exactly `order by <the second result column>`. A select-list alias cannot shadow it (`select b as a, a as z from t order by 2` sorts by `z`), two same-named columns under `*` cannot be confused (`select * from t1 join t2 … order by 4` sorts by whichever table owns output column 4), and a computed column is read from the output rather than recomputed — so an ordinal may point at a window function or an aggregate
- A positional reference may carry a `collate` suffix: `order by 2 collate nocase` sorts by the second result column under `nocase`, overriding that column's own collation. When suffixes are nested with parentheses, the outermost one applies. The suffix does not stop the term being positional, so on a one-column select list `order by 5 collate nocase` raises the out-of-range error, as in SQLite
- In a query with a window function, `order by` sorts the finished rows, after every window is computed. It decides the output order, and with it which rows `limit` keeps, whether or not its columns are selected: `select id, row_number() over (order by total desc) as rk from orders order by created` returns rows in `created` order. The final `order by` does not affect the values a window computes: rows that tie in a window's own `order by`, or a window without one, have no defined order among themselves
- Aggregate functions are permitted when the query is itself an aggregate query — it names an aggregate in `select` or `having`, has a `group by`, or has a `having` at all (a `having` makes one implicit group on its own, so `select 1 from t having 1 = 1 order by count(*)` is legal; see [§3.4](#34-having-clause)). An aggregate written **only** in `order by` does not itself make the query an aggregate query: `select 'k' from t order by count(*)` is rejected with `Aggregate function count not allowed in this context`, as it is in SQLite
- Any expression legal in `group by` is also legal in `order by` of the same query and sorts by the grouped value — regardless of how, or whether, the select list projects it. This holds even when the select list contains no aggregate function at all
- The converse also holds: in a grouped query every `order by` term must be a grouping key (under any spelling that denotes it), an aggregate, a select-list alias, or an ordinal. A term naming an **ungrouped** column — directly (`select a from t group by a order by b`) or through a correlated subquery — is rejected with the same `must appear in the GROUP BY clause or be used in an aggregate function` error the select list raises. There is no "sort by an arbitrary row of the group" tolerance
- An aggregate query with **no** `group by` returns exactly one row, and its `order by` may name that row's own columns by select-list alias (`select count(*) as c from t order by c`). Sorting one row is a no-op, so this is about legality, not order
- In that same no-`group by` shape, an `order by` whose terms name *no* select-list alias and *no* aggregate sorts the **input** rows before aggregation instead. That is a Quereus extension: it gives an order-sensitive aggregate a deterministic input order, so `select group_concat(b) as gc from t order by a` concatenates in `a` order. An unqualified name that IS a select-list alias outranks a same-named source column (matching SQLite, and the grouped and non-aggregate paths), which turns the extension off — `select group_concat(b) as a from t order by a desc` sorts the one output row rather than the input. Qualify the name (`order by t.a`) to keep the input sort
- The choice is made once for the **whole `order by` list**, not per term. If *any* term names a select-list alias or an aggregate, the entire list moves above the aggregation, and then *every* term must be legal up there — an aggregate, a select-list alias, or an ordinal. A bare source column among them is rejected with the same `must appear in the GROUP BY clause or be used in an aggregate function` error, because the one aggregated row does not carry it:

  ```sql
  select count(*) as c from t order by id;        -- legal: no alias, no aggregate → input sort
  select count(*) as c from t order by c, id;     -- error: `c` moves the list up, `id` is not carried
  select count(*) as c from t order by id, c;     -- error: same list, same reason — order is irrelevant
  ```

**Examples:**
```sql
-- Simple ordering
select * from products order by price;

-- Multiple sort keys
select * from employees
order by department asc, salary desc;

-- Ordering by expression
select name, price, quantity, price * quantity as total
from order_items
order by total desc;

-- Ordering with NULLS FIRST/LAST
select * from users
order by last_login desc nulls last;

-- Aggregate function in ORDER BY (legal with GROUP BY or other aggregates)
select grp, count(*) as cnt from t group by grp order by count(*) desc;

-- Aggregate referenced only in ORDER BY (not in SELECT)
select grp from t group by grp order by max(val) desc;

-- Grouping key in ORDER BY while the select list only projects an expression over it
select cast(grp as text) as g from t group by grp order by grp;
```

### 3.6 LIMIT and OFFSET Clauses

The limit and offset clauses restrict the number of rows returned.

**Syntax:**
```sql
limit count [offset skip]
-- or
limit skip, count
```

**Options:**
- `count`: Maximum number of rows to return
- `skip`: Number of rows to skip before returning rows

Both are full expressions, and both are evaluated **after** grouping. In an aggregate query they are therefore subject to the post-grouping restriction of [§3.3](#33-group-by-clause) — with or without a `group by` — and may name only grouping keys and aggregates: `select count(*) from t limit b` is rejected, `select count(*) from t limit (select count(*) from u)` is not. A correlated reference to an *enclosing* query is unaffected.

**Valid row counts.** Each value must be a non-null, non-negative number; anything else is an error, never a silent "no rows" or "all rows". To ask for no limit, **omit the clause** — there is no other spelling. This differs from SQLite, where `limit -1` means no limit, and from PostgreSQL, where `limit null` (and `limit all`) does.

- *Rejected when the statement is prepared:* an expression that may be NULL for a reason other than a parameter — `limit null`, a nullable column, a scalar subquery such as `limit (select max(n) from cfg)`, a scalar subquery that may find no row such as `limit (select n from cfg where k = 1)` (NULL then, even when `n` is NOT NULL; only an ungrouped aggregate such as `(select count(*) from cfg)` always finds one), and arithmetic that can yield NULL such as `limit 10 / 2` or `limit ? / 2` (division by zero is NULL) — and a negative constant such as `limit -1` or `offset -2`. Wrap a nullable source in `coalesce(…)` with a fallback: `limit coalesce((select max(n) from cfg), 10)`. A parameter declared `nullable: false` in a hint map is judged here like any non-null expression.
- *Checked on each execution:* any expression nullable only because of its parameters — `limit ?`, `limit ? + 1`, `limit coalesce(?, 10) - ?` — whether a parameter's type was inferred from a bound value (always nullable — see [Parameter Types](types-parameters.md#type-inference-rules)), is ANY because nothing was bound yet or the first value was `null`, or was declared `nullable: true`; and any non-constant expression's sign. The prepare-time test is whether the expression would be non-null if each such parameter held a non-null value — an untyped (ANY) parameter is assumed to hold an integer, the kind of value a row count is. So `limit ?` prepared with `5` or `null` fails on the execution that reads `null` and runs normally once rebound to `2`. The check runs when the value is first read, **before any source row is pulled**, so a writing source under a rejected `LIMIT` (`select … from (insert … returning …) limit ?` bound to `-1`) writes nothing. A value that does not convert to a finite number (`limit 'abc'`) is rejected here too.
- *Fractional values truncate* toward zero: `limit 2.5` returns two rows.

**Examples:**
```sql
-- Simple LIMIT
select * from products order by price limit 10;

-- LIMIT with OFFSET
select * from products order by price limit 10 offset 20;

-- Alternative syntax
select * from products order by price limit 20, 10;

-- Pagination example
select id, title, created_at
from posts
order by created_at desc
limit 20 offset (3 - 1) * 20; -- Page 3, 20 items per page
```

### 3.7 WITH Clause (Common Table Expressions)

Moved to [WITH Clause (Common Table Expressions)](sql-select-cte.md).

## 4. Expressions and Operators

### 4.1 Literals

**Numeric Literals:**
- Integers: `123`, `-456`
- Floating-point: `123.45`, `-67.89`, `1.23e4`
- Boolean: Represented as integers: `0` (false), `1` (true)

**String Literals:**
- Single-quoted: `'Text value'`
- Double-quoted identifiers: `"Column name with spaces"`

**Blob Literals:**
- Hex format: `x'53514C697465'` (SQLite)

**NULL:**
- Represents missing or unknown value: `null`

**Examples:**
```sql
select 42 as answer;
select 'Hello, world!' as greeting;
select x'DEADBEEF' as binary_data;
select null as no_value;
```

### 4.2 Operators

**Arithmetic Operators:**
- Addition: `+`
- Subtraction: `-`
- Multiplication: `*`
- Division: `/`
- Modulo (remainder): `%`

**Comparison Operators:**
- Equal: `=` or `==`
- Not equal: `!=` or `<>`
- Less than: `<`
- Greater than: `>`
- Less than or equal: `<=`
- Greater than or equal: `>=`

**Logical Operators:**
- AND: `and`
- OR: `or`
- XOR: `xor`
- NOT: `not`

**Bitwise Operators:**
- NOT: `~` — `~x` is `-x - 1` over the whole integer domain, not a fixed-width
  complement: `~3000000000` is `-3000000001` and `~9223372036854775807` is
  `-9223372036854775808`, both exact. A REAL operand truncates toward zero first, and the
  result takes its canonical form ([types.md § Physical
  representation](types.md#physical-representation)).
- `&`, `|`, `<<` and `>>` are **not implemented** — the parser rejects them.

**String Operators:**
- Concatenation: `||` — NULL if either operand is NULL; a non-text operand is
  rendered through the one value-to-text conversion
  ([types-coercion.md § Value to text](types-coercion.md#value-to-text)), so `b || ''` and
  `cast(b as text)` always agree. `like` coerces its operands the same way.
  A sign or `~` binds tighter: `-5 || 'mm'` is `'-5mm'`, and `'a' || -5` is `'a-5'`.

**JSON Path Operators:**
- `->`: Extract JSON value at path, returns JSON (syntactic sugar for `json_extract()`)
- `->>`: Extract JSON value at path, returns scalar TEXT (syntactic sugar for `cast(json_extract() as text)`)

Path shorthand: `expr -> 'name'` is equivalent to `expr -> '$.name'`; `expr -> 0` is equivalent to `expr -> '$[0]'`.

**IS Predicates (postfix boolean tests):**

These are postfix unary predicates on the left operand. They are **total** — they
never return NULL, even when the operand is NULL — so they route truthiness
through the engine's `isTruthy` (numeric-string coercion: `'abc'`, `'0'`, blobs ⇒
false), matching the `where` / `NOT` / logical-operator path.

- `expr is null` / `expr is not null`: NULL test
- `expr is true` / `expr is not true`: boolean test against truthiness
- `expr is false` / `expr is not false`: boolean test against falsiness

| operator       | operand NULL | operand non-NULL |
|----------------|--------------|------------------|
| `is true`      | `false`      | `isTruthy(v)`    |
| `is not true`  | `true`       | `not isTruthy(v)`|
| `is false`     | `false`      | `not isTruthy(v)`|
| `is not false` | `true`       | `isTruthy(v)`    |

The general binary form `a is b` (identity comparison of two expressions) is **not
supported** — only the postfix predicates above are recognized.

**Other Operators:**
- `in`: Tests if a value is in a set
- `not in`: Tests if a value is not in a set
- `like`: Pattern matching with wildcards
- `glob` is not an operator: use the function `glob(pattern, X)` ([sql-functions.md](sql-functions.md))
- `between`: Tests if a value is within a range
- `exists`: Tests if a subquery returns any rows
- `case`: Conditional expression

**Precedence**, from the operators that bind tightest to those that bind loosest. Operators on one line have the same precedence, and binary ones group from left to right:

1. `->`, `->>`
2. `collate`
3. prefix `-`, `+`, `~`
4. `||`
5. `*`, `/`, `%`
6. `+`, `-`
7. `<`, `<=`, `>`, `>=`, `like`, `in`, `between` and the `not` forms of these three
8. `=`, `==`, `!=`, `<>`
9. `is null`, `is true`, `is false` and their `is not` forms
10. prefix `not`
11. `and`
12. `or`, `xor`

**Examples:**
```sql
-- Arithmetic
select price, quantity, price * quantity as total from order_items;

-- String concatenation
select first_name || ' ' || last_name as full_name from users;

-- Comparison
select * from products where price > 100;

-- Logical operators
select * from employees
where (department = 'Sales' or department = 'Marketing')
and salary > 50000;

-- JSON path operators
select data -> 'name' from users;                -- extract as JSON
select data ->> 'age' from users;                -- extract as TEXT
select data -> 'address' -> 'city' from users;   -- chained access
select data -> 0 from json_array_col;            -- array index shorthand

-- IS NULL / IS NOT NULL
select * from users where profile_picture is null;

-- IN operator
select * from products
where category in ('Electronics', 'Computers', 'Accessories');

-- IN with subquery
select * from employees
where department_id in (
  select id from departments where location = 'Headquarters'
);

-- IN with value list (optimized with BTree for fast lookups)
select * from orders 
where status in ('pending', 'processing', 'shipped', 'delivered');

-- BETWEEN
select * from orders
where order_date between date('2023-01-01') and date('2023-12-31');

-- NOT BETWEEN  
select * from products
where price not between 10.00 and 100.00;

-- LIKE pattern matching
select * from users where email like '%@gmail.com';

-- CASE expression
select
  id,
  name,
  price,
  case
    when price < 10 then 'Budget'
    when price < 50 then 'Regular'
    when price < 100 then 'Premium'
    else 'Luxury'
  end as price_category
from products;

-- EXISTS
select * from customers as c
where exists (
  select 1 from orders as o
  where o.customer_id = c.id and o.total > 1000
);

-- NOT EXISTS  
select * from customers as c
where not exists (
  select 1 from orders as o
  where o.customer_id = c.id
);

-- NOT IN with value list
select * from products
where category not in ('Discontinued', 'Seasonal', 'Clearance');

-- NOT IN with subquery
select * from employees
where department_id not in (
  select id from departments where location = 'Remote'
);
```

### 4.3 Functions and Subexpressions

**Function Calls:**
```sql
function_name(argument1, argument2, ...)
```

**Subexpressions:**
```sql
(expression)
```

**Subqueries:**
- Scalar subquery: Returns a single value
- Row subquery: Returns a single row
- Table subquery: Returns a table result
- EXISTS subquery: Returns a boolean

**Examples:**
```sql
-- Scalar functions
select abs(-42), round(3.14159, 2), upper('hello');

-- Subexpressions for grouping
select (price + tax) * quantity as total from order_items;

-- Scalar subquery
select name, (select count(*) from orders where customer_id = c.id) as order_count
from customers as c;

-- Subquery with comparison
select * from products
where price > (select avg(price) from products);

-- Correlated subquery
select * from orders as o
where total > (
  select avg(total) from orders
  where customer_id = o.customer_id
);
```

### 4.4 Special Value Expressions

**COLLATE Expression:**
```sql
expr collate collation_name
```

In a comparison, the effective collation is resolved **symmetrically** from both operands by
provenance rank: an explicit `COLLATE` wrapper outranks a column's declared `COLLATE` clause,
which outranks a defaulted collation; with no contribution from either side the comparison is
`BINARY`. Two operands contributing *different* collations at the same explicit/declared rank
are a prepare-time error (apply an explicit `COLLATE` to disambiguate); conflicting defaults
resolve to `BINARY` silently. See `docs/types.md` § Comparison collation resolution.
`BETWEEN` is evaluated as two independent comparisons (`expr >= lower AND expr <= upper`), so a
`COLLATE` on a **bound** governs only *that bound's* comparison — it does not propagate to the
whole expression. For example `x BETWEEN 'a' COLLATE NOCASE AND 'z'` compares `x >= 'a'` under
`NOCASE` but `x <= 'z'` under the default collation; to collate both sides, put the `COLLATE` on
the tested expression (`x COLLATE NOCASE BETWEEN 'a' AND 'z'`).

**Custom collations are per-connection.** `BINARY`, `NOCASE`, and `RTRIM` are always available.
Any other collation must be registered with `db.registerCollation(name, comparator)` on **every**
`Database` that opens a table, index, or query naming it — and before that table is queried.
Naming an unregistered collation raises `no such collation sequence: <name>` rather than silently
comparing by byte order, matching SQLite. For a persisted database whose DDL carries a custom
`COLLATE`, register the collation immediately after opening the connection. `NOCASE` and `RTRIM`
may be replaced by re-registering them; `BINARY` may not — the engine resolves it directly, so
`registerCollation('BINARY', ...)` is rejected rather than partially honored. A memory table's
primary key, secondary indexes, range seeks, and `UNIQUE` enforcement all resolve their declared
collation names against the connection that owns the table, so a replaced `NOCASE` changes how
that table's keys sort and which values collide. The same now holds for the persistent
key-value store tables (`@quereus/store`) and the transaction-isolation overlay
(`@quereus/isolation`): pushed-constraint re-checks, `UNIQUE` conflict detection, and the
overlay/underlying merge comparator all resolve through the owning connection. So do
materialized-view maintenance (backing-key identity, `UNIQUE` self-conflict resolution through a
covering view, coarsening-collision telemetry) and the optimizer's contradiction check — the
latter declines to prove a predicate unsatisfiable at all when it cannot resolve a column's
collation, rather than assuming byte order and dropping rows.

**Grouping and hash keys.** `GROUP BY`, window `PARTITION BY`, the hash-join Bloom filter,
`AS OF` partitioning, and the isolation layer's set of primary keys staged by the open
transaction group rows by a normalized *string* form of each key value rather than by
running the comparator. They resolve that normalizer against the connection's collation registry
(`db.getKeyNormalizerResolver()`), so grouping, `where`, `order by`, and `distinct` all agree on
which rows are equal — including under a custom or replaced collation. A collation registered
**without** a `normalizer` can order rows but cannot bucket them: naming it as a grouping,
partition, or hash-join key over a **text** key raises `collation <name> has no key normalizer`
rather than silently grouping by bytes. Supply `{ normalizer }` to `registerCollation` for any
collation you intend to group by. A key whose declared type can never hold text (`n integer
collate mycoll`) buckets by value under any collation, so it needs no normalizer and does not
raise.

**Physical key bytes.** The store encodes each text key into a byte string by running the value
through the collation's key normalizer, resolved against the same connection registry
(`db.getKeyNormalizerResolver()`). So a custom (or overridden) collation governs the
physical key layout as well as comparison, and a primary-key `UNIQUE` check that goes through the
key sees exactly the collisions the comparator does. A collation with no normalizer cannot key a
persisted structure: naming it on a store table's text `PRIMARY KEY` column — or as the table key
collation `K` (`using store(collation = '…')`) on a table that encodes text under it — is rejected
at `CREATE TABLE`.

Those key bytes are only *sort*-preserving when the normalizer preserves order, which
`registerCollation` does not require — it promises only that a normalizer partitions strings the
way the comparator calls them equal. A collation asserts the stronger property with
`{ orderPreserving: true }`; without it the store declines the optimizations that equate byte
order with collation order (range seeks, elided sorts) and full-scans instead. Results are
identical either way. See [store.md § Order preservation](./store.md#order-preservation).

A **column**'s `COLLATE` clause is presently restricted to the collations its logical type
declares support for — `BINARY`/`NOCASE`/`RTRIM` for TEXT — so a custom collation cannot yet be
declared on a column, only on an index column (`create index … (v collate REVERSE)`) or in a
query. Types that declare no supported list (INTEGER, REAL, BLOB) accept any name at DDL and fail
later, when a comparator is built.

**CAST Expression:**
```sql
cast(expr as type)
```

**Parameter References:**
- Positional: `?`, or `:1`, `$1`, ... to name a position
- Named: `:name`, `$name`

**Examples:**
```sql
-- COLLATE
select * from customers
order by name collate nocase;

-- CAST
select cast(price as integer) as rounded_price
from products;

-- Parameters
-- (usually used in prepared statements)
select * from users where id = ? and status = ?;
select * from products where category = :category and price <= :max_price;
```
