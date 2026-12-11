description: The query planner used to treat a table rule that calls a function whose result can change between calls as a permanent fact about the stored rows, so some grouped queries returned wrong results; it now enforces such a rule on every write but draws nothing from it.
architecture: docs/optimizer-fd.md#check-derived-contributions
files:
  - packages/quereus/src/schema/declaration-calls.ts  # new `registeredCallIsDeterministic` (l.63) beside `resolveCallSchema`
  - packages/quereus/src/planner/analysis/check-extraction.ts  # `deterministicCallProbe`, two-leg `checkTrusted`, `callsRejectedFunction`, `getTrustedCheckExtraction(table, schemaManager)`
  - packages/quereus/src/planner/nodes/reference.ts  # l.139 passes `this.schemaManager`
  - packages/quereus/src/schema/lens-prover.ts  # two `getTrustedCheckExtraction` calls pass `ctx.db.schemaManager`; `constEvaluable` uses the shared lookup
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts  # l.145 probe
  - packages/quereus/src/planner/analysis/assertion-classifier.ts  # l.121 probe
  - packages/quereus/src/func/builtins/schema.ts  # `check_constraint_info` verified column
  - packages/quereus/src/schema/manager.ts  # `findNonDeterministicCall` uses the shared lookup
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts  # probe uses the shared lookup
  - packages/quereus/src/planner/mutation/decomposition.ts  # `foldsConstantFalse` probe uses the shared lookup
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts  # new `describe('getTrustedCheckExtraction determinism gate')`
  - packages/quereus/test/alter-add-constraint.spec.ts  # new end-to-end test
  - packages/quereus/test/optimizer/assertion-as-premise.spec.ts  # rewritten `predicate with non-deterministic call is rejected`
  - docs/optimizer-fd.md
  - docs/determinism.md
  - docs/module-capabilities.md
  - docs/functions.md
  - tickets/blocked/invariant-register-outgrows-word-cap.md  # held-back invariant entry appended
difficulty: medium
repro: verified
----

# A CHECK or assertion calling a non-deterministic function now contributes no optimizer fact

## What changed and why

The planner draws facts — functional dependencies, equivalences, constant bindings, value domains — out of declared CHECK constraints and out of `create assertion` predicates shaped `not exists (select 1 from T where P)`. It used to treat every function call in such an expression as deterministic, via three `const allDeterministic = () => true` constants. That was sound only for `create table` with `nondeterministic_schema` off; `alter table … add constraint … check`, an added column's inline CHECK and `create assertion` never check determinism at all, and the option lifts the `create table` check. A rule like `check (a = b + f())` where `f()` returns a different value per call yielded the fact "b determines a", which two stored rows can disagree with — and the GROUP BY simplification rule then merged two distinct `(b, a)` rows into one group.

**The rule now:** a CHECK or assertion whose expression calls a function not registered deterministic is enforced exactly as before but contributes no optimizer fact, whichever statement admitted it and whatever `nondeterministic_schema` says. The gate is at fact extraction, not at admission. An unknown function (unregistered, or registered after the table) counts as non-deterministic — nothing vouches for it.

Mechanically:

- `registeredCallIsDeterministic(findFunction, name, argCount)` in `schema/declaration-calls.ts` is now the one place the `DETERMINISTIC` flag is read off a resolved call (exact argument count, then variadic). It returns `undefined` for an unresolved name, so each caller keeps its own answer for an unknown function. Four existing lookups moved onto it with **no change in answers**: `SchemaManager.findNonDeterministicCall` (offending when `=== false`), and the MV-rewrite / `foldsConstantFalse` / `constEvaluable` probes (deterministic when `!== false`).
- `deterministicCallProbe(schemaManager)` in `check-extraction.ts` is the fact-drawing test: true only for a call resolving to a registered DETERMINISTIC function. With no schema manager it answers false for everything.
- `checkTrusted(check, isDeterministic)` gained a second leg: verified **and** calls no rejected function. Its new helper `callsRejectedFunction` walks plain calls only, skipping a window function's inner call (those resolve through `resolveWindowFunction`, so probing one would read as unknown every time).
- `getTrustedCheckExtraction(tableSchema, schemaManager)` takes the manager. With none it computes the conservative floor and **does not cache it**, so a later caller that has a manager is not handed the floor.

## Behaviour change a reviewer should weigh

`check_constraint_info(t).verified` now reports `0` for a CHECK that calls a function not registered deterministic, **whatever its stored verification state**. The column is documented as "1 if the optimizer may rely on the CHECK", and the optimizer no longer relies on such a CHECK, so `0` is the honest answer. The stored `unverified` field is untouched and `setConstraintVerification` / `carryConstraintVerification` are unchanged: a module can still mark such a CHECK verified; the column just reports 0. A downstream module (Lamina) reads this column to decide which CHECKs to re-verify.

## Validation — what to run

```
yarn workspace @quereus/quereus test     # 11346 passing, 23 pending
yarn lint                                 # clean (full fan-out)
yarn typecheck                            # clean (full fan-out)
```

Every other workspace was run individually and passes: store 2028, isolation 483, bundle 14, sync 879, sync-client 118, sync-coordinator 141, plugin-loader 119, quoomb-cli 64, quoomb-web 68, sample-plugins 34, plugin-leveldb 89, plugin-indexeddb 179, shared-ui (no test files).

### The manual repro, for a reviewer who wants to see it

`f` is a counter starting at 0, registered `deterministic: false`. Before this change the last query returned `[{b: 1, a: 1, n: 2}]`:

```sql
create table t (id integer primary key, a real, b real);
insert into t values (1, 1, 1), (2, 2, 1);
-- reset the counter: the existing-row scan calls f() once per row, so row 1 sees 0 and row 2 sees 1 — both pass
alter table t add constraint ck check (a = b + f());
select b, a, count(*) as n from t group by b, a order by b, a;
-- → [{b: 1, a: 1, n: 1}, {b: 1, a: 2, n: 1}]
select name, verified from check_constraint_info('t');   -- → ck, 0  (was 1)
```

## Tests added

| Test | What it verifies |
| --- | --- |
| `test/optimizer/check-derived-fds.spec.ts` — `draws "b determines a" from check (a = b + f()) only when f is registered deterministic` (new `describe('getTrustedCheckExtraction determinism gate')`) | The gate itself, three arms on separate `Database`es: `f` deterministic → the FD `{b} → {a}` is drawn; `f` non-deterministic (table created under `pragma nondeterministic_schema = true`) → no fact; `f` removed from the registry after the table exists → no fact. Separate databases because the extraction is cached per table record, so the registry must be final before the first extraction. |
| `test/alter-add-constraint.spec.ts` — `a CHECK calling a non-deterministic function is enforced but never a fact` | The end-to-end repro above, with the option off: the GROUP BY returns both rows, and `check_constraint_info` reports `verified = 0`. This is the ticket's observed wrong result. |
| `test/optimizer/assertion-as-premise.spec.ts` — `predicate with non-deterministic call is rejected` (body replaced) | The assertion arm: `classifyAssertionForHoisting` rejects `not exists (select 1 from orders where qty <> f())` for a non-deterministic `f`. The old test could not reach this — its comment said so outright — and only exercised the subquery arm, which is kept as a second expectation in the same test. |

No test was added for the pass-through refactors (`registeredCallIsDeterministic` and the four call sites that moved onto it): those are shown unchanged by the existing suite, and a test of a lookup that returns a flag pays for nothing.

## Honest gaps and things to check

- **Three of the four admission paths have no committed end-to-end test.** All four were verified end-to-end during implementation with a throwaway spec (since deleted) and all four now return the correct rows: `create table … check (a = b + f())` under `nondeterministic_schema`; `alter table t add column d real default 0 check (d = b + f())`; `create assertion ax check (not exists (select 1 from t where a <> b + f()))`; and the implication form `check (c <> 1 or a = b + f())` under `where c = 1`. Only the ALTER ADD CONSTRAINT path has a committed end-to-end test; the other three rest on the unit-level gate tests (test 1 covers the `create table`-under-option extraction, test 3 the assertion classifier). A reviewer may reasonably want one of the other three promoted to a committed test — the `create assertion` path is the strongest candidate, since its gate lives in a different file from the CHECK path.
- **A CHECK with mixed conjuncts loses everything.** `check (a > 0 and b = f())` draws no facts at all, including the `a > 0` range, and reports `verified = 0`. That is the pre-existing shape of `containsNonDeterministicCall` (it tests the whole expression before the conjunct walk) and was deliberately not narrowed here.
- **`containsNonDeterministicCall` now walks the expression twice** — once for subquery/exists, then `callsRejectedFunction` for calls. Schema expressions are small and the two walks are each single-purpose; a reviewer who prefers one fused walk would be trading that clarity.
- **Re-registration staleness is untouched and tracked elsewhere.** A function re-registered under the same name and argument count with a different determinism flag after an extraction is cached is not seen by the CHECK-fact cache, the assertion hoist cache or the partial-UNIQUE cache. A `NOTE:` at the cache declaration names backlog ticket `bug-function-reregistration-leaves-stale-optimizer-facts`.
- **Admission is still inconsistent across statements** — `alter table … add constraint … check`, an added column's inline CHECK and `create assertion` still admit a non-deterministic call that `create table` refuses. Out of scope per the ticket; with the fact gate in place such a rule no longer affects query answers.
- **Built-in non-deterministic functions now cost facts too.** A CHECK calling `random`, `randomblob`, `json_patch`, or any of the variadic datetime functions (`date`, `time`, `datetime`, `julianday`, `epoch_s`, `epoch_ms`, `epoch_s_frac`, `strftime`) draws nothing even with constant arguments — `check (d = date('2020-01-01'))` loses its binding. `create table` with the option off already refuses all of these, so only CHECKs admitted under the option or by ALTER are affected. By inspection, not measured.
- **The invariant register is full**, so no `OPT` entry was added. The rule is stated in prose in `docs/optimizer-fd.md` § Check-derived contributions, and the drafted entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md` with the measured word count (11,986, `wc -w docs/invariants.md`).

## Pre-existing failure, already recorded

`yarn test` at the repo root surfaced `packages/quereus/test/fuzz.spec.ts` — `Grammar-Based SQL Fuzzing > SELECT results are deterministic` failing with `Determinism violation at row 0` on `select * from t2 cross join t1`, over tables whose columns are `blob` and `any`. It is seed-dependent (fails under `QUEREUS_FUZZ_SEED=1447500799`, passes under `2308764730`), reproduces identically at HEAD (6e6b3d459) in a throwaway worktree with this ticket's changes absent, and is untouched by this diff — the counterexample schema declares no CHECK, no assertion and no function call. Written up in `tickets/.pre-existing-error.md` for the triage pass. Nothing was skipped or loosened to get a green run.

## Docs updated

- `docs/optimizer-fd.md` § Check-derived contributions — the sentence claiming schema validation already rejects non-deterministic calls (and therefore a `() => true` callback) is replaced with the rule and why admission cannot be relied on.
- `docs/determinism.md` § The `nondeterministic_schema` option — one paragraph: enforced on every write, never a fact about stored rows.
- `docs/module-capabilities.md` § Constraint verification state — the CHECK row of the predicate table names `checkTrusted`'s second leg, and the reporting paragraph says `verified` is 0 for such a CHECK whatever its stored state.
- `docs/functions.md` — the `verified` column of `check_constraint_info`.
