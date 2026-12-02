description: The engine records one thing per column, whether it can be empty, and uses it both for what the schema requires and for what stored rows are known to satisfy. When a storage module says its stored rows may break a NOT NULL, the column becomes indistinguishable from one declared optional. Give a column's type a third state, "declared never empty, not verified", that survives when the column is passed through a query unchanged.
prereq: declared-vs-verified-outer-join-reference-keeps-not-null, filter-narrows-is-not-null-column-type
architecture: docs/types-inference.md
difficulty: hard
files:
  - packages/quereus/src/common/datatype.ts (`ScalarType` — `nullable: boolean` at :35; the new field and its helpers go here)
  - packages/quereus/src/planner/type-utils.ts (`tableColumnReadType` :153 — the one place a table column's read type is built)
  - packages/quereus/src/vtab/capabilities.ts (`columnNeverNullOnRead` :228 — unchanged by this ticket)
  - packages/quereus/src/planner/nodes/join-utils.ts (:136, :140, :184, :188), fanout-lookup-join-node.ts (:221, :243), async-gather-node.ts (:387, :394, :423, :507, :513), set-operation-node.ts (`resolveDataColumns` :142, `resolvedDataType` :174), values-node.ts (`mergedColumnType` :80-93), subquery.ts (`ScalarSubqueryNode.getType` :26-33), scalar.ts (`WriteCoercionNode` :890)
  - packages/quereus/src/planner/rules/join/rule-fanout-lookup-join.ts (:322, :351), rules/subquery/rule-scalar-agg-decorrelation.ts (:551)
  - packages/quereus/src/planner/scopes/null-supplying.ts (added by the prereq)
  - packages/quereus/src/func/registration.ts (:205)
  - packages/quereus/src/planner/analysis/change-scope.ts (`portableFromScalarType` :105, `scalarTypeFromPortable` :137 — copy named fields only)
  - packages/quereus/src/core/statement.ts (`getColumnDefs` :1049, `getColumnType` :1028 — hand out the planner's own `ScalarType`; `egressReprCheck` :697)
  - eslint.config.mjs
  - packages/quereus/test/alter-add-column-delegate.spec.ts (`TotalMemoryModule` :56 — a module declaring the flag)
  - docs/types-inference.md, docs/types.md, docs/usage-types.md, docs/module-capabilities.md
----
First step of "keep declared apart from verified" (request filed from Lamina's board, ticket `per-constraint-trust-state-replaces-grandfathering-flags`; direction decided by Nathan Allan, 2026-12-01). Line numbers are at v5.8.0.

## Background

A storage module may declare `permitsGrandfatheredNotNullViolators`: some stored rows may hold NULL in a column declared NOT NULL. Since 5.6, `columnNeverNullOnRead` (`vtab/capabilities.ts`) answers "can a read of this column yield NULL?" and `tableColumnReadType` types the column `nullable: true` when it can. That is correct for every planner conclusion, but the type now says exactly what a column declared `null` says. Everything built on top compares against that type, so a maintained table that copies the column must declare it `null`, and the schema stops recording what should hold (measured: `create table mt (id integer primary key, v text) maintained as select id, v from src` over such a module is refused with `column 'id': body derives nullable but the table declares not null`).

The fix keeps two facts apart: what the declaration requires (the obligation), and whether stored rows are known to meet it (verification). This ticket adds the type representation and its propagation rules. It changes no planner conclusion and no shape check; those are tickets `declared-vs-verified-shape-checks-compare-declarations` and `declared-vs-verified-lens-prover-reads-column-state`.

## Design

### Representation

`ScalarType` keeps `nullable: boolean` with its present meaning — **a read may yield NULL** — and gains one optional field:

```ts
/** Set only together with `nullable: true`: the value is declared NOT NULL at its source,
 *  and it is nullable only because the stored rows are not verified against that declaration.
 *  Ignored when `nullable` is false. Absent ⇒ no such declaration. */
declaredNotNull?: boolean;
```

| State | `nullable` | `declaredNotNull` | Who may conclude what |
| --- | --- | --- | --- |
| declared and verified | `false` | (ignored) | everything, as today |
| declared, unverified | `true` | `true` | planner conclusions treat it as nullable; a declaration compared against it sees NOT NULL |
| nullable | `true` | absent | nullable for everyone |

Helpers in `common/datatype.ts` (the only code that reads or writes the field):

- `declaresNotNull(type)` — `!type.nullable || type.declaredNotNull === true`. The obligation reading; what a shape check compares.
- `isUnverifiedNotNull(type)` — `type.nullable && type.declaredNotNull === true`.
- `nullSupplied(type)` — the type made really nullable: `nullable: true` and no `declaredNotNull`. Returns the same object when it already is.
- `withNullability(type, state)` — the type with both readings replaced, for merge sites; `state` is `{ nullable, declaredNotNull }` as computed by `mergeNullability`.
- `mergeNullability(a, b)` — the OR used by set operations and row merges, applied to both readings: `nullable = a.nullable || b.nullable`; the result is `declaredNotNull` iff it is nullable and both inputs satisfy `declaresNotNull`.

### Why a second field and not a three-valued `nullable`

`Statement.getColumnDefs()` and `getColumnType()` hand out the planner's `ScalarType`, and plugins write `ScalarType` literals for function return types, so the type is public. A three-valued field would force a decision at every place that reads or writes `nullable` (558 lines under `packages/quereus/src` mention it: `grep -r nullable --include=*.ts . | wc -l`) and would break every plugin. Keeping the boolean means every existing reader — including any consumer nobody classified — keeps reading the verified answer, which is the safe default. The announced `nullable` stays honest (5.6's promise, checked by the `QUEREUS_REPR_STRICT` egress check): an unverified column announces `nullable: true`, plus `declaredNotNull: true` for a caller that wants the obligation. Rejected: a tri-state enum (breaks the public type for no gain); a side table keyed by attribute id (a second carrier for one fact, and lost wherever a type is copied without its attribute).

### Where the state enters

`tableColumnReadType(tableSchema, i, vtabModule)`: with `neverNull = columnNeverNullOnRead(...)`, produce `nullable: !neverNull` as today, and `declaredNotNull: true` when the column's `notNull` is true and `neverNull` is false. Nothing else creates the state. `columnSchemaToScalarType` (write-side row images) is unchanged.

### Propagation rules

- **Pass-through keeps the state.** Every relational node that forwards its source's attribute or column types forwards the type object, so the field flows with no change: filter, sort, limit, distinct, alias, CTE and CTE reference, view expansion, subquery in FROM, retrieve and access nodes, window (source columns), the preserved side of a join, a bare column reference in a projection (`effectiveProjectionType`), `x collate c` (`CollateNode` spreads its operand's type).
- **Null supply makes it really nullable.** The null-supplied side of an outer join, a scalar subquery that may find no row, and an unmatched branch of a keyed zip are NULL by the query's structure, not by a broken declaration. Each such site must call `nullSupplied()`. Today each writes `{ ...type, nullable: true }`, which would keep the field: join-utils.ts :136 :140 :184 :188; fanout-lookup-join-node.ts :221 :243; rule-fanout-lookup-join.ts :322 :351; async-gather-node.ts :387 :394 :507 :513; rule-scalar-agg-decorrelation.ts :551; subquery.ts :32; and the prereq's `NullSupplyingScope`.
- **`ScalarSubqueryNode.getType`** currently returns the column type unchanged when it is already nullable. Change to: unchanged only when `alwaysYieldsARow(this.subquery)`; otherwise `nullSupplied(columnType)`.
- **Merges OR both readings.** `SetOperationNode.resolveDataColumns` / `resolvedDataType`, `ValuesNode.mergedColumnType` and `AsyncGatherNode`'s union-all merge (:413-423) compute `nullable` across inputs and spread the first input's type; they must use `mergeNullability` + `withNullability`, so unverified ∪ unverified stays unverified, unverified ∪ verified is unverified, and anything ∪ nullable is nullable.
- **Expressions drop it.** Operators, `case`, `cast`, function calls, aggregates and window functions build a fresh type literal, so the field is absent and the result is really nullable. That is sound but stricter than the target: `price * qty` over two unverified columns should stay "declared, unverified". Ticket `declared-vs-verified-expressions-carry-declared-nullability` does that; do not attempt it here.
- **A recursive CTE** takes its column types from the base case only (existing behaviour), so the base case's state stands for the whole CTE. Left as is; the next section says why that is harmless.
- **Copies that name fields** (`change-scope.ts` `portableFromScalarType` / `scalarTypeFromPortable`) drop the field. That is correct for a change scope: nothing there reads the obligation.

### Why a propagation mistake cannot change a query answer

No planner conclusion reads `declaredNotNull`. A site that wrongly keeps it can only make a later shape check accept a `not null` declaration it should have refused, and that derived column then reads as "declared, unverified" itself, i.e. nullable to the planner. A site that wrongly drops it only makes a shape check stricter. Neither changes a query answer. State this in the field's doc comment.

### Guard

Add a `no-restricted-syntax` rule to `eslint.config.mjs` for `packages/quereus/src/**`, exempting `common/datatype.ts`: an object literal that contains a spread and also sets a `nullable` property to anything but the literal `false` is an error, with a message naming `nullSupplied` / `withNullability`. That makes "widened a type by hand and kept the obligation" a lint failure instead of a review finding. Convert every existing site it flags (the lists above, plus `func/registration.ts` :205 and `WriteCoercionNode` scalar.ts :890, which carry no obligation but should not need an exemption). Setting `nullable: false` over a spread stays legal: the field is ignored when `nullable` is false.

## Consumers of a table column's NOT NULL, classified

"Verified" = the conclusion would change a query answer if a violating row existed, so it must read `nullable` / `columnNeverNullOnRead`. All of these already do, and none changes in this ticket. No consumer found reads nullability for cost only (`grep -rn "nullable\|notNull" planner/stats planner/cost planner/framework` is empty).

| Consumer (v5.8.0 site) | Reads | Needs |
| --- | --- | --- |
| Scan column types and attributes (`type-utils.ts` :24 :159, `reference.ts` :41) — feeds IS NULL folding, `count(x)`, announced types | `tableColumnReadType` | verified |
| UNIQUE promoted to a relation key (`type-utils.ts` :53) | `columnNeverNullOnRead` | verified |
| Foreign-key child column nullable (`ind-utils.ts` `fkChildNullable` :180) — gates inner-join elimination and semi/anti-join folds | `columnNeverNullOnRead` | verified |
| Coverage prover, nullable UNIQUE columns (`coverage-prover.ts` :567) | `columnNeverNullOnRead` | verified |
| Partial-UNIQUE guarded facts (`partial-unique-extraction.ts` :95 :120 :202) | `columnNeverNullOnRead` | verified |
| `count(x)` = `count(*)` in the rewrite matcher (`query-rewrite-matcher.ts` :1349) | `columnNeverNullOnRead` | verified |
| `IS NOT NULL` treated as always true (`rule-select-access-path.ts` :398) | `columnNeverNullOnRead` | verified |
| NULL-safe ordering claim (`vtab/best-access-plan.ts` :414; `rule-minmax-index-boundary.ts` :84 reads the attribute type) | `columnNeverNullOnRead` / `nullable` | verified |
| Materialized-view maintenance `count` assumptions (`database-materialized-views-plan-builders.ts` :815 :922) | `columnNeverNullOnRead` | verified |
| Lens prover forward-injectivity and transported UNIQUE (`lens-prover.ts` :1243 :2148) | `columnNeverNullOnRead` | verified |
| Stored-row images in writes: DELETE / UPDATE / upsert `OLD`, ALTER backfill images (`building/delete.ts` :183, `update.ts` :244, `insert.ts` :477 :586, `alter-table.ts` :338 :415) | `tableColumnReadType` | verified |
| Memory module's own proofs: `IS NULL` on a NOT NULL column is empty, `IS NOT NULL` is handled (`vtab/memory/module.ts` :672 :754) | `col.notNull` directly | verified — wrong for any table whose NOT NULL is unverified; fixed in `declared-vs-verified-shape-checks-compare-declarations` |
| Derived-row validator `NEW` image (`core/derived-row-validator.ts` :246) | `columnSchemaToScalarType` | verified — same ticket |
| Key correlation form, plain `=` or NULL-safe (`planner/mutation/capture-correlation.ts` `keyColumnInfo` :28, `multi-source.ts` :3224) | `col.notNull` directly (a `NOTE:` tripwire from 5.6) | verified — switched in `constraint-trust-retire-module-wide-flags`, once doubt is per column |
| NEW-row images, NOT NULL enforcement, defaults, `table_info` (`columnSchemaToScalarType`, `runtime/row-constraints.ts`, `func/builtins/schema.ts`) | `col.notNull` | the declaration — writes enforce the obligation whatever the verification state |
| Maintained-table and materialized-view shape, lens logical-column match | derived type's `nullable` | the declaration — changed by the two tickets named in Background |

## Design constraints

- Use `nullable` for every conclusion that could change an answer. Do NOT read `declaredNotNull` in any optimizer rule, access-path decision, fold or key derivation.
- Use the helpers. Do NOT read or write `declaredNotNull` outside `common/datatype.ts`, `tableColumnReadType`, and (later tickets) the shape check and the lens prover.
- Do NOT change `columnNeverNullOnRead`, the three module flags, or any shape check here.
- Do NOT add a module flag or capability for this state: a capability cannot be invalidated when the answer changes, and the later tickets move the answer onto schema objects.
- Do NOT narrow or widen `nullable` anywhere as part of this change: announced `nullable` values must be identical before and after, for every query.

## Edge cases & interactions

- **Native modules (memory, store)** never produce the state: every type stays as today. Verified by the whole suite passing unchanged and one assertion in the test.
- **Outer join, null-supplied side** — bare reference, `select *`, and an expression (after the prereq): really nullable. Test.
- **Outer join, preserved side** — keeps the state. Test.
- **View, CTE, subquery in FROM over an unverified column** — keeps the state. Test.
- **`union all` / `union` / VALUES** — per the merge rule; both orders, since the first input's type is the base. Test.
- **Scalar subquery** — `(select v from t where id = 1)` is really nullable; one that always yields a row (`select max(...)`-style, per `alwaysYieldsARow`) keeps whatever its column type says. Test for the first; by inspection for the second.
- **`where x is not null` narrowing** (ticket `filter-narrows-is-not-null-column-type`, a `prereq:` here only so that it lands first and the lint rule is written against its code) sets `nullable: false` over a spread of a pass-through column's type. The field is ignored when `nullable` is false, so a narrowed unverified column is simply verified for that relation, which is right: the filter removed the violating rows. The lint rule must keep allowing that spelling. `docs/types-inference.md` gains a section from that ticket ("Nullability of a column read through a relation"); put this ticket's section beside it.
- **Physical join nodes built by rules** take already-widened attributes from the logical join (`preserveAttributeIds`); the rule sites listed above are the ones that widen themselves. By inspection plus the lint rule.
- **Statement API** — `getColumnDefs()[i].type.declaredNotNull` becomes visible. The `QUEREUS_REPR_STRICT` egress check reads `nullable === false` only and is unchanged. By inspection.
- **Plan cache keys and plan formatting** — check `formatScalarType` (`util/plan-formatter.ts`) and anything that serialises a type for `explain` or a golden plan: print the state only if a golden test does not pin the string, otherwise leave formatting alone and say so in the handoff.
- **`DeepReadonly`** — `ScalarType` is deep-readonly; the helpers return new objects and never mutate.

## Test

One spec, `packages/quereus/test/declared-nullability.spec.ts`, with a memory-module subclass declaring `permitsGrandfatheredNotNullViolators` (as `TotalMemoryModule` in `alter-add-column-delegate.spec.ts`) and a plain memory table, asserting `getColumnDefs()` types as a table of `[sql, nullable, declaredNotNull]`:

- pass-through over the flagged table: direct, through a view, a CTE, a subquery in FROM, `where`/`order by`/`limit`/`distinct`, `v collate nocase` → `true, true`;
- the same queries over the plain table → `false, undefined`;
- flagged table on the null-supplied side of a left join (bare column and `select *`) → `true, undefined`; on the preserved side → `true, true`;
- `union all`: flagged ∪ flagged → `true, true`; flagged ∪ plain-table NOT NULL column → `true, true`; flagged ∪ a column declared `null` → `true, undefined`; each in both orders;
- `(select v from flagged where id = 1)` → `true, undefined`;
- `v || 'x'` over the flagged table → `true, undefined` (expressions drop it until the follow-up ticket; the follow-up changes this row).

Extend the existing assertion in `alter-add-column-delegate.spec.ts` (:157, announced nullable on read) with `declaredNotNull === true`. No test for the lint rule: confirm by planting `{ ...t, nullable: true }` once and seeing `yarn lint` fail.

## Docs and invariants

- `docs/types-inference.md` — new short section "Declared and verified nullability": the three states, the propagation rules, and why a propagation mistake cannot change an answer. This is the home of the rule.
- `docs/types.md` — one sentence and a link in the nullability paragraph (the doc has about 300 words of room under the 12,000-word cap; do not grow it further).
- `docs/usage-types.md` — the announced type carries `declaredNotNull`; `nullable` keeps its meaning.
- `docs/module-capabilities.md` — the `permitsGrandfatheredNotNullViolators` row: columns read as "declared, unverified" rather than plain nullable.
- Register entry, drafted (the register has 13 words of room, so follow the precedent in `tickets/blocked/invariant-register-outgrows-word-cap.md`: if the register split has not landed, append this draft to that ticket's held-back list and keep the rule in `types-inference.md`): **A type's declared-not-null state is never read for a conclusion and never survives null supply.** code: `packages/quereus/src/common/datatype.ts` — `nullSupplied`. guard: `eslint.config.mjs` — the `no-restricted-syntax` rule on spreading a type with `nullable`. doc: `types-inference.md#declared-and-verified-nullability`. Body: `ScalarType.declaredNotNull` marks a nullable value whose source column is declared NOT NULL but not verified. It is set only by `tableColumnReadType`, kept only by pass-through and by merges whose every input declares NOT NULL, and removed wherever NULL is supplied by the query's structure. Planner conclusions read `nullable` alone, so a wrongly kept mark can change which declarations are accepted and never a query answer.

## TODO

- Add the field and helpers to `common/datatype.ts`.
- Set the state in `tableColumnReadType`.
- Convert the null-supply and merge sites listed above; fix `ScalarSubqueryNode.getType`.
- Add the lint rule; convert whatever else it flags.
- Add the spec; extend the one existing assertion.
- Update the four docs; draft the register entry per the precedent; `yarn docs:check`.
- `yarn lint`, `yarn test`, `yarn test:repr-strict`.
