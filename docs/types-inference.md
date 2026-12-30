# Function and Operator Result Types

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

How the planner decides the type of a value it has not seen: a polymorphic function's return
type, an operator's result type, and the nullability of a column read through an outer join
or a filter. Every answer is announced at plan time and must match what the evaluator
actually produces. A satellite of [Quereus Type System](types.md).

## Polymorphic Function Type Inference

Quereus supports polymorphic functions that work over multiple type signatures without duplicating implementations.

### Type Inference API

Functions can define type inference logic at planning time:

```typescript
export interface ScalarFunctionSchema {
  name: string;
  numArgs: number;

  // Option A: Fixed return type
  returnType?: ScalarType;

  // Option B: Type inference function (for polymorphic functions).
  // argNullable[i] says whether argument i's announced type admits NULL; it is
  // absent when the caller does not know.
  inferReturnType?: (argTypes: ReadonlyArray<DeepReadonly<LogicalType>>, argNullable?: ReadonlyArray<boolean>) => ScalarType;

  // Optional: Validate argument types at planning time (ArgTypeValidator).
  // true accepts; false rejects; a string rejects with that string as the reason.
  validateArgTypes?: (argTypes: ReadonlyArray<DeepReadonly<LogicalType>>) => boolean | string;

  implementation: ScalarFunc;
}
```

### Examples

**Simple case: Fixed types** (nullable: `sqrt(-1)` and `sqrt(null)` are NULL)
```typescript
export const sqrtFunc = createScalarFunction({
  name: 'sqrt',
  numArgs: 1,
  returnType: REAL_RETURN
}, sqrtImpl);
```

**Polymorphic case: Type inference**
```typescript
export const absFunc = createScalarFunction({
  name: 'abs',
  numArgs: 1,
  inferReturnType: nullPropagatingReturn({
    logicalType: argTypes => argTypes[0], // Return same type as input
    accepts: [convertsToNumber],          // Number(x) is NaN — so NULL — for anything else
  }),
  validateArgTypes: (argTypes) => isNumericOrUnknownType(argTypes[0])
}, absImpl);
```

`nullPropagatingReturn` (`func/builtins/return-types.ts`) is for a function that is NULL exactly when an argument is NULL or is a value it cannot use: it announces non-null only when `argNullable` is known, every argument is non-null, the call supplies `minArgs` arguments, and every argument's type passes its `accepts` predicate. `abs`, `floor`, `ceil`, one-argument `round`, `length`, `substr`, `instr`, `replace`, the `trim` family, `lower`, `upper`, `reverse`, `lpad` and `rpad` all derive their nullability this way; a hard-coded `nullable: false` on such a function lets a `not null` lens column over `lower(nullable_col)` deploy and then read NULL. A test in `test/announced-result-types.spec.ts` calls every registered scalar builtin with NULL arguments and fails if one announced non-null yields NULL.

**Nullability from the arguments**: `coalesce` announces non-null when any argument is non-null, which is what lets `coalesce((select max(n) from cfg), 10)` stand as a `limit` ([sql-select.md §3.6](sql-select.md#36-limit-and-offset-clauses)):
```typescript
inferReturnType: (argTypes, argNullable) => ({
  typeClass: 'scalar',
  logicalType: findCommonType(argTypes),
  nullable: argNullable === undefined || argNullable.every(nullable => nullable),
})
```

### Omitting the return type

Declaring neither `returnType` nor `inferReturnType` yields `ANY_TYPE` — the engine's
"unknown scalar type". This is safe but not free:

- `ANY_TYPE` sets neither `isNumeric` nor `isTextual`, so `insertCrossTypeCoercion`
  (`planner/building/coercion.ts`) leaves both operands of a comparison alone and the
  generic runtime comparison decides. That is the correct answer for an unknown type, but
  it forfeits plan-time typing and comparison specialization (the `compare-fast` path in
  `runtime/emit/binary.ts`).
- So **declare the real type whenever you know it**. A wrong declared type is worse than
  none: while the default was `REAL_TYPE`, the planner believed every undeclared function
  returned a number and cast the *other* side of a comparison to REAL, so
  `my_text_func(x) = 'abc'` silently became `… = 0` and was always false.
- `Database.createScalarFunction` / `createAggregateFunction` never pass a `returnType`, so
  every function registered through *those* two lands on this default. A plugin that builds
  its own schema and registers it through `Database.registerFunction` declares its own.
- Omitting the return type is the only accepted way to say "unknown". A `returnType` that is
  *present but malformed* is rejected at registration with a `MisuseError` naming the
  function and the offending field — it is never quietly downgraded to `ANY_TYPE`. The one
  contract, shared by `Database.registerFunction` and all the `create*` helpers, lives in
  `normalizeFunctionSchema` (`func/registration.ts`); `docs/plugins.md`
  § Declaring return types states it for plugin authors.
- Every **built-in** scalar function now declares a `returnType` or an `inferReturnType`,
  with one deliberate exception: `json_extract`, whose result shape depends on the data
  rather than on the argument types, declares `ANY_TYPE` explicitly. The shared shape
  constants live in `func/builtins/return-types.ts` (`TEXT_RETURN`, `INTEGER_RETURN`,
  `REAL_RETURN`, `NUMERIC_RETURN`, `BOOLEAN_RETURN`, `BLOB_RETURN`, `JSON_RETURN`,
  `ANY_RETURN`, plus `_NOT_NULL` variants and the `scalarReturn(type, nullable)` builder
  for the types with no constant). Every built-in scalar, aggregate and window function declares through
  them — use them rather than re-spelling the four-field literal. They are re-exported from
  the package index, so plugins outside this repo can use them too.
- A function whose result is not closed over its argument's type must declare the wider
  type rather than infer the argument's. `sqrt`, `pow` and `power` all declare REAL for
  this reason: `sqrt(int_col)` claiming INTEGER would make the write path skip conversion
  and store `1.4142135623730951` in an INTEGER column. `sum()` declares `NUMERIC` for the
  same reason, and deliberately does *not* narrow to its argument's type: its exact/approx
  accumulator split routes per **value**, so even a REAL-typed column whose rows happen to
  hold safe integers can finalize a `bigint` past 2^53. The exception is a quantity argument
  ([types.md § Quantity types](types.md#quantity-types)): `sum(len)` announces the argument's
  own type for either stored form, and for a REAL-stored one `sum`'s `bindArgs` binds a
  finalize that turns a `bigint` total into a `number`, so the announcement holds in every
  place the aggregate runs (grouped, window, materialized-view maintenance and rollup).
  `avg` and `total` keep a REAL-stored quantity only — an average of whole cents is not
  whole, and `total` always adds in floating point — and need no runtime change, since both
  always return a `number`. All three keep their static `returnType`, which the
  materialized-view delta gate reads to decide whether a sum is maintained incrementally.

Because of that default, **`validateArgTypes` must let an argument through whose type the
planner cannot classify** — rejecting `ANY` at plan time makes the function unusable over
any user-defined function's result. Use the shared
`isNumericOrUnknownType` predicate (`types/builtin-types.ts`) rather than a bare
`isNumeric` check: it accepts a numeric type, `ANY`, or `NULL`, and defers the decision to
the implementation, which returns null for input it cannot use. (Accepting `NULL` is also
what makes `abs(null)` return null instead of raising `Invalid argument types`.)

`validateArgTypes` runs at build time whether or not the function also declares
`inferReturnType`, for scalar and aggregate functions alike, and an aggregate registered as
a window function carries its aggregate's check (`sum(x) over (…)` rejects what `sum(x)`
rejects). Return a string instead of `false` to say why — it is appended to the
`Invalid argument types for …` error. `sum`, `avg` and `total` use this to reject TEXT,
JSON, BLOB and temporal arguments with a `cast` hint (`isSummableType`, which is
`isNumericOrUnknownType` plus BOOLEAN); an ANY argument passes, and the aggregate's step
raises on a non-number at run time instead.

### Built-in Polymorphic Functions

The following built-in functions use type inference:

- **Numeric functions**: `abs()`, `round()`, `nullif()`, `sqrt()`, `floor()`, `ceil()`, `ceiling()`, `clamp()`
- **Common type resolution**: `coalesce()`, `iif()`, `greatest()`, `least()`, `choose()` — all five return one of their arguments *verbatim*, so their declared type must cover every argument they could pick. That is exactly a set operation's output column, so the fold is `mergeSetOpAdvertisedType` (`findCommonType` in `func/builtins/scalar.ts`): identical types keep theirs, a NULL argument yields to the other side (`greatest(int_col, null)` stays INTEGER), differing builtin numerics merge to `NUMERIC`, and an irreconcilable pair is `ANY` (`coalesce(int_col, text_col)`). See "Semantic ordering".
- **String functions**: `length()`, `upper()`, `lower()`, `trim()`, `ltrim()`, `rtrim()`, `substr()`, `substring()`, `replace()`, `reverse()`, `lpad()`, `rpad()`, `instr()`
- **Aggregate functions**: `MIN()`, `MAX()`; `SUM()`, `AVG()`, `TOTAL()` over a quantity type (see above)
- **Window navigation**: `LAG()`, `LEAD()` — arg[0] passed through, folded with the optional default arg[2] through the same merge, since the default is emitted verbatim when the offset runs off the partition. arg[1] (the offset) never surfaces in the result.
- **Arithmetic operators**: `+`, `-`, `*`, `/`, `%` — see the promotion table below

---

## Binary operator result types

**One classification, read by the planner and the evaluator.** Which operator spellings
behave which way lives in a single table, `classifyBinaryOperator` in
`src/planner/analysis/binary-operator-class.ts`. Every consumer dispatches on it — the
announced result type (`BinaryOpNode.generateType`), the per-row body (`buildBinaryOpSpec`,
`runtime/emit/binary.ts`), collation-lattice validation (`isComparisonOperator`),
cross-type coercion insertion (`building/expression.ts`) and the object-valued parameter
guard (`analysis/scalar-param-usage.ts`) — so an operator cannot be *evaluated* as one thing
and *announced* as another, nor be recognized by one analysis and missed by the next.
Matching is case-insensitive — internally synthesized ASTs do not always uppercase keyword
operators (`util/mutation-statement.ts` builds `operator: 'and'`).

| Class | Operators | Announced result type |
|---|---|---|
| comparison | `=` `==` `!=` `<>` `<` `<=` `>` `>=` | `BOOLEAN` |
| is | `IS` `IS NOT` | `BOOLEAN`, never NULL |
| in | `IN` | `BOOLEAN` |
| logical | `AND` `OR` `XOR` | `BOOLEAN` |
| like | `LIKE` | `BOOLEAN` |
| concat | `\|\|` | `TEXT` |
| arithmetic | `+` `-` `*` `/` `%` | see below |
| *(unclassified)* | anything else | `ANY` — `buildBinaryOpSpec` raises `UNSUPPORTED`, so no value exists to describe |

Only the comparison and `IS` classes resolve a collation across their operands
(`isComparisonOperator`, [Comparison collation resolution](types-collations.md#comparison-collation-resolution)).
`LIKE` is deliberately excluded: `buildLikeOpSpec` ignores collation entirely, so a conflict
raised there would be about a collation the operator never applies.

Arithmetic takes the first of three arms:

1. **A temporal operation table case** — `date - date` → `TIMESPAN`, `timespan / timespan`
   → `REAL`. See [Temporal arithmetic](types.md#temporal-types) for the table.
2. **Both operands have a numeric class** — promotion on the operand *classes*, first match wins:

   | Operand class pair | Operator | Result | Why |
   |---|---|---|---|
   | either side `NUMERIC` | any | `NUMERIC` | a `NUMERIC` operand is already `number \| bigint`; nothing narrower can be promised |
   | `REAL` + `REAL` | any | `REAL` | both value spaces are `number` only, and the number path yields a `number` or null |
   | `INTEGER` + `REAL` (mixed) | any | `NUMERIC` | `mixedBigIntArithmetic` keeps a `bigint` INTEGER operand in the bigint domain when the REAL side holds an integral value, so `int_col + real_col` over `(9007199254740993, 2.0)` returns a `bigint` — outside what `REAL` claims |
   | `INTEGER` + `INTEGER` | `/` | `NUMERIC` | real division on the number path (`1/2` → `0.5`), truncating on the bigint path |
   | `INTEGER` + `INTEGER` | `+ - * %` | `INTEGER` | |

   An operand's class is the builtin numeric value space its values inhabit (`numericPromotionClass`, `types/builtin-types.ts`): `NUMERIC` by name, otherwise `REAL` or `INTEGER` by `physicalType`, the same split `buildConformanceCheck` applies for [R2](types.md#physical-representation). So a plugin-registered `isNumeric` type stored as REAL promotes like `REAL` (`len * len` over a REAL-stored `LENGTH` announces `REAL`, not `INTEGER`), and one stored any other way (TEXT, BOOLEAN, OBJECT) has no class and takes the third arm.

   **Quantity types.** A type that sets `isQuantity` ([types.md § Quantity types](types.md#quantity-types)) is then kept where the operation leaves its measure unchanged (`quantityArithmeticResult`, `types/builtin-types.ts`). Below, `Q` is a quantity type, `Q'` a different one, and `n` any other operand with a numeric class; a custom numeric type without the flag counts as `n`. Step 1 picks a candidate:

   | Expression | Candidate |
   |---|---|
   | `Q + Q`, `Q - Q`, `Q % Q` (same type on both sides, compared by name) | `Q` |
   | `Q * n`, `n * Q`, `Q / n`, `Q % n` | `Q` |
   | anything else: `Q * Q`, `Q / Q`, `n / Q`, `n % Q`, `Q + n`, `n - Q`, and every operator between `Q` and `Q'` | none |

   Step 2 checks the candidate against the stored form of `Q`, with `P` the builtin type the table above gives:

   - `Q` stored as REAL: the candidate always stands. `buildNumericOpSpec` evaluates an expression announced as a REAL-stored quantity in floating point rather than through `mixedBigIntArithmetic`, which can return a `bigint` and truncates `/` (`7.0 / 2n` gives 3), so the value is always a `number`.
   - `Q` stored as INTEGER: the candidate stands only when `P` is `INTEGER`. `cents + cents`, `cents % cents`, `cents * 2` keep it; `cents / 2` and `cents * 1.5` can be fractional and announce `P`.

   With no candidate, or one that does not stand, the announcement is `P`; a combination that makes no sense as a measure is never an error. The announced type is the quantity operand's own object, never a copy, because the write path and `mergeSetOpColumnType` compare types by identity. Nullability does not depend on this rule.
3. **Otherwise** → `ANY`. The declared types settle nothing, so
   `buildCoercingArithmeticRun` decides per row: a TEXT operand holding a duration string
   yields a TIMESPAN string, an ordinary string coerces to a number (`'123' + 0` → `123`,
   `'abc' + 0` → `0`). No concrete type describes both. `ANY` is the same answer
   `mergeSetOpAdvertisedType` gives an irreconcilable operand pair, for the same reason: it
   imposes no R2 constraint, its `parse` is pass-through, and it is never identical to a
   declared column type, so every consumer converts rather than trusting it. Ordering is
   unaffected: neither `ANY` nor the concrete types this arm could otherwise name carries
   [semantic ordering](types-ordering.md#semantic-ordering), so `order by ('123' + 0)` ranks by storage
   class and collation either way.

**Arithmetic nullability.** Arithmetic announces `nullable` even over two non-nullable
operands, because it can *produce* NULL from non-null input: `buildNumericOpSpec` nulls a
non-finite result (`1/0`, `%` by zero, REAL overflow to `Infinity`) and `runTemporalCase`
nulls a value its declared kind cannot parse. The one exception is `+ - *` over two
`INTEGER`-class operands (above) — the only shape with no non-finite path — where the operands' own nullability
stands. That exception is load-bearing: the lens prover uses expression nullability to
prove a computed `v + 1` column NOT NULL. Under `QUEREUS_REPR_STRICT` the statement egress
seam asserts that every result column announced non-null yields no NULL (see
[types.md § Enforcement](types.md#enforcement-quereus_repr_strict)), so an inference that
misses a null-producing path fails the strict test run.

## Unary operator result types

| Operator | Operand | Announced result type |
|---|---|---|
| `NOT` | any | `BOOLEAN`, nullability preserved |
| `IS [NOT] NULL/TRUE/FALSE` | any | `BOOLEAN`, never NULL |
| `~` | any | `INTEGER` |
| `- +` | numeric or `TIMESPAN` | the operand's own type (negation/pass-through stays in it) |
| `- +` | anything else | `ANY`, nullable |

The last row matters: `runtime/emit/unary.ts` value-sniffs a non-numeric operand per row —
a duration string yields a TIMESPAN string, numeric text yields its number, anything else
yields null — so the operand's type is not one of the answers. `select -'42'` used to
announce `TEXT` while producing the number `-42`.

## Nullability of a column read through a relation

A relational operator can change what a column may hold without changing a single value: an outer join pads one side with NULLs, and a filter removes the rows where a column is NULL. Both show in the column's announced nullability, which is what the lens prover, the maintained-table shape check and a statement's result columns read.

### Outer joins

Every rule above starts from its operands' announced types, and a column operand's type is fixed when the reference is resolved. A reference resolved above an outer join to the side the join pads with NULLs (the right side of `left join`, the left of `right join`, either side of `full join`) carries that column's type widened to nullable, as the join's own output does, so `b.x + 1`, `b.x collate nocase` and the key of `group by b.x` over `a left join b` announce nullable even when `b.x` is declared NOT NULL (`planner/scopes/null-supplying.ts`). The join's ON / USING condition resolves against each side's own types, since it compares real rows.

### Filters

A filter (`where`, `having`, or a residual filter the optimizer re-applies) announces a column not null when a top-level conjunct of its predicate rejects every row where that column is NULL (`nonNullAttributesUnder`, `planner/analysis/null-rejection.ts`; `FilterNode.getType` / `getAttributes`). For a bare column `c` the recognized conjuncts are `c is not null`, `not (c is null)` and `not c` (NULL there makes the conjunct NULL, so the row is dropped). Only the top-level `and` chain is read. Guard discharge for partial unique indexes and implication-form CHECK constraints (`buildPredicateFacts`, `planner/util/fd-utils.ts`) and the contradiction check ([optimizer-rule-families.md § Predicate contradiction detection](optimizer-rule-families.md#predicate-contradiction-detection)) read the same recognizer.

So `select s.id as entity_id from Src s where s.id is not null` announces `entity_id` not null, and a maintained table over that body can declare the column `not null` while `s.id` remains the derived key ([materialized-views.md § Declared shape](materialized-views.md#create-table--maintained-as-declared-shape-form)).

What stays nullable:

- A disjunction (`c is not null or d = 1`), a negated conjunction, a `case` arm or a subquery: none is a top-level conjunct.
- The column read through the padded side of an outer join above the filter, re-widened as described above. This holds for an expression over that column too.
- An expression over the narrowed column (`lower(s.name)` under `where s.name is not null`) and a `group by` key over it. Both take their type from the FROM clause, which is resolved before the filter is applied. Only a column a projection passes through unchanged carries the narrowing, because a bare column reference takes the type its source publishes (`effectiveProjectionType`, `planner/nodes/project-node.ts`).
- `returning` of an `update` or `delete` whose `where` narrows: it resolves against the target table's row.

The narrowing touches announced nullability only. Keys, `isSet`, row constraints and every physical property (functional dependencies, equivalence classes) are the source's, so the derived key of a body is the same with or without the filter.

**Why it holds through optimization.** A statement's result type (`Statement.getColumnDefs`) and a materialized view's or maintained table's backing shape (`deriveBackingShape`) are read from the optimized plan. Rules move a filter (pushdown to one side of a join, merging two filters into one `and`) but keep it above the rows it filters, and nothing is pushed to the side an outer join pads. When a module claims `c is not null` handled, `rule-select-access-path` uses it for no seek key, so `reattachUnconsumedConstraints` puts it back in a filter above the scan. It drops the filter only when the column is declared NOT NULL and verified (`columnNeverNullOnRead`), and then the column's type is already not null. A change that turns `is not null` into a seek bound must keep the announcement; a `NOTE:` at `reattachUnconsumedConstraints` says so.

**Columns whose NOT NULL is unverified.** A column declared NOT NULL whose stored rows are not verified against it ([module-capabilities.md § Constraint verification state](module-capabilities.md#constraint-verification-state)) reads nullable and keeps its declaration as `declaredNotNull` (see [§ Declared and verified nullability](#declared-and-verified-nullability)). The maintained-table shape check compares declarations, so a body copying such a column needs no filter for the table to declare it `not null`; the table then reads the column as declared, unverified ([materialized-views.md § Declared and verified NOT NULL](materialized-views.md#declared-and-verified-not-null)). One `is not null` conjunct per such column (`where required is not null`) makes the column verified instead, and leaves the rows that break the declaration out of the table.

#### Rejected alternatives

- Relax the maintained-table shape check so that a declared `null` column accepts a body deriving not null. Declined: a declaration says what has to hold, and the check stays exact in both directions.
- `coalesce(c, …)` in the body. It narrows the type, but the projection is then a computed column rather than a pass-through one, so the derived key is lost.
- Resolve select-list references through a scope narrowed by the `where` clause, so that `lower(s.name)` narrows too. Broader, but it changes the type captured by every reference above a `where`. Revisit when comparisons such as `c = 3` are recognized as rejecting NULL.
- Announce result types from the plan as built rather than as optimized. Not needed while `is not null` is never consumed as a seek key; it becomes needed once a NULL-rejecting predicate can be consumed that way.

## Declared and verified nullability

A column's NOT NULL is two facts: what the declaration requires (the obligation), and whether the stored rows are known to meet it (verification). A column marked unverified on its registered table ([module-capabilities.md § Constraint verification state](module-capabilities.md#constraint-verification-state)) has the first without the second. `ScalarType` (`common/datatype.ts`) records both:

| State | `nullable` | `declaredNotNull` |
| --- | --- | --- |
| declared and verified | `false` | ignored |
| declared, unverified | `true` | `true` |
| nullable | `true` | absent |

`nullable` keeps its meaning, "a read may yield NULL", and every planner conclusion reads it alone: IS NULL folds, `count(x)`, UNIQUE promoted to a key, foreign-key and join reasoning, access paths, and the strict-mode check on announced types. `declaredNotNull` is the obligation, read as `declaresNotNull(type)`. It exists for a check that compares a declaration against a derived type: the lens prover reads it (`isUnverifiedNotNull`) to demote `lens.nullability-mismatch` per column ([lens-prover.md § Coverage checklist](lens-prover.md#coverage-checklist)), and the maintained-table and materialized-view shape checks compare a table's declared NOT NULL with `declaresNotNull` of the body's output ([materialized-views.md § Declared and verified NOT NULL](materialized-views.md#declared-and-verified-not-null)). Only the helpers in `common/datatype.ts` (`nullSupplied`, `withNullability`, `withoutDeclaredNotNull`, `mergeNullability`, `declaresNotNull`, `isUnverifiedNotNull`, `declaredReading`, `inferUnderBothReadings`) touch the field.

**Where it starts.** `tableColumnReadType` (`planner/type-utils.ts`) is the only source: a column declared NOT NULL that `columnNeverNullOnRead` says may read NULL — one marked unverified on its table, or a maintained table's column whose body does not verify it (`TableDerivation.unverifiedNotNull`). Write-side row images (`columnSchemaToScalarType`) never carry it. They read the declaration only where it holds: CHECK, foreign-key and RETURNING expressions see the row after NOT NULL is enforced. A row image read before that types each column by what reaches it — a DEFAULT's `new.<col>` and a generated column by the supplied value (`default-scope.ts`, `generated-column-scope.ts`), the OR REPLACE default substitution and a view insert's envelope as nullable — because `x is null` over a non-nullable type folds to false ([optimizer-const.md § 5a](optimizer-const.md#5a-type-driven-scalar-simplification)). A function's type cannot create it either: a registered return type or relation column (`normalizeScalarType`, `func/registration.ts`) and a scalar or aggregate `inferReturnType` result have the mark removed (`withoutDeclaredNotNull`). A scalar call's result can still carry it, by the rule for expressions below.

**How it propagates.**

- Pass-through keeps it. A relational node that forwards its source's column type forwards the same object: filter, sort, limit, distinct, alias, CTE and CTE reference, view, subquery in FROM, window source columns, the preserved side of a join, a bare column in a projection, `x collate c`.
- Null supply drops it. On the padded side of an outer join (and references resolved above it, `NullSupplyingScope`), in a scalar subquery that may find no row, and in a zip or fan-out branch that may be absent, NULL comes from the query's structure rather than a broken declaration, so each site calls `nullSupplied()`.
- Merges combine both readings (`mergeNullability`). A set operation, VALUES rows, a union-all gather and a zip key are nullable when any input is, and declared NOT NULL only when every input declares it, verified or not.
- Expressions keep it when they can be NULL only because an operand's declaration is unverified. The node runs its one type inference twice (`inferUnderBothReadings`): on its operands as they are (the verified run), and with every unverified operand read as not null (`declaredReading`, the declared run). When the verified run is nullable and the declared run is not, the result is the verified run marked declared NOT NULL; otherwise the verified run stands unchanged. The declared run happens only when an operand is unverified and the verified run is nullable, so a query over verified columns infers each node once. Unary and binary operators, `case` (over its `then` and `else` arms), `cast`, `between` and a scalar function call with an `inferReturnType` work this way; that is why `inferReturnType` must be pure ([plugins.md](plugins.md)). No inference reads `declaredNotNull`, so there is no second rule beside a node's own to drift from it. `x collate c` keeps its operand's type and so already passes the mark through. Aggregates and window functions receive logical types only and announce a fixed nullability, so `min(v)` stays plainly nullable (an empty group yields NULL whatever the stored rows hold); `in`, `exists` and literals are fixed too.

  Over unverified `v`, `w` (text) and `i`, `j` (integer), each answer comes from the node's existing rule:

  | Expression | Verified run | Declared run | Result |
  | --- | --- | --- | --- |
  | `v \|\| 'x'`, `i + j`, `-i`, `i between 1 and j` | nullable | not null | declared, unverified |
  | `coalesce(v, w)`, `upper(v \|\| w)` | nullable | not null | declared, unverified |
  | `case when c then v else w end`, `cast(i as text)` | nullable | not null | declared, unverified |
  | `coalesce(v, 'x')`, `v is null` | not null | — | verified not null |
  | `nullif(v, '')`, `case when c then v end` | nullable | nullable | nullable |
  | `cast(v as integer)` (an empty or non-numeric string converts to NULL) | nullable | nullable | nullable |
  | `i / j` (a zero divisor yields NULL; only `+`, `-`, `*` over integers propagate operand nullability) | nullable | nullable | nullable |
  | `v \|\| n`, with `n` declared nullable | nullable | nullable | nullable |
  | `f.v \|\| 'x'`, with `f` on the padded side of an outer join (null supply already dropped the mark) | nullable | nullable | nullable |

- A filter that narrows `c` (§ Filters above) sets `nullable: false`, where the field is ignored: the filter removed the violating rows, so `c` is verified for that relation.
- A recursive CTE merges its two cases (`mergeNullability`): a row may come from either. The recursive case reads the CTE's own rows, so the builder types that self-reference, builds the step, and widens the self-reference by what the CTE then announces until nothing widens (`buildRecursiveCTE`, `planner/building/with.ts`). With the base case alone, `select n + 1, null from r` announced its second column NOT NULL. Copies that name fields one by one (the portable types in `planner/analysis/change-scope.ts`) drop it.

**Why a propagation mistake cannot change a query answer.** No planner conclusion reads `declaredNotNull`. A site that wrongly keeps it can only make a later NOT NULL declaration compared against it pass, and the column derived that way reads "declared, unverified" itself, so the planner still treats it as nullable. A site that wrongly drops it only makes that comparison stricter.

**Guard.** A `no-restricted-syntax` rule in `packages/quereus/eslint.config.mjs` refuses, outside `common/datatype.ts`, an object literal that spreads a value and sets `nullable` to anything but `false`. Widening a type by hand would keep the spread type's `declaredNotNull`; the rule makes that a lint failure.

**Announced types.** `Statement.getColumnDefs()` and `getColumnType()` hand out the planner's `ScalarType`, so a caller sees `declaredNotNull: true` beside `nullable: true` on such a column ([usage-types.md](usage-types.md)).

Rejected: a three-valued `nullable`, which breaks every plugin's type literal and forces a decision at each of the hundreds of sites that read the field, where keeping the boolean leaves every unexamined reader on the verified answer; and a side table keyed by attribute id, a second carrier for one fact that is lost wherever a type is copied without its attribute.
