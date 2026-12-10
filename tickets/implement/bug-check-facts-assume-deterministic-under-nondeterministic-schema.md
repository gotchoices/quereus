description: A table rule or database-wide rule that calls a function whose result can change between calls is treated by the query planner as a permanent fact about the stored rows, so some grouped queries return wrong results.
architecture: docs/optimizer-fd.md#check-derived-contributions
files:
  - packages/quereus/src/schema/declaration-calls.ts  # new `registeredCallIsDeterministic` beside `resolveCallSchema` (l.58): the one determinism lookup every probe uses
  - packages/quereus/src/planner/analysis/check-extraction.ts  # delete `allDeterministic` (l.44); new `deterministicCallProbe`; `checkTrusted` (l.54) takes the probe; `getTrustedCheckExtraction` (l.66) takes the schema manager; split the function-only walk out of `containsNonDeterministicCall` (l.694); NOTE: at the cache (l.42) naming the re-registration backlog ticket
  - packages/quereus/src/planner/nodes/reference.ts  # `computePhysical` (l.136): pass `this.schemaManager`
  - packages/quereus/src/schema/lens-prover.ts  # l.1354 and l.1432: pass `ctx.db.schemaManager`; `constEvaluable` (l.1499-1502) uses the shared lookup
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts  # delete `allDeterministic` (l.86); l.157 passes `deterministicCallProbe(schemaManager)`
  - packages/quereus/src/planner/analysis/assertion-classifier.ts  # delete `allDeterministic` (l.40); l.119 passes `deterministicCallProbe(schemaManager)`; reword the comment at l.123-125
  - packages/quereus/src/func/builtins/schema.ts  # `check_constraint_info` (l.492): `checkTrusted(cc, deterministicCallProbe(db.schemaManager))`
  - packages/quereus/src/schema/manager.ts  # `findNonDeterministicCall` (l.2752-2768) uses the shared lookup; answers unchanged
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts  # probe at l.106-109 uses the shared lookup; answers unchanged
  - packages/quereus/src/planner/mutation/decomposition.ts  # probe in `foldsConstantFalse` (l.1687-1690) uses the shared lookup; answers unchanged
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts  # test 1
  - packages/quereus/test/alter-add-constraint.spec.ts  # test 2, in `describe('ALTER TABLE ADD CONSTRAINT … CHECK validates existing rows')` (l.393)
  - packages/quereus/test/optimizer/assertion-as-premise.spec.ts  # test 3 replaces the test at l.159-178
  - docs/optimizer-fd.md  # § Check-derived contributions, the sentence at l.279
  - docs/determinism.md  # § The `nondeterministic_schema` option: one paragraph
  - docs/module-capabilities.md  # § Constraint verification state, the paragraph at l.93
  - docs/functions.md  # `check_constraint_info` columns, the `verified` row (l.586)
  - tickets/blocked/invariant-register-outgrows-word-cap.md  # append the held-back invariant entry
difficulty: medium
repro: verified
----

# A CHECK or assertion that calls a non-deterministic function contributes no optimizer fact

## What is wrong

The planner reads facts out of declared CHECK constraints and out of `create assertion` predicates of the form `not exists (select 1 from T where P)`: functional dependencies (one column determines another), equivalences, constant bindings and value ranges. It treats every function call in such an expression as deterministic. A row satisfied the rule with whatever value the call returned when the row was written, so when the function can return a different value on another call, two stored rows can disagree with the fact the planner draws.

Observed on current source, with no option set (`nondeterministic_schema` off). `f` is a user function registered with `db.createScalarFunction('f', { numArgs: 0, deterministic: false }, () => counter++)`, a counter that starts at 0:

```sql
create table t (id integer primary key, a real, b real);
insert into t values (1, 1, 1), (2, 2, 1);
-- counter reset to 0; the existing-row scan calls f() once per row: row 1 sees 0, row 2 sees 1, both pass
alter table t add constraint ck check (a = b + f());
select b, a, count(*) as n from t group by b, a order by b, a;
```

| | rows |
| --- | --- |
| observed | `[{b: 1, a: 1, n: 2}]` |
| expected (the same table without the CHECK) | `[{b: 1, a: 1, n: 1}, {b: 1, a: 2, n: 1}]` |

The CHECK `a = b + f()` yields the fact "b determines a". The GROUP BY simplification rule (`planner/rules/aggregate/rule-groupby-fd-simplification.ts`) then drops `a` from the grouping and re-emits it as `min(a)`; the plan shows `HASHAGGREGATE | GROUP BY b  HASH AGG min(a) AS a, count() AS n`. `check_constraint_info('t')` reports `ck` with `verified = 1`. A later `insert` into `t` is refused at plan time ("Non-deterministic expression not allowed in CHECK constraint 'ck' …"), so the wrong fact rests only on the rows the ALTER admitted.

Other admission paths, each observed producing the same false fact:

- `create table … check (a = b + f())` with `pragma nondeterministic_schema = true`, rows inserted with `f()` returning 0 and then 1. The same `group by b, a` query returns one group for `b = 1` where two exist. With the option off this `create table` is refused ("Function 'f' is not deterministic"). Turning the option off after the table exists makes every later insert fail, and the fact is still drawn.
- `alter table t add column d real check (d = b + f())` with the option off is accepted, and "b determines d" is drawn.
- `create assertion ax check (not exists (select 1 from t where a <> b + f()))` is accepted with the option off or on. With the counter `f` reset before each insert, inserts `(1, a=1, b=1)` and `(2, a=2, b=1)` both pass commit-time enforcement; the hoisted fact is "b determines a" and the `group by b, a` query returns `[{b: 1, a: 1, n: 2}]`. (With an `f` that returns one value per statement the second insert is refused, because enforcement re-evaluates every row; a false fact needs a function whose value changes between calls within one statement.)
- The implication form `check (c <> 1 or a = b + f())` yields "b determines a when c = 1"; `select b, a, count(*) from t where c = 1 group by b, a` returns the merged group the same way.

Which facts a non-deterministic call can reach, by reading the recognisers in `check-extraction.ts`: only the one-way dependency from `col = <expression naming exactly one other column>` (`handleEquality` l.402-409 and l.420-426) and its guarded form in an implication (`recognizeGuardedBody` l.662-669). Column-to-column equalities need two bare columns and constant bindings, ranges, BETWEEN and IN lists need literals (`columnIndexFromExpr` and `literalValue`, `predicate-shape.ts` l.56-83), so a call can never sit inside them. Queries affected in the runs: `group by` over the determined column together with its determinant. Unaffected in the runs: `select distinct b, a`, `select b, count(distinct a) … group by b`, a plain ordered select, and a self-join `on t1.b = t2.b and t1.a <> t2.a`.

## Root cause

`extractCheckConstraints` already skips a CHECK for which `containsNonDeterministicCall` finds a call its `isDeterministic` argument rejects (`check-extraction.ts` l.108). Every production caller passes a function that accepts every call:

- `check-extraction.ts` l.44 `const allDeterministic = (): boolean => true;`, passed by `getTrustedCheckExtraction` (l.72). Its comment (l.36-41) and `docs/optimizer-fd.md` l.279 say schema validation rejects non-deterministic calls in a CHECK. That holds only for `create table` with the option off: `alter table … add constraint … check` does no determinism check at all (`runtime/emit/add-constraint.ts` l.110-112, documented in `docs/determinism.md` § Validation Timing: "Validation deferred to first INSERT/UPDATE"), an added column's inline CHECK does none (`buildAddColumnChecks`, `planner/building/alter-table.ts` l.412-465), and the option lifts the `create table` check (`schema/manager.ts` l.2658).
- `assertion-hoist-cache.ts` l.86, passed to `extractCheckConstraints` at l.157.
- `assertion-classifier.ts` l.40, passed to `containsNonDeterministicCall` at l.119; the comment at l.123-125 says outright that it accepts every function. `create assertion` has no determinism check.

## The design

**Rule.** A CHECK or an assertion whose expression calls a function that is not registered deterministic is enforced as today but contributes no optimizer fact, whichever statement admitted it and whatever `nondeterministic_schema` says. The gate is at fact extraction, not at admission.

**The lookup.** Add to `schema/declaration-calls.ts`, beside `resolveCallSchema`:

```ts
/**
 * Whether `name/argCount` resolves ({@link resolveCallSchema}: exact argument count, then a
 * variadic registration) to a function carrying `FunctionFlags.DETERMINISTIC` — `true` or
 * `false` — or `undefined` when nothing resolves.
 */
export function registeredCallIsDeterministic(findFunction: FindFunction, name: string, argCount: number): boolean | undefined
```

It is the only place that tests the flag on a resolved call. The four existing lookups switch to it without changing any answer:

- `SchemaManager.findNonDeterministicCall` (`manager.ts` l.2760-2761): offending when the result is `false` (unresolved names are still skipped).
- `rule-materialized-view-rewrite.ts` l.106-109, `decomposition.ts` l.1687-1690 (`foldsConstantFalse`), `lens-prover.ts` l.1499-1502 (`constEvaluable`): deterministic when the result is `!== false`. These three keep answering "deterministic" for an unknown function, because they answer a different question (a rewrite or a constant fold, where an unknown name fails elsewhere); their answers do not change.

**The fact probe.** In `check-extraction.ts`:

```ts
/**
 * The determinism test for drawing a fact from a schema expression: true only for a call that
 * resolves to a registered function flagged DETERMINISTIC. An unknown function answers false —
 * nothing vouches for it, and no fact is the safe answer.
 */
export function deterministicCallProbe(schemaManager: SchemaManager | undefined): (fnName: string, argc: number) => boolean
```

With `schemaManager` undefined it answers false for every call. The `SchemaManager` import is type-only. `allDeterministic` is deleted from `check-extraction.ts`, `assertion-hoist-cache.ts` and `assertion-classifier.ts`.

**`checkTrusted(check, isDeterministic)`.** A CHECK is trusted when it is verified (`check.unverified !== true`, as now) AND it calls no function the probe rejects. The function test is a new non-exported `callsRejectedFunction(expr, isDeterministic)` that walks plain function-call nodes only. It does not probe the call node of a window function: window calls resolve through their own registry (`resolveWindowFunction`), not `findFunction`, so the probe would answer "unknown" for every one of them; skip them the way `findUnbuildableCall` (`schema/declaration-calls.ts` l.78-105) does with its `windowCalls` set. A window call can only sit inside a subquery, and a CHECK or assertion predicate that reads a subquery is never a source of facts, so skipping it withholds nothing. `containsNonDeterministicCall` becomes "a subquery / exists node, or `callsRejectedFunction`", so its behaviour is unchanged. `checkTrusted` must not use `containsNonDeterministicCall` itself: that would make every subquery-bearing CHECK report `verified = 0` (several existing tests assert `verified = 1` on CHECKs, and `apply-schema-restore.spec.ts` covers CHECKs that read a view). Its two callers, confirmed by grep (no other reader exists): `getTrustedCheckExtraction` (l.70) and `check_constraint_info` (`func/builtins/schema.ts` l.492), which passes `deterministicCallProbe(db.schemaManager)`.

This changes what `check_constraint_info(t).verified` reports: a CHECK that calls a function not registered deterministic now reports `0` whatever its stored state. The column is documented as "1 if the optimizer may rely on the CHECK" (`docs/functions.md` l.586) and as the answer of `checkTrusted` (`docs/module-capabilities.md` l.93); the optimizer no longer relies on such a CHECK, so `0` is the honest answer. The stored `unverified` field is not written by this change, and `setConstraintVerification` / `carryConstraintVerification` (`schema/constraint-verification.ts`) are untouched: a module that marks such a CHECK verified changes the stored state, and the column still reports `0`.

**`getTrustedCheckExtraction(tableSchema, schemaManager: SchemaManager | undefined)`.** It filters with `checkTrusted(check, probe)` and calls `extractCheckConstraints(…, probe, …)`, where `probe = deterministicCallProbe(schemaManager)`. `extractCheckConstraints` keeps its own `containsNonDeterministicCall` gate: the hoisted-assertion caller relies on it. The `WeakMap<TableSchema, CheckExtraction>` cache stays keyed by the table record. When `schemaManager` is undefined the result is computed with the all-false probe and is NOT written to the cache, so a later caller that has a schema manager is not handed the conservative answer. Callers:

- `reference.ts` l.136: `getTrustedCheckExtraction(this.tableSchema, this.schemaManager)`. The field is optional (l.75). All three production construction sites pass one: `planner/building/table.ts` l.35-43 (`context.schemaManager`, a required field of `PlanningContext`), `planner/scopes/global.ts` l.47 and l.65 (`this.manager`), `rule-materialized-view-rewrite.ts` l.505-513 (`context.db.schemaManager`). It is absent only where a test constructs the node directly (`test/optimizer/check-lift-unverified-module.spec.ts` l.31, `test/optimizer/characteristics.spec.ts` l.207); neither has a CHECK that calls a function.
- `lens-prover.ts` l.1354 and l.1432: `ctx.db.schemaManager`.

**Assertions.** `assertion-hoist-cache.ts` l.157 passes `deterministicCallProbe(schemaManager)` to `extractCheckConstraints`; `assertion-classifier.ts` l.119 passes the same to `containsNonDeterministicCall`, so a hoist candidate whose inner predicate calls a function not registered deterministic is rejected. Reword the comment at l.123-125: the aggregate pass is still needed, because built-in aggregates are registered deterministic.

**Re-registration.** Add at the cache declaration (`check-extraction.ts` l.42): `// NOTE: a function re-registered with a different determinism flag after an entry is cached is not seen here — see backlog bug-function-reregistration-leaves-stale-optimizer-facts.`

## Out of scope

- A function re-registered under the same name and argument count with a different determinism flag, after an extraction was cached, is not seen by the CHECK-fact cache, the assertion hoist cache or the partial-UNIQUE cache: backlog ticket `bug-function-reregistration-leaves-stale-optimizer-facts`.
- `alter table … add constraint … check`, an added column's inline CHECK and `create assertion` admit a non-deterministic call that `create table` refuses; not changed here. With the fact gate such a rule no longer affects query results.

## Edge cases & interactions

- **Unknown function** (not registered, or registered after the table): the probe answers false, so no fact and `verified = 0`. Test 1 (third arm).
- **A user function registered deterministic**: the fact is still drawn. Test 1 (first arm).
- **Built-in non-deterministic functions**: `random/0` and `randomblob/1` (`func/builtins/scalar.ts` l.268, l.282), the variadic `date`, `time`, `datetime`, `julianday`, `epoch_s`, `epoch_ms`, `epoch_s_frac`, `strftime` (`func/builtins/datetime.ts` l.475-623), `time/1` and `datetime/1` (`func/builtins/conversion.ts` l.160, l.191) and `json_patch/2` (`func/builtins/json.ts` l.248) are registered `deterministic: false`, so a CHECK calling any of them draws no fact even when its arguments are constant (`date('2020-01-01')`). `create table` with the option off already refuses all of them, so only CHECKs admitted under the option or by ALTER lose facts. By inspection.
- **A function overloaded by argument count**: the probe passes `args.length` and resolves exactly as the CREATE-time validator does (exact count, then variadic), so `g/1` deterministic and `g/2` non-deterministic are judged per call. By inspection.
- **A CHECK with several conjuncts where only one calls a non-deterministic function** (`check (a > 0 and b = f())`): the whole CHECK is skipped, including the `a > 0` range, and it reports `verified = 0`. This is the existing behaviour of `containsNonDeterministicCall` (it tests the whole expression before the conjunct walk); not narrowed here. By inspection.
- **A CHECK that reads a subquery**: unchanged. It is already never lifted (`containsNonDeterministicCall` treats subqueries as non-deterministic), and its `verified` column is unaffected because `checkTrusted` tests function calls only. A window function inside such a subquery is not probed (see `callsRejectedFunction`), so it does not change the column either; a plain call to a non-deterministic function inside the subquery does make the CHECK report `verified = 0`. By inspection.
- **CHECKs on a materialized view / maintained table**: the table reference over the backing table goes through the same `getTrustedCheckExtraction`. By inspection.
- **The lens prover callers** read only enum domains (`enumerableDomain`), which need literal values and cannot contain a call; unaffected apart from the extra argument. By inspection.
- **`reference.ts` without a schema manager**: all-false probe, not cached (see The design). By inspection.
- **The cache and a table record replaced by ALTER**: every ALTER registers a new `TableSchema`, which is a new cache key, so the next plan recomputes. By inspection.
- **The option toggled after creation**: the rule does not read the option; the fact is withheld either way. Covered by test 2 running with the option off.
- **Store reopen or catalog import before a plugin registers its functions**: nothing is extracted at reload; the cache is filled the first time a plan reads the table (`computePhysical`). A plan built before the plugin registers its function caches "no fact" for that table record, and nothing replaces the entry until the record is replaced (any ALTER or verification change); the fact is simply not used meanwhile. Conservative, no wrong result. By inspection.
- **Readers of `check_constraint_info.verified`**: in this repository only tests read it (`alter-add-constraint.spec.ts` l.633, l.648; `apply-schema-restore.spec.ts` l.135, l.460; `constraint-verification.spec.ts` l.140; `test/logic/41.7-alter-column-collate.sqllogic` l.117, l.122), none over a CHECK that calls a function. A downstream module (Lamina) reads the column to decide which CHECKs to re-verify; `0` for such a CHECK is the honest answer. By inspection.
- **The plan cache**: a plan prepared before the fix lives only in the process that built it; nothing persists plans across an upgrade. Nothing to do. By inspection.

## Tests

1. `packages/quereus/test/optimizer/check-derived-fds.spec.ts` — new `describe('getTrustedCheckExtraction determinism gate')`, one test `draws "b determines a" from check (a = b + f()) only when f is registered deterministic`, three arms, each on its own `Database` and its own table (the cache is keyed by table record, so the registry must be in its final state before the first extraction). Table: `create table t (id integer primary key, a real, b real, check (a = b + f()))`; read `getTrustedCheckExtraction(db.schemaManager.getTable('main', 't')!, db.schemaManager).fds`.
   - `f` registered `{ numArgs: 0, deterministic: true }`: `fds` contains `{ determinants: [2], dependents: [1], kind: 'determination' }`.
   - `f` registered `{ numArgs: 0, deterministic: false }`, with `pragma nondeterministic_schema = true` before the `create table`: `fds` is empty.
   - `f` registered deterministic, table created, then `db.schemaManager.getMainSchema().removeFunction('f', 0)` before the first extraction: `fds` is empty.
2. `packages/quereus/test/alter-add-constraint.spec.ts`, inside `describe('ALTER TABLE ADD CONSTRAINT … CHECK validates existing rows')` (l.393, its `rows` helper at l.404) — `a CHECK calling a non-deterministic function is enforced but never a fact`. Option off. `let counter = 0; db.createScalarFunction('f', { numArgs: 0, deterministic: false }, () => counter++);` then `create table t (id integer primary key, a real, b real)`, `insert into t values (1, 1, 1), (2, 2, 1)`, `counter = 0`, `alter table t add constraint ck check (a = b + f())` (succeeds: the scan sees 0 for row 1 and 1 for row 2). Then `select b, a, count(*) as n from t group by b, a order by b, a` → `[{ b: 1, a: 1, n: 1 }, { b: 1, a: 2, n: 1 }]` (today `[{ b: 1, a: 1, n: 2 }]`), and `select name, verified from check_constraint_info('t')` → `[{ name: 'ck', verified: 0 }]` (today `verified: 1`).
3. `packages/quereus/test/optimizer/assertion-as-premise.spec.ts` — the test at l.159-178 currently reads:

   ```ts
   it('predicate with non-deterministic call is rejected', () => {
   	// random() is non-deterministic in the engine; the classifier rejects any
   	// function call inside the inner predicate via containsNonDeterministicCall
   	// — but our helper allows all functions. The aggregate-name filter catches
   	// random_fn separately. To test true non-determinism rejection we'd need
   	// to plumb through isDeterministic; for now, a subquery inside the
   	// predicate triggers the same rejection.
   ```

   followed by a subquery-in-predicate assertion. Replace its body: drop the comment; `db.createScalarFunction('f', { numArgs: 0, deterministic: false }, () => 0)`; `classifyAssertionForHoisting(assertion('nondet', notExistsOnTable('orders', bin('<>', col('qty'), fn('f')))), db.schemaManager)` → `undefined`. Keep the existing subquery case as a second expectation in the same test (it asserts the same gate's other arm). The SQL-level reproduction behind it (observed on current source): with the counter `f` reset before each insert, `create assertion ax check (not exists (select 1 from t where a <> b + f()))`, inserts `(1, 1, 1)` and `(2, 2, 1)`, and `select b, a, count(*) as n from t group by b, a order by b, a` returns `[{ b: 1, a: 1, n: 2 }]`; after the change the classifier rejects the assertion, so no fact is hoisted and the query returns `[{ b: 1, a: 1, n: 1 }, { b: 1, a: 2, n: 1 }]`.

No existing spec calls `getTrustedCheckExtraction` or `checkTrusted`. `extractCheckConstraints` and `classifyAssertionForHoisting` keep their signatures, so `check-derived-fds.spec.ts` and `conditional-fds.spec.ts` (which pass their own local `allDeterministic`) and the classifier unit tests need no change.

## Docs

- `docs/optimizer-fd.md` § Check-derived contributions, l.279. Current: "Schema validation already rejects non-deterministic functions in CHECK at CREATE TABLE time, so the in-cache extraction passes a `() => true` callback; the function-level callback exists for tests and future external callers." Replace with: "A CHECK that calls any function not registered deterministic (an unknown function included) contributes nothing, whichever statement admitted it: `create table` refuses such a call only while `nondeterministic_schema` is off, and `alter table … add constraint … check`, an added column's inline CHECK and `create assertion` do not check determinism at all. Each stored row satisfied the CHECK with the value the call returned when the row was written, so the CHECK is enforced but is no fact about the stored rows. The extraction's callers supply the test (`deterministicCallProbe`), and `check_constraint_info.verified` reports 0 for such a CHECK." The assertion paragraphs at l.362 and l.376 ("no non-deterministic calls") become true; no edit.
- `docs/determinism.md` § The `nondeterministic_schema` option, after the paragraph ending "…contains the concrete value the engine evaluated for that row.": "A CHECK or assertion that calls a non-deterministic function is enforced on every write with the value the call returns then, but the optimizer never treats it as a fact about the stored rows: two rows may have passed it with different values ([optimizer-fd.md § Check-derived contributions](optimizer-fd.md#check-derived-contributions))."
- `docs/module-capabilities.md` § Constraint verification state, l.93. Current opening: "`table_info(t).notnull_verified`, `check_constraint_info(t).verified` and `foreign_key_info(t).verified` report each predicate's answer". Add after that sentence: "`check_constraint_info(t).verified` is also 0 for a CHECK that calls a function not registered deterministic, whatever its stored state: the planner draws nothing from such a CHECK ([optimizer-fd.md § Check-derived contributions](optimizer-fd.md#check-derived-contributions))." Update the CHECK row of the predicate table (l.90) to name `checkTrusted`'s second leg.
- `docs/functions.md` l.586, `verified` row. Current: "1 if the optimizer may rely on the CHECK (every stored row is known to satisfy it), 0 if not." Change to: "1 if the optimizer may rely on the CHECK (every stored row is known to satisfy it and the CHECK calls only functions registered deterministic), 0 if not."
- Invariant register: `docs/invariants.md` is at its word cap (11,986 words), so no entry is added. The rule is stated in prose in `docs/optimizer-fd.md` (above). Append to `tickets/blocked/invariant-register-outgrows-word-cap.md`, after its last section, in the form the earlier held-back entries use (for example its "## Module invariant drafted but held back for room" section: a heading, one paragraph saying which ticket added it, the word count, where the prose lives and where to number it, then the entry as `**Statement.** code: … guard: … doc: … Body: …`):

  ```
  ## Optimizer invariant drafted but held back for room

  Added by `bug-check-facts-assume-deterministic-under-nondeterministic-schema`, which built the change but could not add the entry: the register had 14 words of room (11,986 words, `wc -w docs/invariants.md`). The rule is stated in prose in `docs/optimizer-fd.md` § Check-derived contributions meanwhile. When added, number it after the last `OPT` entry (OPT-064 at the time of writing), and add the `> **Invariant:**` back-link under that doc section.

  **A fact is drawn only from a CHECK or assertion that calls deterministic functions.** code: `packages/quereus/src/planner/analysis/check-extraction.ts` — `deterministicCallProbe`, `checkTrusted`. guard: `packages/quereus/test/optimizer/check-derived-fds.spec.ts` — `draws "b determines a" from check (a = b + f()) only when f is registered deterministic`. doc: `optimizer-fd.md#check-derived-contributions`. Body: a declared CHECK, or a hoisted assertion predicate, that calls any function not registered with `FunctionFlags.DETERMINISTIC` — an unknown function included — contributes no functional dependency, equivalence, constant binding or domain, whichever statement admitted it and whatever `nondeterministic_schema` says. Each stored row satisfied it with the value the call returned at write time, so it is enforced but is no fact. `check_constraint_info.verified` reports 0 for such a CHECK.
  ```

  Re-measure `wc -w docs/invariants.md` when writing the paragraph and use the measured number.

## TODO

- Add `registeredCallIsDeterministic` to `schema/declaration-calls.ts`; switch `findNonDeterministicCall` and the three existing probes to it with unchanged answers.
- Add `deterministicCallProbe` and `callsRejectedFunction` to `check-extraction.ts`; make `containsNonDeterministicCall` use `callsRejectedFunction`; delete `allDeterministic`.
- Give `checkTrusted` the probe argument; update `check_constraint_info`.
- Give `getTrustedCheckExtraction` the `schemaManager` argument, with the no-cache rule for an absent one; update `reference.ts` and both `lens-prover.ts` calls; rewrite the cache comment (l.36-41) and add the `NOTE:` naming the backlog ticket.
- Pass the probe in `assertion-hoist-cache.ts` and `assertion-classifier.ts`; delete both `allDeterministic` constants; reword the classifier comment.
- Add tests 1-3.
- Docs as listed, and the held-back invariant entry in the blocked ticket.
- `yarn workspace @quereus/quereus test`
- `yarn workspace @quereus/quereus lint`
