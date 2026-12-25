# Coercion and Value-to-Text Conversion

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

Where a written value is converted to its column's declared type, why that happens exactly
once, how set operations, multi-branch expressions and `cast` fit the same rule, and the one
conversion from any value to text. A satellite of [Quereus Type System](types.md).

## Where coercion happens (and why exactly once)

A write's values are converted to the declared column logical types **once, at
the top of the DML pipeline** — in the DML emitters — and everything downstream
(constraint checking, the isolation overlay, the storage layer) sees the
declared form.

**Stated positively: every expression evaluated against a row being written sees
that row in its columns' declared form** — CHECK (immediate and deferred alike),
a column `DEFAULT` including one reading a sibling through `new.<column>`, and a
`GENERATED ALWAYS AS` body — at every write site: INSERT, UPDATE,
`ON CONFLICT … DO UPDATE`, and the `ALTER TABLE … ADD COLUMN` backfill. No
write-path expression sees the form the statement spelled. The enumeration under
*Concretely* below says **where** each site converts; this contract is the
property that enumeration has to add up to, and the two drift apart easily: the
enumeration used to omit where DEFAULT and generated evaluation sat in the order,
and INSERT evaluated both against the *unconverted* row while UPDATE evaluated
them against the converted one — so one value produced two different computed
results depending on which statement wrote it. Guarded end-to-end by
`test/logic/15.1.3-declared-form-write-contract.sqllogic` (DATETIME, where the
two forms differ by a `Z` suffix the conversion canonicalizes away) and
`test/logic/15.1.1-json-check-coercion.sqllogic` (JSON, raw text vs. parsed
document). Recorded as
[RT-001](invariants.md#rt-001--every-write-path-expression-sees-the-declared-form).

Conversion cannot simply be re-run at each layer, because it is not repeatable
for every type:

> **`JSON_TYPE.parse` is not idempotent for a string scalar.** `parse('"Bob"')`
> returns the bare string `Bob`, and `parse('Bob')` then throws
> `Cannot convert 'Bob' to JSON: invalid JSON syntax` — while re-parsing the
> stored text `9` silently *changes* it into the number 9. A converted value is
> indistinguishable at runtime from unparsed JSON source, so "convert again just
> in case" is not safe.

What primarily decides whether a cell converts is therefore the **static type of
the expression that produced it**, which the planner already knows. The rule
(`buildCellCoercion` / `buildRowCoercion` in `types/validation.ts`): convert
cell *i* **unless** the producing expression's `LogicalType` is — by object
identity — the target column's type **and** the value in hand already inhabits
that type. A SQL literal `'"abc"'` is TEXT → into a JSON column, convert; a
reference to a JSON column is JSON → already declared form, leave alone.

The second half is a guard, not a second opinion. An announced type is an
*inference* the engine does not otherwise enforce, and the skip trusted it
alone. Two historical examples, both since corrected at the source: `sum()`
announced REAL but returned a `bigint` past 2^53 (it announces `NUMERIC` now),
and an untyped positional `?` announced TEXT but could be bound to a number, a
blob, a boolean or a `bigint` (it announces `ANY` now). Both landed a value
outside the column's declared value space in storage (rule R2 of
[Physical representation](types.md#physical-representation) — the rule the write path exists to uphold). Fixing the inferences
does not retire the guard: an inference is still not an enforcement, and a
misbehaving virtual table or UDF can produce a non-conforming value under any
announcement. The guard asks the value itself, via `conformsToType`
(`types/representation.ts`) — the same predicate the `QUEREUS_REPR_STRICT`
checker enforces, so the two can never disagree about what conforms.

It is a **conjunction** with the identity test, deliberately: a TEXT-announced
expression feeding a DATE column produces a string, which conforms to DATE's
TEXT physical type, yet still needs converting so the spelling is canonicalized.
And the JSON case above stays safe, because a value read out of a JSON column —
a native object/array, or a JSON scalar such as the string `abc` or the string
`9` — *conforms* to JSON's OBJECT physical type, so `parse` is never re-applied.
A column whose physical type constrains nothing (`ANY`) needs no guard at all, so
its cell is skipped outright; and a row whose guarded cells all conform is
returned as-is rather than copied, so a bulk copy between same-typed tables still
allocates nothing per row.

The guard converts where the skip used to store, so an announcement the value
contradicts can now surface as a `Type conversion failed for column '…'` error
instead of silently landing a non-conforming value — e.g. a NaN reaching an
INTEGER column from an INTEGER-announced expression. That is the intent: an
inaccurate announcement is a planner bug, and failing the write names it rather
than burying it in storage.

Concretely:

- INSERT's row-expansion projection (`building/insert.ts`) is a **chain of
  stages**, and conversion is interleaved *into* that chain rather than run after
  it: each stage wraps the cell it produces in a planner-inserted `WriteCoercion`
  node (`coerceToDeclared`, same `buildCellCoercion` semantics) **in place**,
  before any later stage can read it. The order is supplied and literal-DEFAULT
  cells, then expression DEFAULTs, then the generated columns in topological
  order. So a DEFAULT reading a supplied sibling via `new.<col>`, a generated
  expression reading a supplied column, and a generated expression reading an
  earlier generated column all see the value that will be stored, matching what
  UPDATE and the `DO UPDATE` recompute hand the same expressions.
- `emitInsert` masks each cell by the source relation's attribute type at that
  position (the source is projected into full table-column order, so the two
  align); with the expansion projection announcing declared types, its pass
  degrades to conformance guards there. `insert into b select j from a`
  copies JSON values untouched; a VALUES literal converts in the projection.
- `emitUpdate` masks an assigned column by its assignment expression's type and
  an unassigned column by the source attribute's type — for the ordinary
  target-table scan that is the declared type itself, so the carried-over
  stored values are never re-converted. `update t set v = 'X'` leaves a JSON
  key column byte-identical.
- Two paths inject a value *after* that pass and convert their one cell by the
  same rule, calling the same `buildCellCoercion` helper: the `OR REPLACE` NOT
  NULL DEFAULT substitution (`runtime/row-constraints.ts`, reached both from the
  `ConstraintCheckNode` emitter and from the `ON CONFLICT … DO UPDATE` arm's own
  validation) and `ON CONFLICT … DO UPDATE` assignments (the DML executor).
  Injecting late does not make either an exception to the contract: the row they
  **read** — `new.<col>` in a substituted DEFAULT, `excluded.<col>` in a DO UPDATE
  assignment — is the already-converted one; only the cell they **write** still
  needs converting.
- `ALTER TABLE … ADD COLUMN`'s per-row backfill (a non-foldable DEFAULT or a
  GENERATED ALWAYS AS expression) converts its one cell through the same helper
  too, so a backfilled cell is what an INSERT under the same DEFAULT would store.

The DML executor then passes `preCoerced: true` on its `vtab.update` calls, and
every conversion-performing layer below honors it: the memory module
(`MemoryTableManager.performInsert`/`performUpdate`), `quereus-store`'s
`StoreTable`, and `quereus-isolation`'s `IsolatedTable` (which also forwards the
flag to its overlay writes). The isolation layer's flush and tombstone writes
set the flag themselves — those cells were read back out of storage.

The storage layer's own conversion is **not** gone: a write that does not come
through the DML executor — external-change apply, materialized-view maintenance
writes, direct `vtab.update` API use — leaves `preCoerced` unset and the
storage layer converts as before. The public vtab contract is unchanged.

Because the row reaching `ConstraintCheckNode` is already in declared form,
CHECK and FK expressions — immediate and deferred alike — read it directly: a
CHECK compares the same values the read path would (`check (a < b)` over two
JSON columns compares structurally, not as raw text), and an UPDATE that never
mentions a JSON column shows the CHECK the *stored* value rather than a
re-converted (possibly damaged) one. Under `OR REPLACE`, the NOT NULL pass may
substitute a column's DEFAULT first; CHECK/FK then read the row *as finally
substituted*, which is also what flows downstream.

Conversion errors surface from the emitter (for INSERT, before the row reaches
constraint checking), but the message text is unchanged — the same
`validateAndParse` produces it.

**ALTER backfills follow the same rule.** `alter table … add column … default <x>`,
`alter table … add column … generated always as (<x>)` and `alter column … set not
null` write existing rows outside the DML pipeline, so they convert explicitly:

- A DEFAULT that folds to a literal goes through `foldDefaultToType`
  (`types/validation.ts`), which folds *and* converts to the new column's declared
  type. Every site shares it — the memory module, `quereus-store`, the isolation
  overlay's staged rows (which write `preCoerced: true` and so cannot pick the
  conversion up implicitly), and the batched data-change-event remaps — so a
  backfilled cell is indistinguishable from one a fresh INSERT under the same
  DEFAULT would produce. No identity guard is needed here: an AST literal is always
  raw source form. A literal that cannot convert (`add column n integer default
  'abc'`) raises the same `MISMATCH` the equivalent INSERT raises, and does so
  whether or not the table holds any rows, so DDL acceptance does not depend on the
  data. Note the deliberate asymmetry with `CREATE TABLE`, which still accepts an
  unconvertible literal DEFAULT and only fails at the first INSERT.
- A non-foldable DEFAULT (`default (new.<col>)`) is evaluated per existing row, and
  its result takes the write path's own per-cell decision, built by the same
  `buildCellCoercion` helper: it converts unless the default expression's static
  type already IS the new column's type *and* the value in hand inhabits it
  (`add column k json default (new.j)` over an existing JSON column must copy, not
  re-parse — and a value read out of a JSON column conforms, so it does). The
  conversion runs before the per-row CHECK predicates, matching `emitInsert`.
- A `generated always as (<x>)` expression takes that same guarded
  `AddColumnBackfill.coerce` path — one `AddColumnBackfill` serves both kinds — so a backfilled
  generated cell holds what an INSERT computing the same expression would store
  (`add column g integer generated always as (v || '0')` over a text `v` stores the
  integer). It differs from the DEFAULT arm in one respect: it is *never* folded to a
  bulk-written literal, because a generated column has no `defaultValue` a module
  could write, so even `generated always as (2)` is evaluated per row.

Because every `JSON_TYPE.compare` caller is guaranteed to hold parsed values, a
JS string reaching `compare` is unambiguously a JSON **string scalar** and is
never re-parsed: `compare('9', 9)` ranks the number first (number < string)
instead of calling them equal.

The rule is only as sound as the static types it reads, so an expression node
that advertises a logical type it does not actually produce is still a write-path
defect — narrowed, but not closed, by the conformance guard above. The guard sees
only which JS storage class a value is, so it catches an announcement contradicted
by the *representation* (a number announced as TEXT) and misses one contradicted
only by the *content*: serialized JSON text and a date spelled the wrong way both
inhabit their declared type's physical form. Known cases:

- A scalar function whose schema *declares* a JSON return type must return
  native (parsed) JSON values, never serialized text — the skip rule takes the
  declaration at its word. The builtins that declare JSON (`json()`,
  `json_group_array`, `json_group_object`) all return native values;
  `json_extract` and friends declare no return type and are unaffected.

A **set operation is a conversion site** under this contract. Its output column
carries rows from both operands, so `SetOperationNode` advertises the
*symmetric* per-column merge of the two operand types (`mergeSetOpColumnType` in
`planner/analysis/set-op-type-merge.ts` — order-independent, so swapping the
arms cannot change the result), OR-merging nullability alongside:

1. **Identical logical types** → that type (the overwhelmingly common case).
2. **Either side NULL** → the other side's type — a `select null` branch is a
   valid member of every type and must not poison a well-typed union.
3. **Both builtin numeric** (and differing — rule 1 already took the identical
   pairs) → `NUMERIC`, whatever the pair: `1 union all 2.5` stays numeric.
   Deliberately *not* the `REAL + REAL → REAL` promotion arithmetic
   (`BinaryOpNode.generateType`) uses — because unlike rule 4, rule 3
   converts **neither branch**. Arithmetic yields one value in one form, which
   `REAL` describes exactly; a set operation yields a *stream mixing both* forms
   (`number` from the REAL arm, `bigint` from the INTEGER arm), and only
   `NUMERIC` — whose value space is `number | bigint` — describes that. Claiming
   `REAL` was a lie the DML skip rule believed: a bigint rode it unconverted into
   a `real`-declared column, and a `real`-declared key then threw out of
   `REAL_TYPE.compare` (that comparator now tolerates a bigint operand, but the
   type claim was still wrong). Because no branch is converted, the read side is
   untouched: `select <big int> union all select 2.5` still returns each row in
   its own storage class, matching SQLite.
4. **Exactly one side object-physical** (JSON today) → the object side's type,
   and the construction factory (`SetOperationNode.create`) wraps the other
   branch in a *lenient* CAST so it actually produces that type — the same rule
   and direction predicate coercion applies to `json_col = 'text'`. The
   conversion happens in the branch, so at a DML the advertised type matches the
   declared column and the skip rule correctly leaves both branches' cells
   alone; on the read side, UNION dedup and predicates compare both branches
   under JSON's structural rules.
5. **Otherwise** → `ANY`. `ANY` on a set-op output column means "no principled
   common type — nothing is claimed, every consumer converts": its `parse` is
   pass-through, its `compare` is storage-class + BINARY ordering, and at a DML
   it is never identical to a declared column type, so every cell converts.
   That is correct precisely because rule 5 only fires when no branch is
   guaranteed to already be in target form (`date_col union all '2024-01-02…'`:
   the raw literal normalizes, the stored value survives idempotent
   re-conversion).

A branch that surfaces set-op membership flags cannot be CAST-wrapped (the
projection would flatten its flag columns into the data arity), so a rule-4
pair over such a branch stays unconverted and honestly advertises `ANY`
instead. `AsyncGatherNode`'s `unionAll` combinator folds the same merge across
its children, so the physical rewrite of a union-all chain advertises the same
types the logical node did.

Rules 1–5 are not set-op-specific — they are the answer for **any** result
position that carries values from several branches with no branch converted, so
every such site folds through the same `mergeSetOpAdvertisedType` rather than
inventing its own: `CASE` arms plus its `ELSE`, a `VALUES` column across *all* its
rows (not just the first), the value-returning polymorphic builtins
(`coalesce`/`iif`/`choose`/`greatest`/`least`), and `LAG`/`LEAD` folded with their
optional default argument. Arithmetic is deliberately excluded — it produces one
converted value, so it promotes by its own table
([Binary operator result types](types-inference.md#binary-operator-result-types)).

`CAST` is the settled case, and states the rule the others must meet: it stays
lenient — it never throws — but it never produces a value outside the type it
advertises either. When the target type's `parse` throws or is absent, `castFallback`
(`types/cast-semantics.ts`) applies SQLite's numeric/text/blob fallbacks (`0`,
`0.0`, [`valueToText`](#value-to-text) and its UTF-8 bytes — each a valid member
of its own type); for every other target it keeps the operand only when the
target type's own `validate` accepts it, and yields NULL otherwise. `parse` reads
its input as source *text*, so `validate` is the right question to ask: a bare
string is a legitimate JSON string scalar that `JSON_TYPE.parse` nonetheless
rejects. INTEGER, REAL and NUMERIC report a rejected operand through
`parse.tryParse` instead of an exception, because a cast runs per row (per pair in
a join on `int_col = text_col`).

Because a converting cast can produce NULL from a non-null operand,
`CastNode.getType()` reports `nullable` for a cast that changes the logical type
— except to TEXT or BLOB, which convert *every* non-null operand and so cannot
introduce a NULL (`castCanYieldNull`, same module, is the one place that table
lives). The exception matters at the write end: a `not null` lens column over
`cast(x as text)` is sound and must still deploy, while the same shape over a
temporal or JSON target is not and is correctly blocked. The emitter reads the
resolved target type back off `CastNode.getType()` rather than re-resolving the
name, so the plan and the runtime cannot disagree — they previously did for a
name that misses the registry but matches an affinity rule (with
`strict_type_names` off, `mychar` → TEXT), which made a value-preserving cast
read as converting and block an index seek.

Standing regression coverage for "convert exactly once" (several JSON text
scalars, across ordinary writes and the row-rewriting paths — `ALTER TABLE`
(add/drop/rename column, retype, add constraint, `SET NOT NULL` backfill),
transactions, savepoints, rollback, `INSERT OR REPLACE`, primary-key
relocation, index DDL) lives in `test/logic/06.9.1-json-coerce-once.sqllogic` and its
capability-gated sibling `test/logic/06.9.1.1-json-coerce-once-index.sqllogic`.

## Value to text

There is exactly ONE conversion from a value to text — `valueToText`
(`util/value-text.ts`). Every construct that has to render a value as text calls
it and nothing else: `TEXT_TYPE.parse` (and so `cast(x as text)`, `text(x)`, and
any write into a TEXT column), `castFallback`'s TEXT and BLOB arms, `||`, LIKE's
operand coercion (the `LIKE` operator), `group_concat`, `string_concat`,
`split_string`, every string builtin's text arguments (`lower`, `upper`, `substr`,
`trim`, `replace`, `instr`, `reverse`, `lpad`, `rpad`, `like`, `glob`), and TEXT
affinity. A value therefore has one text spelling no matter which construct
produced it.

The scalar string builtins reach it through a declaration rather than by converting
for themselves: a function lists the argument positions it reads as text in its
schema's `textArgs`, and the planner wraps each such argument whose static type is
not physically TEXT in `cast(<arg> as text)` before inferring the call's return type
(`planner/building/coercion.ts` `coerceTextArgs`). So `f(x)` is `f(cast(x as text))`
by construction, and EXPLAIN shows the inserted cast. `length`, `hex` and `unhex`
deliberately declare none — see [functions.md § String Functions](functions.md#string-functions).

| source | text | notes |
|---|---|---|
| `NULL` | `NULL` | SQL NULL propagates |
| TEXT | itself | including every temporal value — DATE/TIME/DATETIME/TIMESPAN are physically text |
| INTEGER / REAL / NUMERIC (`number`) | `String(v)` | JavaScript's shortest round-trip spelling |
| INTEGER / NUMERIC (`bigint`) | exact decimal digits | no `Number()` round-trip, so no rounding past 2^53 |
| BOOLEAN | `true` / `false` | |
| BLOB | UTF-8 decode | the bytes reinterpreted as text, matching SQLite |
| JSON object / array | `JSON.stringify` | the document's own key order |

Three properties are load-bearing and should not be "fixed" without reading why:

- **The binary decode is lossy.** Decoding is non-fatal, so bytes that are not
  valid UTF-8 become U+FFFD — `x'ff'` and `x'fe'` render as the same text. Text
  derived from a blob is not a key for that blob. The decoder is constructed with
  `ignoreBOM: true`, so a leading `EF BB BF` stays one U+FEFF character instead of
  being silently stripped (`length(cast(x'efbbbf' as text))` is 1, not 0).
- **JSON keeps the document's own key order**, deliberately not the canonical
  (sorted) form `canonicalJsonString` produces. Canonical form exists for grouping
  keys and expression fingerprints, which must agree with `JSON_TYPE.compare`; a
  user-visible conversion should show the document as it is. The consequence is
  real: that comparator is a structural deep-compare, so two documents differing
  only in key order are *equal* yet render *different* text.
- **The conversion is total** — it never throws for a value inhabiting `SqlValue`.
  `castCanYieldNull` declares TEXT and BLOB total over non-null operands on the
  strength of that, and a `not null` lens column over `cast(x as text)` deploys on
  the strength of `castCanYieldNull`.

Two consequences worth stating outright. A JSON column holding a *string* scalar is
physically a JS string, so it renders bare (`hello`, not `"hello"`) — the conversion
dispatches on the runtime value and cannot see the declared type. And because
`TEXT_TYPE.parse` is this conversion, inserting a BLOB into a TEXT column **stores**
the UTF-8 decode; that is a stored value, not just a display, and it is lossy for
non-UTF-8 bytes.

Number spelling stays JavaScript's, by decision: `cast(1.0 as text)` is `1` where SQLite gives `1.0`, and non-finite values give `Infinity`/`NaN` where SQLite gives `Inf`. A REAL `1.0` and an INTEGER `1` are the same runtime value (rules R1/R2), and the conversion dispatches on the value alone, so it cannot produce `1.0` without making two equal values render differently depending on plan-time type inference. `Infinity` is kept over `Inf` because it round-trips: `REAL_TYPE.parse` reads `'Infinity'` back as Infinity, while `cast('Inf' as real)` is `0`. Revisit if REAL and INTEGER ever get distinct runtime forms.

Behaviour is pinned in `test/logic/03.6.2-value-to-text.sqllogic` (SQL-visible) and
`test/util/value-text.spec.ts` (per-type table).
