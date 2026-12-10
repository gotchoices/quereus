description: Replacing a registered function with a new one under the same name, where one is deterministic and the other is not, is not noticed by the query planner's stored conclusions about tables whose rules call that function, so the planner can keep relying on a rule that no longer describes the stored rows and return wrong results.
prereq: bug-check-facts-assume-deterministic-under-nondeterministic-schema
files:
  - packages/quereus/src/schema/schema.ts  # `addFunction` (l.213-217): replaces an existing registration with the same name and argument count silently
  - packages/quereus/src/core/database.ts  # `createScalarFunction` (l.1825-1854), `createAggregateFunction`, `registerFunction` (l.1906-1937): all reach `addFunction`; no schema-change event is emitted
  - packages/quereus/src/planner/analysis/check-extraction.ts  # CHECK-fact cache, `WeakMap<TableSchema, CheckExtraction>` (l.42)
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts  # hoisted-assertion cache, invalidated only by `assertion_*` events (l.72-80)
  - packages/quereus/src/planner/analysis/partial-unique-extraction.ts  # partial-UNIQUE cache (l.72)
  - packages/quereus/src/schema/derivation.ts  # `TableDerivation.bodyFunctions` (l.88-100): the existing answer to the same problem for materialized views
  - packages/quereus/src/planner/analysis/query-rewrite-matcher.ts  # the identity gate that reads `bodyFunctions` (l.246-258)
repro: static
severity: wrong-result
likelihood: contrived
tradeoffs: It only happens when an application replaces a function's registration with one of a different determinism while a table rule that calls the function already exists, which is rare, and either fix (refusing such a replacement, or checking function identity in each cached analysis) adds rules or bookkeeping for that rare case.
----

# Replacing a function's registration is not seen by cached optimizer facts

## What is wrong

The planner caches the facts it draws from a table's CHECK constraints, from hoisted `create assertion` predicates and from partial UNIQUE indexes, keyed by the table's registered record. After `bug-check-facts-assume-deterministic-under-nondeterministic-schema`, whether a CHECK or assertion yields a fact depends on whether the functions it calls are registered deterministic. That answer is computed once per table record and cached.

A function is re-registered by calling `db.createScalarFunction` (or `createAggregateFunction`, `registerFunction`) again with the same name and argument count. `Schema.addFunction` (`schema/schema.ts` l.213-217) replaces the entry silently, and no schema-change event is emitted, so the table record does not change and every cache entry computed under the old registration stays in use.

Observed on current source (script below): the table record is the same object before and after the re-registration, and the cached fact "b determines a" is still in use after `f` became non-deterministic, so the grouped query merges two groups. On current source the CHECK-fact extraction treats every call as deterministic anyway (the prerequisite ticket), so this run does not by itself separate the two defects. What would confirm it: the same script run after the prerequisite lands. By reading: after the prerequisite lands, the entry cached while `f` was deterministic holds the fact, nothing replaces it because the table record is unchanged, and the same result follows.

```ts
db.createScalarFunction('f', { numArgs: 0, deterministic: true }, () => 0);
await db.exec('create table t (id integer primary key, a real, b real, check (a = b + f()))');
await db.exec('insert into t values (1, 1, 1), (2, 5, 5)');
// select b, a, count(*) as n from t group by b, a order by b, a
//   → [{b:1,a:1,n:1},{b:5,a:5,n:1}]   (the extraction is now cached: b determines a)
let counter = 0;
db.createScalarFunction('f', { numArgs: 0, deterministic: false }, () => ++counter);
await db.exec('pragma nondeterministic_schema = true');
counter = 0;
await db.exec('insert into t values (3, 2, 1)');   // a = 2, b = 1; f() returns 1, so the CHECK passes
// the table record is the same object as before the re-registration
// stored: (1, a=1, b=1), (2, a=5, b=5), (3, a=2, b=1)
// select b, a, count(*) as n from t group by b, a order by b, a
//   observed → [{b:1,a:1,n:2},{b:5,a:5,n:1}]
//   expected → [{b:1,a:1,n:1},{b:1,a:2,n:1},{b:5,a:5,n:1}]
```

The reverse direction (a function re-registered from non-deterministic to deterministic) only withholds a fact the planner could now use; it does not produce wrong results.

## Sites

- `Schema.addFunction` replaces a registration with no event and no check of what changed.
- Three caches are keyed by the table record and never consult the function registry again: the CHECK-fact cache (`check-extraction.ts` l.42), the hoisted-assertion cache (`assertion-hoist-cache.ts`, invalidated only by `assertion_added` / `assertion_removed` / `assertion_modified`, l.72-80) and the partial-UNIQUE cache (`partial-unique-extraction.ts` l.72). The partial-UNIQUE recogniser accepts no function call in an index predicate today, and `create index` refuses one, so that cache is listed for completeness.
- The materialized-view rewrite already handles the same problem: `TableDerivation.bodyFunctions` (`schema/derivation.ts` l.88-100) records the registered function objects a view body resolved to, and the rewrite declines when a name now resolves to a different object (`query-rewrite-matcher.ts` l.246-258).

## Expected behaviour

Replacing a function's registration is seen by every analysis that cached an answer about that function: after a replacement that changes whether the function is deterministic, no cached fact drawn under the old registration is used.

## Direction to weigh

- **A rule at the registration boundary.** `addFunction` refuses, or announces as a schema change, a replacement that changes the function's determinism while any table rule or assertion calls it. One site covers every cache, present and future; the cost is deciding what "calls it" means for rules that reach the function only through a view, and whether refusing breaks applications that re-register functions on startup.
- **Identity checks per cache**, the materialized-view approach: each cache entry records the function objects its answer depended on and is recomputed when one no longer resolves to the same object. No new rule for applications, but every cache that depends on the registry must remember to do it.
