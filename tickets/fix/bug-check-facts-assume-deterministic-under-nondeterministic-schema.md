description: When a database allows non-deterministic functions in table rules (the `nondeterministic_schema` option), the optimizer still reads facts out of a CHECK rule that calls one, as though the call returned the same value every time, so a rule like `a = b + random()` can make it believe `b` determines `a` and return wrong results.
files:
  - packages/quereus/src/planner/analysis/check-extraction.ts # `allDeterministic` passed to `extractCheckConstraints` by the cached extraction; its comment says schema validation rejects non-deterministic CHECK calls, which `nondeterministic_schema` turns off
  - packages/quereus/src/schema/manager.ts # CHECK validation skips the determinism refusal when `nondeterministic_schema` is set (`allowNonDeterministic`)
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts # same `allDeterministic` shortcut for hoisted assertions
  - packages/quereus/src/planner/analysis/assertion-classifier.ts # same shortcut
repro: static
severity: wrong-result
likelihood: contrived
tradeoffs: Only a database that opts into `nondeterministic_schema` and declares a CHECK whose fact-bearing shape (an equality or range) calls a non-deterministic function can hit it, and such a CHECK is odd to write; a maintainer may prefer to document the restriction over threading a real determinism predicate into a cached, schema-keyed extraction.
----

# CHECK-derived facts treat every call as deterministic, even when the schema allows non-deterministic ones

Filed from the lamina board (lamina ticket `constraint-trust-check-validator-and-record`, review stage).

**Probably fixed in 6.1.0 — check first.** This filing was written against an earlier release and reached this board only on 2026-12-09. In 6.1.0, `extractCheckConstraints` (`packages/quereus/src/planner/analysis/check-extraction.ts` ~l.108) skips a CHECK for which `containsNonDeterministicCall` finds a call the supplied `isDeterministic` predicate rejects. Run the reproduction below on 6.1.0; if no fact is drawn from the non-deterministic CHECK, close this ticket with that result.

`extractCheckConstraints` already takes an `isDeterministic` predicate and skips a CHECK that calls a function it rejects. The cached trusted extraction passes `() => true`, justified by a comment that schema validation refuses non-deterministic calls in a CHECK. That holds only while `nondeterministic_schema` is off: with it on, `SchemaManager`'s CHECK validation accepts the call (`allowNonDeterministic`), the CHECK is enforced per row with whatever value the call returned at write time, and the extraction then lifts facts from it as if the value were fixed.

Example (inferred from code, not run): under `nondeterministic_schema`, `create table t (id integer primary key, a real, b real, check (a = b + random()))`. Every stored row satisfied the CHECK when written, each with its own `random()` value, so two rows with the same `b` can hold different `a`. The equality shape lifts a functional dependency `b → a`, which is false over the stored rows; any rewrite that relies on it (distinct or grouping simplification, key inference) can return wrong rows. What would confirm it: a query whose plan or result changes with that dependency, run with and without the CHECK.

Expected: a CHECK (and a hoisted assertion) that calls a function not registered `DETERMINISTIC` contributes no fact, whatever the database option. Lamina works around this on its side by never re-verifying such a CHECK and never carrying its verified state across a reopen, but a table created fresh still reports it verified for that session (lamina `docs/architecture.md` §12, *Which CHECKs a pass checks*).
