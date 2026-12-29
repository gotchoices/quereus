# Quereus Type System

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

This document is the **overview**: the logical/physical split, the built-in types, validation
and coercion, comparisons and collations, and the plugin surface. The subsystems
large enough to read on their own live in the topic documents below.

## Topic documents

<!-- NOTE: a section that moved into a satellite left a one-line stub behind under its original
     heading, so its old anchor still resolves here. When linking real content that lives in a
     satellite, link the satellite — not the stub. -->

| Document | Covers | Written for |
| --- | --- | --- |
| [Semantic Ordering and Comparison Identity](types-ordering.md) | Types whose declared order differs from their storage order: the `semanticOrdering` / `collationAware` flags, and every surface that routes through `compare` or through `groupKey` identity. | An engine developer touching comparison, key, or identity code. |
| [Function and Operator Result Types](types-inference.md) | How a result type is announced before the value exists: `inferReturnType` / `validateArgTypes`, what an omitted return type costs, the one binary-operator classification the planner and the evaluator both read, and how an outer join or a `where c is not null` changes a column's announced nullability. | A function or plugin author, and anyone touching `BinaryOpNode.generateType`. |
| [Parameter Types](types-parameters.md) | Parameter typing end to end: inference from bound values, explicit type hints, and what is validated on every execution of a prepared statement. | An application developer binding parameters, and anyone touching `prepare()` or `ParameterScope`. |
| [Coercion and Value-to-Text Conversion](types-coercion.md) | Where a write converts each value to its declared column type and why exactly once, the type merge for set operations and multi-branch expressions, what a failed `cast` yields, and the single value-to-text conversion. | An engine or storage-module developer touching the write path, `cast`, or string rendering. |
| [Collations and Types](types-collations.md) | Type-specific collation support and how a collation is resolved and applied to a typed comparison. | A type or collation author, and anyone touching collation resolution. |

## Overview

Quereus implements a **logical type system** that separates type semantics from physical storage representation. This design provides strict type safety and extensibility while maintaining runtime performance.

### Core Principles

1. **Logical vs Physical Separation**: Types define validation and comparison semantics (logical) while values are stored using a small set of physical representations
2. **Strict Typing**: All type checking is strict - no implicit coercion between incompatible types
3. **Type-Specific Collations**: Collations are associated with specific types (primarily TEXT-based types)
4. **Plugin Extensibility**: Custom types can be registered via plugins
5. **Performance First**: Type information enables optimized comparisons without runtime type detection

### Design Decisions

- **Collations**: Type-specific. TEXT types support BINARY/NOCASE/RTRIM; numeric and temporal types have natural ordering
- **Type Enforcement**: Always strict - values must match declared types or be explicitly converted via conversion functions
- **Type Conversion**: Use functions like `integer()`, `text()`, `date()` instead of CAST syntax (though CAST is supported for compatibility)
- **Date/Time**: Native DATE, TIME, DATETIME types using Temporal API internally, stored as ISO 8601 strings
- **JSON**: Native JSON type with `PhysicalType.OBJECT` — values stored as JS objects in memory, serialized to JSON strings on disk
- **Constraints**: Length, precision, and other restrictions handled via CHECK constraints, not type definitions
- **Unknown type names**: A column, mutation-context variable, `ALTER TABLE … ADD COLUMN` / `ALTER COLUMN … SET DATA TYPE`, `declare schema` table or `cast(x as name)` whose type name names no registered type is an error, naming the type and the column (and table) or the cast. The name resolves by exact, case-insensitive match of the whole name or of its base name — the text before any `(…)` parameter list, so `varchar(100)` is `VARCHAR` and a registered `measure(3)` is `MEASURE`. SQLite's substring affinity rules are not consulted, so `point` is an error rather than INTEGER; SQLite's single-word spellings are registered aliases (`INT`, `INT2`, `INT8`, `TINYINT`, `SMALLINT`, `MEDIUMINT`, `BIGINT`, `CHAR`, `NCHAR`, `VARCHAR`, `NVARCHAR`, `CHARACTER`, `CLOB`, `STRING`, `FLOAT`, `DOUBLE`, `DECIMAL`, `BOOL`, `BYTES`, `BINARY`, `VARBINARY`, `INTERVAL`, `DURATION`). The check also runs when a stored table is reopened, so a persisted column whose type this process never registered fails to load, naming table and column, instead of reading as BLOB. The database option `strict_type_names` (default `true`) controls this; set it to `false` to get SQLite's behaviour back — the affinity rules (contains `INT` → INTEGER; `CHAR` / `CLOB` / `TEXT` → TEXT; `BLOB` → BLOB; `REAL` / `FLOA` / `DOUB` → REAL; `BOOL` → BOOLEAN; `NUMERIC` / `DECIMAL` → NUMERIC), then BLOB. A column declared with no type at all is BLOB either way. Checked at the entry points (`requireRegisteredTypeName` in `src/types/registry.ts`); everything behind them resolves through the lenient `inferType`, which returns the registered type for any name the check accepted.

---

## Type System Architecture

### Physical Types

Physical types represent how values are stored in memory and on disk:

```typescript
export enum PhysicalType {
  NULL = 0,
  INTEGER = 1,    // number | bigint
  REAL = 2,       // number (floating point)
  TEXT = 3,       // string
  BLOB = 4,       // Uint8Array
  BOOLEAN = 5,    // boolean
  OBJECT = 6,     // object (for JSON, custom types)
}

export type SqlValue = string | number | bigint | boolean | Uint8Array | JsonSqlValue | null;
// JsonSqlValue = { [key: string]: JSONValue } | JSONValue[]
```

#### Physical representation

A whole number could be held by either of two JavaScript forms — the `number` `5` or the
`bigint` `5n`. The engine pins one form per value (`util/numeric-canonical.ts`):

**R1 — canonical numeric form.** Holds for every `SqlValue` anywhere in the engine,
whatever its declared type, including `ANY` columns:

> A `SqlValue` is a JS `bigint` only when its magnitude is outside the safe-integer range
> (|v| > 2^53 − 1 = 9007199254740991). Every integer value inside that range is a JS
> `number`.

R1 constrains which values may be `bigint`; it does not constrain which `number`s may be
whole. A whole-valued `number` outside the safe range (e.g. `1e20` in a REAL position) is
not a violation, and `-0` is a safe integer that stays the `number` `-0` — it is neither
normalized to `0` nor widened.

**R2 — per-declared-type value space.** Holds for a value in a position of that declared
type; `null` is always admissible and nullability is a separate contract:

| declared type | admissible JS forms |
|---|---|
| INTEGER | `number` that is a safe integer, or `bigint` (necessarily outside the safe range, by R1) |
| REAL | `number` |
| NUMERIC | `number`, or `bigint` under R1 |
| BOOLEAN | `boolean` |
| TIMESTAMP | same as INTEGER — it is an integer instant, not a string temporal |
| TEXT and the string temporals (DATE/TIME/DATETIME/TIMESPAN) | `string` |
| BLOB | `Uint8Array` |
| JSON | native JS object/array, or a JSON scalar (`string`/`number`/`boolean`) |
| ANY | any of the above, each obeying R1 |

R2 does **not** constrain a *probe* value handed to a comparator: `REAL_TYPE.compare`
tolerating a `bigint` operand (an integer literal past 2^53 compared against a `real`
column) is comparator robustness against a value that is not a REAL, and stays.

**Why the safe-integer boundary and not "exactly representable as a double".** 2^53
itself (9007199254740992) is exactly representable but is not a *safe* integer —
2^53 + 1 is not representable, so arithmetic around the boundary stops round-tripping.
Under R1, 9007199254740992 is a `bigint`.

**Where canonicalization happens.** At the points where a value is *born* — never per-row
on read paths:

- **Literals**: the lexer emits `number` below the safe boundary, `bigint` above it.
- **Conversion**: `INTEGER_TYPE.parse`, `NUMERIC_TYPE.parse` and `TIMESTAMP_TYPE.parse` —
  the three integer-domain conversions — covering `cast(…)`, the conversion builtins, DML
  coercion of a differently-typed cell, and ALTER backfill.
- **Bound parameters**: canonicalized as they are stored into the statement's bound-args
  map (per-bind, not per-row).
- **Text read as a number**: `parseNumericText` (`util/coercion.ts`), behind arithmetic,
  unary operators and aggregate-argument coercion, reads a whole-number digit string past the safe range as
  an exact `bigint`, agreeing with `cast(… as integer)`. Fractional and exponent spellings
  (`'9007199254740993.0'`, `'1e20'`) stay doubles.
- **Arithmetic and aggregation results**: the bigint arms of binary/unary arithmetic and
  `sum()` narrow a result that lands back inside the safe range.

  The `number` arm of binary `+ - *` widens instead: when both operands are safe integers
  and the floating-point answer leaves the safe range, the operation is redone in bigint
  (`numberArithmetic`, `runtime/emit/binary.ts`), so `9007199254740991 * 3` is exactly
  `27021597764222973n` rather than a rounded double. For safe-integer operands the float
  answer is unsafe exactly when the exact answer is, so the check costs one
  `Number.isSafeInteger` per row and never fires needlessly. An expression announced REAL
  (REAL × REAL) is exempt — REAL holds `number` only, and a REAL product past 2^53 is a
  legitimately inexact double.

  `sum()` additionally **splits the two number domains** rather than deciding per
  addition which one the running total is in. A contribution joins the *exact* part iff
  it is a `bigint` or satisfies `Number.isSafeInteger`; every other numeric contribution
  — fractions, whole `number`s outside the safe range (`1e308`), `±Infinity`, `NaN` —
  joins a separate floating-point part. The two combine only at finalize, so a fold that
  saw any non-exact contribution finalizes to a `number` and a fold that saw none
  finalizes to the exact (R1-canonical) integer. The split is what makes the answer
  independent of the order rows were scanned in, which `merge`-associativity — and
  therefore materialized-view maintenance — depends on. The predicate is
  `Number.isSafeInteger` and not `Number.isInteger` precisely because a whole `number`
  past the safe boundary is not exact in the integer sense; treating it as exact would
  put a `bigint` in a REAL-typed result, violating R2.

  `sum()`'s `algebra.decode` is therefore observational only over the exact-integer part:
  one stored value per group cannot carry the split apart. The write side already gates on
  this — the delta-aggregate arm delta-maintains `sum` only over an INTEGER-physical
  argument column, where the floating-point part is always empty.

Rows returned from a virtual-table `query()` and values returned from user-defined
functions are held to R1 by contract rather than by per-row coercion — every consumer
already tolerates both forms, so coercing there would cost where there is nothing to win.
Built-in functions are on the same footing and must simply return the canonical form:
`random()` draws a safe integer, so it returns a `number`; `abs()` preserves magnitude, so
canonical input gives canonical output.

**Downstream operators must be exact over the whole integer domain.** Because arithmetic
narrows, an operator can now receive as a `number` a value that previously reached it as a
`bigint` — so a fixed-width implementation is a wrong answer, not merely a representation
wart. Bitwise NOT is the live example: JS `~` coerces through ToInt32, so `~x` is computed
as `-x - 1` arithmetically instead (`runtime/emit/unary.ts`).

**BOOLEAN stays a first-class runtime value.** The alternative — canonicalize booleans to
0/1 at ingress and make BOOLEAN purely logical — was considered and rejected: `boolean`
is a user-visible result value with its own `PhysicalType`, its own `compare` and its own
JSON round-trip, and the only thing the change would buy is deleting the boolean arms of
the storage-class dispatch helpers, which measurement (see the accepted-tradeoff `NOTE:`
on `compareSqlValuesFast` in `util/comparison.ts`) says are worth nothing. Those arms are
also not removable on other grounds: an `ANY` column may legitimately hold a boolean, so
a numeric comparison can meet one regardless of what R2 says about declared BOOLEAN
positions.

**These `typeof` branches are not debt.** R1/R2 are correctness rules, not a license to
delete runtime storage-class dispatch: the per-row `typeof` branches measure at 0–2 ns
against a ~143 ns/instruction dispatch floor (accepted-tradeoff `NOTE:`s on
`compareSqlValuesFast` and at the `numeric-fast`/`compare-fast` branches in
`runtime/emit/binary.ts`), and probe values, `ANY` columns, and uncanonicalized
vtab/UDF output all still reach them.

**API surface.** Canonicalization is visible to embedders through `eval` /
`iterateRows` / UDF arguments / vtab `update()` inputs as a `typeof` change, never a
value change: a parameter bound as a small `bigint` (`stmt.bind(1, 5n)`) is used, stored
and returned as the `number` `5`, and a bigint arithmetic or `sum()` result landing back
inside the safe range is a `number`. An embedder relying on a `bigint` round-trip for
safe-range values must re-widen on its own side. Both changes move toward the form the
same value would have had if written as a literal.

#### Enforcement: `QUEREUS_REPR_STRICT`

R1 and R2 are enforced by coercion only where the engine MINTS values. At the three ingress
boundaries it deliberately does not coerce — rows out of a virtual-table module's
`query()`, values out of a user-defined scalar function, and rows out of a table-valued
function — the rules are a **contract**, and an opt-in strict mode verifies it. Set the
environment variable `QUEREUS_REPR_STRICT=1` (or run `yarn test:repr-strict`, which is
`node test-runner.mjs --repr-strict`). This is the same shape as the two existing runtime
harnesses, `QUEREUS_FORK_STRICT` and
`QUEREUS_CONTEXT_STRICT` (see `runtime/strict-flags.ts` and `docs/runtime.md`).

The flag is read once at module load. With it off, every check is a single already-false
branch and nothing is built at emit time on the checker's behalf; the checker itself lives
in `runtime/strict-representation.ts` and throws `QuereusError(INTERNAL)` naming the seam,
the column or argument, the declared type, the value's JavaScript form and a truncated
rendering of the value. R2's predicate itself lives one layer down, in
`types/representation.ts` (`conformsToType` / `buildConformanceCheck`), because the DML
write path guards its conversion skip with the same question — see
[Where coercion happens](types-coercion.md#where-coercion-happens-and-why-exactly-once). One definition, so the checker and the write path cannot drift apart on what
"conforms" means.

Five seams, each chosen so a violation is reported at the layer that CAUSED it:

| seam | what is checked | against |
|---|---|---|
| virtual-table scan output (`runtime/emit/scan.ts`) | each row a module's `query()` yields | the table's declared column types — R1 + R2 |
| table-valued function output (`runtime/emit/table-valued-function.ts`) | each row a table-valued function yields, after row-width normalization | its declared column types — R1 + R2; a function declaring no columns gets R1 only |
| DML write (`runtime/emit/dml-executor.ts`) | the row about to reach `vtab.update`, after the pipeline's coercion pass | the declared column types — R1 + R2 |
| UDF return (`runtime/emit/scalar-function.ts`) | a scalar function's returned value | its schema's declared return type — R1 + R2 |
| statement row egress (`core/statement.ts`) | each row yielded to the caller | each result column's announced type — R1 + R2, and no NULL in a column announced NOT NULL; an announced `ANY` gets R1 only |

The egress seam is the backstop for an *expression* producing a non-canonical value (an
arithmetic path that forgot to narrow), which none of the other four sees. A result
column's ANNOUNCED type — the planner's `ScalarType` inference, reachable through
`Statement.getColumnDefs()` / `getColumnType()` — is now held to R2 as a matter of
correctness: every computed-column inference (literals, arithmetic promotion, CASE and
VALUES branch merges, `sum()`'s NUMERIC, LAG/LEAD defaults, polymorphic builtins,
untyped parameters) names a type whose value space the column's values inhabit, and
`test/announced-result-types.spec.ts` pins each shape. A column with no principled
concrete type announces **ANY**, which is an honest "no representation constraint —
convert before trusting", never a guess.

The seam asserts that announcement, including its `nullable` flag — an axis R2 alone does
not cover, since R2 admits null in every position. A result column announced NOT NULL that
yields a NULL cell fails, because the planner and the lens prover rely on that flag (the
lens prover rejects a `not null` logical column with no default whose body expression is
announced nullable, so a wrong non-null announcement lets an unsound lens deploy). For a
module or UDF author this means: a virtual table whose declared NOT NULL column returns
NULL from `query()`, or a function declared with a non-nullable return type (the
`*_RETURN_NOT_NULL` constants in `func/builtins/return-types.ts`, or a `returnType` /
`inferReturnType` with `nullable: false`) that returns NULL, fails strict-mode tests the
moment such a value reaches a result row. Declare the column or return type
nullable instead. The check reads the same per-statement column definitions as R1/R2, so it
always compares against the plan that produced the rows.

**No capability flag, and why.** A `representationFidelity` declaration on
`VirtualTableModule` (alongside `scanSnapshotIsolation`) was considered and rejected:
nothing would *behave* differently based on it. The engine tolerates both numeric forms
everywhere today and will continue to, so a module declaring "I am faithful" and a module
declaring nothing take the identical code path — a configuration knob with no consumer,
which rots. The obligation lives in the module contract prose (`vtab/module.ts`, and
`docs/plugins.md` § Declaring return types for functions) and the strict checker enforces
it in tests.

**Known gaps in coverage** (the checker is a net, not a proof):

- A scalar function with a `customEmitter` bypasses the UDF seam — its emitter builds its
  own `run`. Several builtins are in this category.
- Aggregate and window function results are not checked at their own seam; they reach the
  egress seam, which checks them against the result column's announced type.
- Values inside a JSON document are not walked; only the top-level `SqlValue` is checked.
- `yarn check` runs this mode over `packages/quereus` only. Table-valued functions in other
  packages (`quereus_basis_lifecycle` in `@quereus/sync`, the sample plugins) are checked only
  when those packages' suites are run with the flag set by hand.
- `@quereus/store`'s exported `decodeValue` / `decodeCompositeKey` return `BigInt(...)` for
  every integer-valued key, which violates R1 for small integers. They are key decoders and
  are not used to reconstruct rows, so no seam sees them — tracked as
  `backlog/debt-store-key-decode-returns-noncanonical-integers`.

### Logical Types

Logical types define the semantics and behavior of values:

```typescript
export interface LogicalType {
  // Identity
  name: string;                              // e.g., "DATE", "INTEGER", "TEXT"
  physicalType: PhysicalType;                // Physical storage representation

  // Validation
  validate?(value: SqlValue): boolean;       // Check if value is valid for this type
  parse?(value: SqlValue): SqlValue;         // Convert/normalize value to canonical form
  normalizeComparand?(value: SqlValue): SqlValue; // Convert a comparison operand to the stored spelling

  // Comparison
  compare?(a: SqlValue, b: SqlValue, collation?: CollationFunction): number;
  supportedCollations?: readonly string[];   // Which collations apply to this type

  // Serialization
  serialize?(value: SqlValue): SqlValue;     // Convert for storage/export
  deserialize?(value: SqlValue): SqlValue;   // Convert from storage

  // Metadata
  isNumeric?: boolean;
  isQuantity?: boolean;                      // Amounts of one measure; see Quantity types
  isTextual?: boolean;
  isTemporal?: boolean;

  // Sargable-range support (optional)
  // For monotone-but-lossy transforms (e.g. `date(ts) = D`), compute the
  // half-open range `[lowerInclusive, upperExclusive)` on the input value.
  // `kind` is named by the function schema's `rangeRewriteOnArg` trait;
  // see docs/optimizer-rule-families.md § "Sargable range rewrites".
  bucketBounds?(
    kind: string,
    value: SqlValue,
  ): { lowerInclusive: SqlValue; upperExclusive: SqlValue } | undefined;
}
```

### Column Schema

Columns reference logical types:

```typescript
export interface ColumnSchema {
  name: string;
  logicalType: LogicalType;
  notNull: boolean;
  primaryKey: boolean;
  defaultValue: Expression | null;
  collation?: string;  // Must be in logicalType.supportedCollations
  // ... other fields
}
```

### Scalar Type

Plan nodes use ScalarType which includes the logical type:

```typescript
export interface ScalarType {
  typeClass: 'scalar';
  logicalType: LogicalType;
  nullable: boolean;
  /** With nullable: true only — declared NOT NULL at the source, stored rows unverified. */
  declaredNotNull?: boolean;
  collationName?: string;
  /** Provenance of collationName: 'explicit' | 'declared' | 'default' (absent = 'default'). */
  collationSource?: CollationSource;
  isReadOnly?: boolean;
}
```

This ensures type information flows through the entire planning and execution pipeline.
Planner conclusions read `nullable` alone; `declaredNotNull` keeps a declaration that is not verified against the stored rows, and is dropped wherever the query itself supplies NULL ([types-inference.md § Declared and verified nullability](types-inference.md#declared-and-verified-nullability)).

---

## Built-in Types

### Numeric Types

**INTEGER**
- Physical: `PhysicalType.INTEGER`
- Values: `number` (safe integers) or `bigint` (only outside the safe range — see
  [Physical representation](#physical-representation))
- Comparison: Numeric ordering
- Collations: None
- Text conversion (`cast('…' as integer)`, `integer('…')`, and the plan-time cast the
  planner inserts for a numeric-vs-text comparison) reads the leading integer run and
  returns a `number` while it stays a safe integer, an exact `bigint` beyond that —
  the same boundary the lexer applies to INTEGER literals. There is **no 64-bit clamp**:
  `cast('99999999999999999999999999' as integer)` is exact rather than SQLite's
  `INT64_MAX`, matching Quereus' arbitrary-precision integer literals.
- Number conversion follows the same rule: a finite whole `number` past the safe boundary
  widens to an exact `bigint`, so `cast(1e20 as integer)` — and `insert into t(int_col)
  values (1e20)` — stores exactly `100000000000000000000`, matching the digit and text
  spellings of the same value. Fractional values truncate as before; `NaN`/`±Infinity`
  are still rejected by `validate` at a write.

**REAL**
- Physical: `PhysicalType.REAL`
- Values: `number` (floating point)
- Comparison: Numeric ordering with NaN handling (NaN sorts smallest, NaN = NaN). A
  `bigint` operand is tolerated even though it is outside REAL's value space — the
  shared index/PK comparators hand through raw storage-class values, so a `real` column
  compared against an integer literal past 2^53 arrives as one — and is ordered by exact
  mathematical value, not rounded through `Number()`. The NaN rule is NOT exclusive to
  the declared type: the engine's untyped / storage-class NUMERIC ordering
  (`compareSqlValuesFast`) applies the same one, because both run the single
  `compareNumericTotal` (`util/comparison.ts`) — see
  [Semantic ordering](./types-ordering.md#semantic-ordering) for why they must agree
- Storage: a store-backed table keeps NaN and ±Infinity as `{"$real":"NaN"|"Infinity"|"-Infinity"}` markers in its row JSON — see [Row Serialization](./store.md#row-serialization)
- Collations: None

**NUMERIC** (SQLite's NUMERIC affinity — integer if it fits, else real)
- Physical: `PhysicalType.REAL`
- Values: `number` or `bigint` under R1 (see
  [Physical representation](#physical-representation)) — both halves are accepted by
  `validate`/`parse`, so a NUMERIC column can hold a whole number past 2^53 in exact
  `bigint` form, including one written as text
  (`insert into t(numeric_col) values ('9007199254740993')`), while `parse` narrows a
  safe-range `bigint` to `number`. Only an all-digit string takes the integer arm; a
  fractional spelling (`'9007199254740993.0'`) falls through to REAL and rounds, as in
  SQLite
- Comparison: numeric ordering with REAL's NaN handling (NaN sorts smallest, NaN = NaN).
  Mixed `number`/`bigint` pairs are ordered by exact mathematical value — INTEGER, REAL and
  NUMERIC share one comparator (`compareNumericWithNulls`, `types/builtin-types.ts`), whose
  body is the same `compareNumericTotal` (`util/comparison.ts`) the untyped storage-class
  ordering uses
- Collations: None

**BOOLEAN**
- Physical: `PhysicalType.BOOLEAN`
- Values: `boolean` (true/false)
- Comparison: false < true
- Collations: None

#### The numeric seek key space

A numeric index key's identity is its **value**, not the JavaScript representation
(`number` vs `bigint`) that happens to hold it. Three independent layers implement that
identity and must never disagree:

- **the hash/set membership key** — `canonicalNumeric` in `src/util/key-serializer.ts`
  puts `number`, `bigint` and `boolean` under one `n:` tag and routes integer-valued
  numbers through `BigInt(n)`, so `5`, `5.0` and `5n` all serialize to `n:5`;
- **the in-memory index and primary-key BTrees** — ordered by the column's declared
  logical type `compare`; `INTEGER`, `REAL` and `NUMERIC` all rank a mixed
  `number`/`bigint` pair by exact magnitude (`compareNumericTotal`);
- **the persistent store's key bytes** — `encodeNumeric` in
  `@quereus/store`'s `common/encoding.ts` uses a single numeric tag with an exact
  residual tie-break, so integers and reals interleave by magnitude: `5n` and `5.0`
  encode identically, `9007199254740993n` and `9007199254740992` do not.

Because all three agree, `INTEGER`, `REAL` and `NUMERIC` are one **seek key space**: an
index seek keyed by a value of one may be issued against a column declared another
without missing a row. `sharesSeekKeySpace` (`src/types/builtin-types.ts`) is the
plan-time predicate; `rule-key-set-seek` and the index-nested-loop candidate builder both
gate on it. Three consequences worth stating explicitly:

- **The key value is never coerced.** Converting it into the target column's type would
  truncate (`INTEGER_TYPE.parse(1.5)` → `1`) and mint a key for a value `=` calls
  unequal — a wrong answer wherever no residual re-check survives above the seek.
- **`BOOLEAN` is not in the space**, even though the key serializer and the store's byte
  encoding both fold booleans into it. `BOOLEAN_TYPE.compare` ranks by `a === b`, so a
  memory BTree over a boolean column is ordered by a comparator the probe side does not
  share. Plugin-registered numeric types are excluded for the same reason: they supply
  their own `compare`.
- **An untyped (`ANY`) side needs no shared space**: no pair reaching the gate converts
  either operand, so `declaredValueClass` confines a seek's keys to the target column's class
  ([Optimizer Rules](optimizer-rules.md)).

Outside this key space, the transaction change log's key codec is a fourth numeric keyer that must still keep `NaN`, `+Infinity` and `-Infinity` apart and fold `-0` onto `0` (docs/runtime.md § deferred constraint checks).

### Text Types

**TEXT**
- Physical: `PhysicalType.TEXT`
- Values: `string`
- Comparison: Collation-based
- Collations: BINARY (default), NOCASE, RTRIM, custom

### Binary Types

**BLOB**
- Physical: `PhysicalType.BLOB`
- Values: `Uint8Array`
- Comparison: Byte-by-byte
- Collations: None
- Conversion: `blob(value)` / `cast(value as blob)` on a string is **literal UTF-8** —
  the string's bytes, with no hex sniffing. `cast('6162' as blob)` is the four
  bytes of `'6162'`, not the two bytes `x'6162'`. Use `unhex(x)` to parse a hex
  string into bytes, and `hex(x)` for the reverse (uppercase, no separator).
  `hex` runs a non-blob argument through that same blob conversion first, so
  `hex('ab')` is `'6162'`; `unhex` takes text only and answers `NULL` for
  anything else, including a blob.

### Temporal Types

**DATE**
- Physical: `PhysicalType.TEXT` (ISO 8601 string: "YYYY-MM-DD")
- Values: ISO date strings
- Validation: Must parse as a bare date, or as a datetime string (bare, offset, `Z`, or `[zone]`) from which a date can be extracted. A `[zone]` that cannot be resolved, including a valid name the runtime has no data for, is rejected unless an offset names the instant.
- Comparison: Lexicographic (ISO strings sort correctly), after text operands convert as a write would, so text carrying a time compares its date part only. See [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text).
- Collations: None
- Canonicalization: A datetime-shaped input is first converted to UTC (offset / `Z` / `[zone]` annotations honored), then the UTC date is stored, which can differ from the date as written: `'2020-01-01[Asia/Tokyo]'` stores as `'2019-12-31'`. Numeric inputs (Unix milliseconds) are likewise canonicalized through UTC.

**TIME**
- Physical: `PhysicalType.TEXT` (ISO 8601 string: "HH:MM:SS.sss")
- Values: ISO time strings
- Validation: Must parse as bare time-only text, or as a datetime string (bare, offset, `Z`, or `[zone]`) from which a time can be extracted. Time-only text must be bare: without a date a named zone has no offset to apply, so `'10:30:00[America/New_York]'` is rejected, and `'10:30:00-05:00'` is rejected under the same rule. A `[zone]` that cannot be resolved, including a valid name the runtime has no data for, is rejected unless an offset names the instant.
- Comparison: Lexicographic, after text operands convert as a write would. See [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text).
- Collations: None
- Canonicalization: A datetime-shaped input is first converted to UTC, then the UTC wall-clock time is stored — `'2024-01-15T10:30:00+02:00'` stores as `'08:30:00'`, not `'10:30:00'`.

**DATETIME**
- Physical: `PhysicalType.TEXT` (ISO 8601 string: "YYYY-MM-DDTHH:MM:SS.sss")
- Values: ISO datetime strings
- Validation: Must parse as a bare datetime, or as one carrying an offset, `Z`, or `[zone]`. A `[zone]` that cannot be resolved, including a valid name the runtime has no data for, is rejected unless an offset names the instant. When an offset and a `[zone]` disagree, the offset decides: `'2020-01-01T00:00:00-08:00[America/New_York]'` stores as `'2020-01-01T08:00:00'`.
- Comparison: Lexicographic (by UTC wall-clock — see canonicalization below), after text operands convert to the stored spelling. See [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text), which also covers shape checks such as `check (ts like '%Z')`.
- Collations: None
- Canonicalization: Inputs with an offset (`+HH:MM` / `Z`) or `[zone]` annotation are converted to UTC, and numeric inputs (Unix milliseconds) are canonicalized through UTC, before being stored as the bare PlainDateTime form. Equal instants compare equal regardless of input shape. A `[zone]` input with no offset whose local time occurs twice when daylight saving ends takes the earlier instant, and one skipped when it starts moves forward by the length of the gap: `'2020-03-08T02:30:00[America/New_York]'` stores as `'2020-03-08T07:30:00'`.

**TIMESTAMP**
- Physical: `PhysicalType.INTEGER` (an integer instant)
- Comparison: Integer, after text operands convert as a write would: datetime text to epoch milliseconds, integer-shaped text to that integer, blank text to NULL. See [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text).

**TIMESPAN**
- Physical: `PhysicalType.TEXT` (ISO 8601 duration string: "PT1H30M", "P1DT2H")
- Values: ISO 8601 duration strings
- Validation: Must parse as valid Temporal.Duration
- Comparison: Total duration comparison (normalized to seconds; calendar units — years/months/weeks — resolve against a fixed reference date, 2024-01-01)
- Ordering: **Semantic** (`semanticOrdering: true`) — ordered by elapsed time, not by duration text: `'PT90M'` sorts before `'PT2H'` although the text sorts the other way. See [Semantic ordering](types-ordering.md#semantic-ordering).
- Identity: `'PT1H'` and `'PT60M'` are the *same* elapsed time — `=` treats them equal, and DISTINCT / GROUP BY / set operations / hash-join keys collapse them (via the type's `groupKey` hook, which maps compare-equal values to one hash representative). Which textual representative survives is unspecified.
- Collations: None
- Arithmetic: Supports addition/subtraction with DATE, TIME, DATETIME types
- Human-readable parsing: `timespan('1 hour 30 minutes')` → `"PT1H30M"`. The text is one or more parts, each a whole number and a unit: `year`, `month`, `week`, `day`, `hour`, `hr`, `minute`, `min`, `second` or `sec`, each also with a plural `s`, in any letter case, and optionally with a period after it. Between parts may stand white space, a comma, `and`, or nothing. One leading `+` or `-` applies to every part: `'-1 hour 30 minutes'` is `"-PT1H30M"`. If any part of the text is not understood (`'about 2 hours'`, `'1h 30min'`, `'1,500 hours'`), the whole text is refused with the usual conversion error, and `cast` gives NULL. For a fraction use ISO text: `'PT1.5H'`

**Temporal arithmetic: one table, read by both the planner and the evaluator.**
Which `(operator, left operand, right operand)` combinations exist, what each produces,
and what result type each announces all live in a single table,
`src/types/temporal-ops.ts`. Because every side reads one description, the type an
expression *announces* predicts the value it *produces*; before the table existed the
planner announced the left operand's type for every temporal pair, so `date - date`
claimed DATE while yielding a duration string, and downstream consumers of the declared
type (the numeric fast path, `create table … as select`, view column types,
`Statement.getColumnType()`) were reading a type that did not hold.

There are two routes into the table, and which one an expression takes is decided once,
at plan/emit time, from the operands' **declared** types:

- **From declared types** — `temporalOpCaseForTypes` classifies each operand by identity
  against the registered singletons. `BinaryOpNode.generateType` announces the case's
  `resultType`, and the emitter (`buildNumericOpSpec`, `runtime/emit/binary.ts`) bakes the
  same case into the per-row body so no classification happens while rows flow. Both call
  the one function, so the announced type and the executed case cannot disagree. When both
  kinds are known and the table has *no* case, the emitted body is a NULL check plus a
  constant throw — still raised per row, so a guarded or filtered-out occurrence keeps
  succeeding.
- **From runtime values** — when a declared type settles nothing (TEXT, ANY, NULL,
  TIMESTAMP, a plugin-registered type), `tryTemporalArithmetic`
  (`runtime/emit/temporal-arithmetic.ts`) classifies each operand by the shape of the
  value instead, per row. That *is* the defined semantics there: a TEXT column holding a
  duration string is a supported shape.

The declared-type route trusts the declaration: an operand typed DATE that somehow held a
non-parseable string would yield NULL where value classification raised `Unsupported
temporal operation`. Write-side coercion enforces declared types on every path SQL can
reach (a bad INSERT is rejected, a failed CAST is NULL), so only a misbehaving virtual
table can produce such a value.

The operand kinds are `date`, `time`, `datetime`, `timespan`, and `number`. Supported
combinations:

| Operator | Left | Right | Result |
|---|---|---|---|
| `-` | DATE / DATETIME | DATE / DATETIME | TIMESPAN |
| `-` | TIME | TIME | TIMESPAN |
| `+` / `-` | DATE | TIMESPAN | DATE |
| `+` / `-` | DATETIME | TIMESPAN | DATETIME |
| `+` / `-` | TIME | TIMESPAN | TIME |
| `+` | TIMESPAN | DATE / DATETIME / TIME | DATE / DATETIME / TIME |
| `+` / `-` | TIMESPAN | TIMESPAN | TIMESPAN |
| `*` | TIMESPAN | number | TIMESPAN |
| `*` | number | TIMESPAN | TIMESPAN |
| `/` | TIMESPAN | number | TIMESPAN |
| `/` | TIMESPAN | TIMESPAN | REAL (ratio of elapsed seconds) |

Anything absent — `%` on any pair, `DATE + DATE`, `DATE * number`, `TIME - DATE`,
`DATE - number` — raises `Unsupported temporal operation` when a row is evaluated.
Notes on the edges:

- A `DATE`/`DATETIME` difference is the full elapsed gap, days plus time of day:
  `datetime('2024-01-20T10:00:00') - datetime('2024-01-15T08:00:00')` is `P5DT2H`. A `DATE`
  facing a `DATETIME` is read as that date at midnight, so
  `datetime('2024-01-25T10:00:00') - date('2024-01-15')` is `P10DT10H`. The result never
  carries years, months or weeks (the largest unit is the day), so it stays comparable and
  divisible. For the calendar-day count, subtract `date(a) - date(b)`.
- `TIMESPAN / 0` and a ratio involving calendar units (years/months/weeks, which have no
  fixed length without a reference date) both return NULL rather than raising.
- The `number` side must be a JS `number`; a value past 2^53 arrives as a `bigint` and is
  rejected as unsupported.
- **TIMESTAMP is deliberately not in the table.** It is an integer instant rather than a
  string temporal, so `ts_col + 1` is ordinary integer arithmetic and keeps the runtime
  path it always had.
- An operand whose declared type settles nothing — TEXT, ANY, a plugin-registered type,
  or a plugin type that shadows a built-in temporal name (a different object, so identity
  fails) — selects no case at plan time. The runtime still classifies that operand by
  value, so `timespan('PT1H') + 'PT1H'` is still `'PT2H'`.
- Announcing TIMESPAN also hands a difference expression the semantic ordering below, so
  `order by (a - b)`, `min`/`max`, `distinct` and materialized views over it now rank by
  elapsed time; they ranked the duration strings as text while the announcement was DATE.

**Two families of date/time functions, typed differently.** The single-argument
conversion functions `date(x)`, `time(x)`, `datetime(x)` (`func/builtins/conversion.ts`)
return DATE / TIME / DATETIME and produce each type's canonical spelling. The
modifier-accepting variadic forms `date(x, …)`, `time(x, …)`, `datetime(x, …)`
(`func/builtins/datetime.ts`) return **TEXT**: they emit SQLite's *display* spelling,
which is not canonical — `datetime()` separates date and time with a space rather than
`T`, and `time(…, 'subsec')` always emits three fractional digits where TIME trims them.
Declaring the temporal type on those would make the write path treat the value as already
in declared form (see [Where coercion happens](types-coercion.md#where-coercion-happens-and-why-exactly-once)) and store the
display spelling into a temporal column, where comparison is binary text — so the row
would stop matching canonically-written values. The split is therefore deliberate:
reconciling the two families (canonicalize the display output, or teach the write path to
canonicalize a temporal spelling) was raised as its own ticket and closed unworked in a
backlog triage pass, so this paragraph — not a queued ticket — is the record. Revisit if a
caller is found relying on `datetime(x, …)` being storable into a DATETIME column without
an explicit conversion.

`datetime('now')` is the single-argument form, so it returns the canonical spelling with no
`Z`. For rows stored earlier with a `Z`, see [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text).

### Special Types

**NULL**
- Physical: `PhysicalType.NULL`
- Values: `null` only
- Used for expressions that always return NULL

**JSON**
- Physical: `PhysicalType.OBJECT`
- Values: Native JS objects, arrays, and JSON-compatible primitives (stored in memory as-is)
- Validation: Must be valid JSON; accepts objects, arrays, numbers, booleans, strings (parsed as JSON), and null
- Comparison: Deep structural comparison (`deepCompareJson`). **Object key order is not significant** — `{a:1,b:2}` equals `{b:2,a:1}` — but **array element order is** (positional). Numeric storage class holds, so a JSON *number* scalar `5` equals `5.0`. A JSON **string** scalar always compares as text — under the supplied collation, or BINARY (code-point order) when none is given — so the strings `"9"` and `"9.0"` are distinct values and never collapse onto one row.
- Comparison against SQL text: JSON's values are native JS objects, a storage class that never compares equal to a string, so a text operand is converted **at plan time** — `insertCrossTypeCoercion` (`planner/building/coercion.ts`) wraps the non-object side of a comparison / BETWEEN bound / IN-list value / simple-`case` WHEN in `cast(… as json)`. `json_col = '{ "a" : 1 }'` therefore matches a row stored as `{"a":1}`, and an unhinted bound parameter (plan-time type TEXT) comes along for free. The one operand this conversion does *not* rescue is a parameter bound to a JS array/object compared against a text column (`textcol = :p`): the [array/object scalar guard](types-parameters.md#type-checking-and-validation) rejects that binding before execution, because the untyped `db.eval` path mints no coercion and could never match it — spell it `cast(textcol as json) = :p` to opt in. An IN whose right-hand side is a **subquery** has no fixed operand list to wrap, so it converts **per row inside membership evaluation** instead (`inMembershipKeys` in `runtime/emit/subquery.ts`, using the same lenient-cast semantics via `types/cast-semantics.ts`): `json_col in (select text_col from …)` and `text_col in (select json_col from …)` both match structurally. That conversion is **asymmetric** — only the non-JSON side converts, never the JSON side, so a JSON *string scalar* (physically a plain string, e.g. the document `"[1,2]"` stored as the string `[1,2]`) is not re-parsed into a different document. A `col in (subquery)` that decorrelates into a semi / existence-flag join has the `=` that rewrite synthesizes reconciled the same way (both arms call `coerceComparisonSet`). The gate is `physicalType === OBJECT`, not `semanticOrdering` — the temporal types are physically text. TIMESPAN keeps its runtime path, and the other temporals have [their own conversion](types-ordering.md#date-time-datetime-and-timestamp-against-text). The cast is lenient: text that is not valid JSON source still compares unequal rather than erroring, so `json_col = 'not json'` is false. It gets there two ways — a bare string is itself a valid JSON *string scalar*, so the JSON type accepts it, the operand survives the cast, and the comparison is unequal; anything the JSON type does not accept at all (a blob, say) casts to NULL instead, which makes the comparison UNKNOWN, so `=` **and** `<>` both match no rows. One consequence for JSON *string scalars*, which are physically plain strings: a column holding `"hello"` matches both `'"hello"'` and the bare `'hello'`.
- Ordering: **Semantic** (`semanticOrdering: true`) — ORDER BY and `<`/`>` on a declared JSON column rank by the structural deep-compare (JSON type rank: null < boolean < number < string < array < object, then element/key-wise recursion — so `{"a":2}` sorts before `{"a":10}`), not by canonical JSON text. Equality is identical under both forms, so identity paths (DISTINCT, GROUP BY, hash keys) need no change. See [Semantic ordering](types-ordering.md#semantic-ordering).
- Keys: hash keys (GROUP BY / DISTINCT / join partitioning) derive from a **canonical text form** (`canonicalJsonString` — recursive object-key sort, arrays positional) so a value's key always agrees with the comparator: reorder-equal objects group/de-dup/conflict as one, distinct objects never over-merge. Persisted byte keys (a JSON PK / index member in `quereus-store`) instead encode a **structural byte form** (`jsonStructuralKey`, `quereus-store`'s json-key.ts) — same identity, and its memcmp order also reproduces the structural compare, so the store scans JSON keys in `compare` order. Both forms are used **only to derive keys** — never for storage or display. The canonical text form also fingerprints object-valued literals for scalar CSE (`planner/analysis/expression-fingerprint.ts`), so two distinct documents are never folded into one shared computation. The memory module keeps documents as native values and orders its BTree with the same `JSON_TYPE` comparator `<`/`>`/ORDER BY use, so an indexed range seek walks exactly the window the operators evaluate. (The canonical-text form's own order sorts by JSON punctuation and does *not* reproduce the structural compare — it is never used to order a JSON index; identity is all it provides.)
- Collations: None
- Serialization: `serialize()` converts to JSON string for storage; `deserialize()` parses back to native object. Storage and display preserve **insertion order** (only key derivation canonicalizes)
- Conversion: `json(value)` parses a JSON string into a native object; inserting a JSON string into a JSON column auto-parses it
- Functions: All `json_*` functions accept both native objects and JSON strings as input

---

## Semantic ordering

Moved to [Semantic ordering](types-ordering.md#semantic-ordering).

---

## Type Validation

Values are validated at INSERT/UPDATE boundaries:

```typescript
export function validateValue(value: SqlValue, type: LogicalType): SqlValue {
  if (value === null) return null;

  // Type-specific validation
  if (type.validate && !type.validate(value)) {
    throw new QuereusError(
      `Type mismatch: expected ${type.name}, got ${typeof value}`,
      StatusCode.MISMATCH
    );
  }

  // Type-specific parsing/normalization
  if (type.parse) {
    return type.parse(value);
  }

  return value;
}
```

### Where coercion happens (and why exactly once)

Moved to [Where coercion happens](types-coercion.md#where-coercion-happens-and-why-exactly-once).

### Value to text

Moved to [Value to text](types-coercion.md#value-to-text).

### Explicit Conversion

Use type conversion functions for explicit conversion:

```sql
-- Convert string to integer
select integer('123');

-- Convert timestamp to date
select date(1234567890);

-- Convert string to real
select real('3.14');

-- Invalid conversion throws error
select integer('abc');  -- Error: Type mismatch

-- Conversion functions are just regular scalar functions
select text(42);           -- '42'
select boolean(1);         -- true
select datetime('2024-01-15T10:30:00');
```

**Built-in Conversion Functions**:
- `integer(value)` - Convert to INTEGER
- `real(value)` - Convert to REAL
- `text(value)` - Convert to TEXT
- `boolean(value)` - Convert to BOOLEAN
- `blob(value)` - Convert to BLOB
- `date(value)` - Convert to DATE
- `time(value)` - Convert to TIME
- `datetime(value)` - Convert to DATETIME
- `timespan(value)` - Convert to TIMESPAN (supports ISO 8601 durations and human-readable strings)
- `json(value)` - Convert to JSON (parses JSON strings into native objects)

Note: CAST syntax is also supported for SQL compatibility, but conversion functions are preferred.

See [Built-in Functions Reference](functions.md#type-conversion-functions) for the full list of conversion functions, including `json()`, date/time arithmetic with modifiers, and validation functions.

---

## Type-Aware Comparisons

### Comparison Rules

1. **NULL Handling**: NULL compares less than any non-NULL value
2. **Type Matching**: Both values must have the same logical type
3. **Type-Specific Logic**: Each type defines its own comparison semantics
4. **Collation Support**: TEXT types use collation functions

```typescript
export function compareTypedValues(
  a: SqlValue,
  b: SqlValue,
  typeA: LogicalType,
  typeB: LogicalType,
  collation?: CollationFunction
): number {
  // NULL handling
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;

  // Type mismatch error
  if (typeA !== typeB) {
    throw new QuereusError(
      `Type mismatch in comparison: ${typeA.name} vs ${typeB.name}`,
      StatusCode.MISMATCH
    );
  }

  // Use type-specific comparison
  if (typeA.compare) {
    return typeA.compare(a, b, collation);
  }

  // Fallback to default comparison
  return defaultCompare(a, b, typeA.physicalType);
}
```

### Type Coercion in Comparisons

All expressions in Quereus have known types at plan time — including parameters, which must be typed at prepare time (either inferred from values or explicitly declared). There is no concept of an "untyped" expression.

When the planner encounters a comparison between operands of different type categories (e.g., numeric vs textual), it inserts an **explicit conversion** on the appropriate operand, matching the target type. For example, `integer_column = '25'` becomes equivalent to `integer_column = integer('25')` at plan time. This keeps the runtime free of implicit coercion — both sides of every comparison have matching type categories, enabling fast-path execution.

**Same-category comparisons** (both numeric, both textual, etc.) require no conversion and use a direct comparison path at runtime.

**A DATE, TIME, DATETIME or TIMESTAMP against text or ANY** converts that operand to the stored form, by a rule of its own: see [Comparison against text](types-ordering.md#date-time-datetime-and-timestamp-against-text).

**One probe against many values.** `IN` value lists, simple `CASE` and the scalar builtins that declare a comparison group (`nullif`, `greatest`, `least`) compare ONE probe expression against N value expressions. They share the `=` rule through `comparisonGroupCoercions` (`types/comparison-coercion.ts`) — which `coerceComparisonSet` (`planner/building/coercion.ts`) turns into plan-time casts and `makeComparisonGroup` (`runtime/emit/operand-comparator.ts`) turns into emit-time comparison keys for the value-returning builtins — so `i in ('1')` and `case i when '1'` answer exactly as `i = '1'` does. The probe is a single operand, so it can only be converted ONCE, which is the one place these sites differ from a plain pairwise comparison:

- A **value-side** cast is decided per value and never conflicts, so a mixed list (`case i when 'abc' when '1'` over an integer `i`) gets a per-clause decision.
- A **probe-side** cast is hoisted, so it is applied only when unambiguous. For the JSON pairing it always is (the cast is lenient, so a non-JSON textual value survives as itself). For the numeric pairing it is not — `cast('abc' as real)` is `0` — so the probe casts only when every non-NULL value is numeric. A textual probe against a list mixing numeric and textual values (`text_col in (1, 'abc')`) is therefore left uncoerced and still differs from the `=` disjunction on the numeric member; closing that needs a per-value probe, which `IN` cannot express because its members share one key space.

An `IN` whose right-hand side is a **subquery** has no operand list to wrap, so the same reconciliation happens per row inside membership evaluation (`inMembershipKeys` in `runtime/emit/subquery.ts`), gated on a uniform right-hand side so it cannot pick up the mixed-list shape the plan-time helper declines.

**Cross-category comparisons** are resolved at plan time by wrapping the mismatched operand in a conversion function node. The conversion targets the other operand's type category (e.g., textual → numeric via `integer()` or `real()`). Users can also write explicit conversions directly:

```sql
-- Explicit conversion (always preferred)
select * from users where age = integer('25');

-- Planner inserts equivalent conversion when types are mixed
select * from users where age = '25';
```

The planner also handles BETWEEN expressions the same way: `value BETWEEN '10' AND '100'` with a numeric `value` will have both bounds cast to the appropriate numeric type at plan time.

### Performance Characteristics

Type-aware comparisons enable optimized execution:

- **No runtime type detection**: Type is known at index/sort creation time
- **Direct comparator calls**: Comparator functions are resolved once and reused
- **Type-specific optimizations**: Each type can implement optimal comparison logic

---

## Collations and Types

Moved to [Collations and Types](types-collations.md).

## Plugin System

### Registering Custom Types

Plugins can register custom logical types. For the full plugin packaging and loading workflow, see the [Plugin System](plugins.md). The examples below show the type registration portion:

```typescript
// Example: UUID type plugin
export default function register(db: Database) {
  return {
    types: [
      {
        type: 'type',
        definition: {
          name: 'UUID',
          physicalType: PhysicalType.TEXT,

          validate: (v) =>
            typeof v === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),

          parse: (v) => {
            if (typeof v === 'string') return v.toLowerCase();
            throw new TypeError('Invalid UUID');
          },

          compare: (a, b) => (a as string).localeCompare(b as string),
        }
      }
    ]
  };
}
```

The type registry is **process-wide**: `Database.registerType` (and a plugin's `types`) writes to one registry shared by every `Database` in the same JavaScript realm, so a type registered through one database is visible to all of them, and registering a name again replaces the earlier definition for all of them (with a warning in the log). A host running several processes (a browser client, a sync server, a simulation server) must register its custom types in each; with `strict_type_names` on, a process that forgot gets an error naming the type instead of a table whose column silently became BLOB. A change scope deserialized in a process that lacks one of its types is likewise refused (`scalarTypeFromPortable`, `bindParameters`).

A declared type name may carry a parameter list — `measure(3)`, `measure(10, 2)` — and resolves to the registered base name (`MEASURE`). The parameters are kept in `ColumnSchema.declaredType` but have no effect on the type; restrictions such as precision belong in CHECK constraints.

A custom type may set `version`, a string that asserts its behaviour (parse, compare, serialize, …) stays the same while the string is unchanged; change it whenever that behaviour changes. A maintained table whose body or output uses a custom type needs it to have a [derivation stamp](mv-backing-host.md#derivation-stamp) — without one, a storage module that keeps stamps recomputes the table's rows on every open. The built-in types need none. A type spread from a built-in (`{ ...REAL_TYPE, name: 'LENGTH' }`) is a custom type and needs its own `version`. The built-in `contentref`, and any TEXT type setting `contentReference`, have values that reference [content kept outside the row](module-content-store.md).

### Using Custom Types

```sql
-- After loading UUID plugin
create table users (
  id uuid primary key,
  name text not null
);

insert into users values ('550e8400-e29b-41d4-a716-446655440000', 'Alice');
```

### Quantity types

A numeric type can say what its values measure (a length, a mass, an amount of money) by setting `isQuantity`. The type is then kept through the arithmetic and aggregates that leave the measure unchanged, so `len + len`, `len * 2` and `sum(len)` announce `LENGTH` rather than the builtin REAL. Without the flag, every arithmetic operator and `sum`, `avg` and `total` announce a builtin type. The rules are in [Binary operator result types](types-inference.md#binary-operator-result-types) and, for aggregates, [Omitting the return type](types-inference.md#omitting-the-return-type).

```typescript
db.registerType('LENGTH', { ...REAL_TYPE, name: 'LENGTH', isQuantity: true });   // stored as REAL
db.registerType('CENTS', { ...INTEGER_TYPE, name: 'CENTS', isQuantity: true });  // stored as INTEGER
```

Registration throws unless the type also sets `isNumeric`, is stored as INTEGER or REAL (`physicalType`), is not named `NUMERIC`, and does not set `isTemporal`.

By setting the flag the host agrees to two things the engine cannot check:

- **A plain number is a pure scale factor.** `len * 2` is a length, and so is `len * qty` where `qty` is a count. The engine cannot tell a count from a rate, so `len * unit_price` also announces `LENGTH` when `unit_price` is a plain REAL column, although the value is money. A host that keeps rates or money in the same tables declares those columns with their own quantity types: two different quantities multiplied or divided announce the builtin type, which is the correct "no known measure" answer.
- **`validate` and `parse` do not run on a computed value.** A value announced as `LENGTH` and written into a `LENGTH` column is trusted; the write path checks only its JavaScript form (`buildCellCoercion`, `types/validation.ts`). `len - len` can be negative and `len / 3` can have any number of decimals, so a quantity type must not use `validate` or `parse` to restrict range or precision. Those restrictions belong in CHECK constraints.

Where the quantity is not kept, the announcement is the builtin type it would have been without the flag; no combination raises an error. These shapes fall back today:

- **A quantity mixed with a plain number where no conversion happens**: `coalesce(sum(len), 0)`, `case when c then len else 0 end`, `select len from a union all select 0` announce ANY, because neither branch is converted. Use `total(len)` for an empty group's zero (REAL-stored types only), or `cast(0 as length)`.
- **Products and quotients of quantities**: `width * height` announces REAL. Use `cast(width * height as area)`.
- **Fractions of an INTEGER-stored quantity**: `cents / 2`, `cents * 1.5`, `avg(cents)` and `total(cents)` announce the builtin type, since the value need not be whole.
- **Other functions**: `sqrt`, `floor`, `ceil`, the statistical aggregates and the rest keep their declared return types.

Set the flag before creating materialized views over the type. A view persisted earlier keeps a `sum` backing column declared NUMERIC, while the plan recomputed after the flag announces the quantity type.

---

## Polymorphic Function Type Inference

Moved to [Polymorphic Function Type Inference](types-inference.md#polymorphic-function-type-inference).

---

## Binary operator result types

Moved to [Binary operator result types](types-inference.md#binary-operator-result-types).

---

## Parameter Types

Moved to [Parameter Types](types-parameters.md#parameter-types).

---

## Implementation Files

**Core Type System**:
- `src/types/logical-type.ts` - Core type definitions and interfaces
- `src/types/registry.ts` - Type registry and lookup
- `src/types/builtin-types.ts` - Built-in type definitions (INTEGER, REAL, TEXT, BLOB, BOOLEAN, DATE, TIME, DATETIME, TIMESPAN)
- `src/types/temporal-types.ts` - Temporal type implementations
- `src/types/temporal-ops.ts` - The temporal arithmetic operation table (result type + evaluation for each `(operator, kind, kind)`), read from declared types by `temporalOpCaseForTypes` (`BinaryOpNode.generateType` and `buildNumericOpSpec`) and from runtime values by `tryTemporalArithmetic`
- `src/func/builtins/conversion.ts` - Type conversion functions

**Type Inference**:
- `src/planner/analysis/binary-operator-class.ts` - The binary-operator classification (`classifyBinaryOperator`), read by `BinaryOpNode.generateType`, `buildBinaryOpSpec`, `isComparisonOperator`, `building/expression.ts` and `analysis/scalar-param-usage.ts`
- `src/types/builtin-types.ts` - `numericPromotionClass`, the INTEGER / REAL / NUMERIC class an arithmetic operand promotes by (see [Binary operator result types](types-inference.md#binary-operator-result-types))
- `src/common/type-inference.ts` - `inferLogicalTypeFromValue`, the logical type of a runtime value (literals, bound parameters)
- `src/func/builtins/scalar.ts` - `findCommonType`, the result type of the value-returning polymorphic builtins
- `src/planner/building/function-call.ts` - Planning-time type inference for function calls

---

## Future Enhancements

### Comparison System Optimization

**Goal**: Pre-resolve comparators at index/sort creation time to eliminate runtime type detection.

**Current**: Comparisons use `compareSqlValues()` which performs runtime type detection on every call.

**Proposed**: Pre-create type-specific comparators at index creation time and store them in index metadata.

**Performance Target**: 2-3x speedup for index operations, joins, and sorts.

### JSON Enhancements

**Potential future work**:
- Indexing JSON properties (functional indexes on `json_extract`)
- JSON-specific index types for nested queries
