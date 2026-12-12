description: The query planner used to treat a table rule that calls a function whose result can change between calls as a permanent fact about the stored rows, so some grouped queries returned wrong results; it now enforces such a rule on every write but draws nothing from it.
architecture: docs/optimizer-fd.md#check-derived-contributions
files:
  - packages/quereus/src/schema/declaration-calls.ts  # `registeredCallIsDeterministic`, `permissiveDeterminismProbe`, `FunctionRegistry`
  - packages/quereus/src/planner/analysis/check-extraction.ts  # `deterministicCallProbe`, two-leg `checkTrusted`, `callsRejectedFunction`, `getTrustedCheckExtraction(table, schemaManager)`
  - packages/quereus/src/planner/nodes/reference.ts  # `computePhysical` passes `this.schemaManager`
  - packages/quereus/src/schema/lens-prover.ts
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts
  - packages/quereus/src/planner/analysis/assertion-classifier.ts
  - packages/quereus/src/func/builtins/schema.ts  # `check_constraint_info` verified column
  - packages/quereus/src/schema/manager.ts
  - packages/quereus/src/planner/rules/cache/rule-materialized-view-rewrite.ts
  - packages/quereus/src/planner/mutation/decomposition.ts
  - packages/quereus/test/optimizer/check-derived-fds.spec.ts
  - packages/quereus/test/alter-add-constraint.spec.ts
  - packages/quereus/test/optimizer/assertion-as-premise.spec.ts
  - docs/optimizer-fd.md
  - docs/determinism.md
  - docs/module-capabilities.md
  - docs/functions.md
  - docs/sql-alter.md
repro: verified
----

# A CHECK or assertion calling a non-deterministic function contributes no optimizer fact

## What shipped

The planner draws facts — functional dependencies, equivalences, constant bindings, value domains — out of declared CHECK constraints and out of `create assertion` predicates shaped `not exists (select 1 from T where P)`. It used to treat every function call in such an expression as deterministic, via three `const allDeterministic = () => true` constants. That was sound only for `create table` with `nondeterministic_schema` off; `alter table … add constraint … check`, an added column's inline CHECK and `create assertion` never check determinism at all, and the option lifts the `create table` check. A rule like `check (a = b + f())` where `f()` returns a different value per call yielded "b determines a", which two stored rows can disagree with — and the GROUP BY simplification rule then merged two distinct `(b, a)` rows into one group.

A CHECK or assertion whose expression calls a function not registered deterministic is now enforced exactly as before but contributes no optimizer fact, whichever statement admitted it and whatever `nondeterministic_schema` says. The gate sits at fact extraction, not at admission. An unknown function (unregistered, or registered after the table) counts as non-deterministic — nothing vouches for it.

Implemented in `ticket(implement): bug-check-facts-assume-deterministic-under-nondeterministic-schema`:

- `registeredCallIsDeterministic(findFunction, name, argCount)` (`schema/declaration-calls.ts`) is the one place the `DETERMINISTIC` flag is read off a resolved call, returning `undefined` for an unresolved name so each caller keeps its own answer for an unknown function.
- `deterministicCallProbe(schemaManager)` (`planner/analysis/check-extraction.ts`) is the fact-drawing test: true only for a call resolving to a registered DETERMINISTIC function; with no schema manager it answers false for everything.
- `checkTrusted(check, isDeterministic)` gained a second leg — verified **and** calls no rejected function — via the new `callsRejectedFunction`, which walks plain calls and skips a window function's inner call.
- `getTrustedCheckExtraction(tableSchema, schemaManager)` takes the manager; with none it computes the conservative floor and does not cache it.

Behaviour change worth knowing: `check_constraint_info(t).verified` reports `0` for a CHECK that calls a function not registered deterministic, whatever its stored verification state. The column means "the optimizer may rely on this CHECK", and it no longer does. The stored `unverified` field and `setConstraintVerification` / `carryConstraintVerification` are untouched.

Added in review: `permissiveDeterminismProbe(registry)` (`schema/declaration-calls.ts`), the sibling policy for gates that only *decline* work (constant folding, the MV rewrite, the lens prover's deploy-time evaluation), where an unknown name counts as deterministic. It replaced three identical hand-rolled closures.

## The repro, for anyone who wants to see it

`f` is a counter starting at 0, registered `deterministic: false`. Before the fix the last query returned `[{b: 1, a: 1, n: 2}]`:

```sql
create table t (id integer primary key, a real, b real);
insert into t values (1, 1, 1), (2, 2, 1);
-- reset the counter: the existing-row scan calls f() once per row, so row 1 sees 0 and row 2 sees 1 — both pass
alter table t add constraint ck check (a = b + f());
select b, a, count(*) as n from t group by b, a order by b, a;
-- → [{b: 1, a: 1, n: 1}, {b: 1, a: 2, n: 1}]
select name, verified from check_constraint_info('t');   -- → ck, 0  (was 1)
```

## Review findings

Read the implement diff before the handoff summary. Checked: the three removed `allDeterministic` constants (none remain in `planner/analysis/` or `schema/`); every `TableReferenceNode` construction (all production sites thread the schema manager — only two test helpers omit it, and both use call-free CHECKs); `SchemaManager.findFunction` resolution (main-schema only, case-insensitive, variadic fallback — the same resolution the write-time build uses, so no schema-scoped hole); `walkAstNodes` ordering (stack DFS, parent always yielded before children, so `callsRejectedFunction`'s window-call set is populated before the inner call is reached); the four refactored pass-through probes (same answers: builtins default to DETERMINISTIC unless `deterministic: false`, so no deterministic builtin lost its facts); the partial-UNIQUE path (its clause recognizer admits no function call at all, so it needs no gate); catalog rehydration (`importTable`, no determinism validation, so reopening a stored database is unaffected); and `check_constraint_info` consumers inside the repo (tests only).

**Minor — fixed in this pass.**

- Three identical hand-rolled closures encoded one policy ("an unknown function counts as deterministic") in `decomposition.ts`, `rule-materialized-view-rewrite.ts` and `lens-prover.ts`, each also re-wrapping `findFunction`. Replaced by `permissiveDeterminismProbe`, whose doc comment states the policy and contrasts it with the strict fact-drawing probe. No behaviour change.
- An orphaned doc comment in `check-extraction.ts` documented `extractCheckConstraints` but sat above the `cache` declaration, where the implement commit rewrote the comment directly below it — so it now read as documentation of the cache and said the wrong thing about it. Merged into `extractCheckConstraints`'s own comment.
- `callsRejectedFunction`'s justification for skipping a window function's inner call claimed "a window call can only sit inside a subquery". Not true — a select column expression can hold one, which is exactly how `query-rewrite-matcher` meets them. The comment now states the argument that actually holds (a window call reaches a fact-drawing expression only through a subquery, which already costs the whole CHECK its facts; no fact shape recognizes a window call; its arguments are still walked, so `sum(random()) over (…)` is still rejected on `random`).
- `assertion-hoist-cache.ts` became registry-dependent in this change — its entries now turn on `deterministicCallProbe` — but its generation counter tracks assertion events only, and nothing at the site said so. Added a `NOTE:` naming backlog `bug-function-reregistration-leaves-stale-optimizer-facts`, which already lists this cache. (The CHECK-fact cache already carried that NOTE.)
- `docs/sql-alter.md` § ADD CONSTRAINT was left out of date: it tells the reader the existing-row scan is what makes the optimizer's use of a declared CHECK sound and that "a declared CHECK is treated as a proven fact about every stored row". Passing the scan is now necessary but not sufficient, on the one path that admits a non-deterministic CHECK in the first place. The paragraph now says so and names the `verified = 0` consequence.
- The rewritten `predicate with non-deterministic call is rejected` test asserted only the rejection, so it would have passed against a classifier that rejected every function call — the same weakness as the test it replaced. Added a positive control: the identical shape over a deterministic function must still qualify.

**Major — one ticket filed.** `tickets/blocked/check-determinism-admitted-by-alter-is-refused-by-create.md`. The implement handoff flagged "admission is still inconsistent across statements" as out of scope, and correctly, since the fact gate removes the correctness hazard. It has a consequence the handoff did not name, verified on current source: `ddl-generator.ts`'s header promises its fully-qualified output is "safe to persist and re-parse in any session", and for a CHECK admitted by `alter table … add constraint` it is not — replaying the generated `create table` in a session with `nondeterministic_schema` off is refused. So the code and the documented rule contradict each other, and which side to change (tighten the three lax statements, drop the `create table` refusal, or document the scope) is a user-facing strictness call, not something more research settles. Filed to `blocked/` with a brief rather than as a bug, with `recommend: A`, `reversible: yes`. Reopening a stored database is unaffected, so nothing is at risk while it waits.

**Conditional / speculative — recorded as a tripwire, not a ticket.** The determinism gate tests the whole CHECK expression before the conjunct walk, so `check (a > 0 and b = f())` loses the `a > 0` range along with `b = f()`, and a CHECK calling a built-in non-deterministic function with constant arguments (`check (d = date('2020-01-01'))`) drops its binding. Both are only reachable for a CHECK admitted under the option or by ALTER. `NOTE:` at the gate in `extractCheckConstraints` says what narrowing it to the conjunct would recover.

**Considered and declined.**

- `containsNonDeterministicCall` now walks the expression twice (subquery leg, then the call leg). The boolean result is identical either way, schema expressions are small, and each walk is single-purpose. Left as the implementer chose.
- No test was added for the four admission paths beyond the committed ALTER one. Both gate sites are already covered by unit tests — `check-derived-fds.spec.ts` for the extraction gate shared by `create table` / ALTER / ADD COLUMN, and `assertion-as-premise.spec.ts` for the classifier — so an end-to-end test per statement would be testing wiring. The implementer verified all four by hand.
- No `OPT` invariant entry: the register is at its word cap (11,986 words, `wc -w docs/invariants.md`). The rule is in prose in `docs/optimizer-fd.md` § Check-derived contributions and the drafted entry is parked in `tickets/blocked/invariant-register-outgrows-word-cap.md`, matching how two earlier tickets handled the same cap.
- `check_constraint_info.verified` still reports 1 for a CHECK reading a subquery, from which the optimizer also draws nothing. Pre-existing, and `checkTrusted`'s doc comment explains why a subquery is deliberately not one of its legs (it would report 0 for every such CHECK).

**Pre-existing failures.** None surfaced this run. The seed-dependent `fuzz.spec.ts` determinism violation the implement stage reported has since been triaged into `tickets/.pre-existing-known.md` as `bug-join-reordering-permutes-select-star-columns` (in-flight), so it is not re-reported here; it did not reproduce under this run's seeds.

## Validation

```
yarn workspace @quereus/quereus test   # 11346 passing, 23 pending
yarn lint                               # clean (full fan-out)
yarn build && yarn typecheck            # clean (full fan-out)
```

Every other workspace run individually and passing: store 2028, isolation 483, bundle 14, sync 879, sync-client 118, sync-coordinator 141, plugin-loader 119, quoomb-cli 64, quoomb-web 68, sample-plugins 34, plugin-leveldb 89, plugin-indexeddb 179, shared-ui (no test files).

## Docs

- `docs/optimizer-fd.md` § Check-derived contributions — the rule, and why admission cannot be relied on.
- `docs/determinism.md` § The `nondeterministic_schema` option — enforced on every write, never a fact about stored rows.
- `docs/module-capabilities.md` § Constraint verification state — `checkTrusted`'s second leg, and `verified = 0` whatever the stored state.
- `docs/functions.md` — the `verified` column of `check_constraint_info`.
- `docs/sql-alter.md` § ADD CONSTRAINT — the scan is necessary but not sufficient for an optimizer fact (added in review).
