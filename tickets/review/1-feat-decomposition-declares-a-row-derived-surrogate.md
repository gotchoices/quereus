description: A storage module can now state that the hidden row number it files a split table's rows under is computed from the row's own data, rather than handed out once when the row is created. Nothing about writes changes yet — this records the fact and refuses it when it does not make sense.
architecture: docs/lens-default-mapper.md#the-module-mapping-advertisement
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # SharedKey.derivation (~177)
  - packages/quereus/src/schema/lens-compiler.ts  # validateKeyDerivation + validateRowDerivedDefault + findMutationOrdinalCall (~2200-2335); call site ~2048
  - packages/quereus/src/schema/mapping-advertisement-tags.ts  # keyderivation facet
  - packages/quereus/src/schema/reserved-tags.ts  # DECOMP_KEYDERIVATION_VALUES (~45), registry entry (~387), suggestion string (~685)
  - packages/quereus/src/planner/mutation/write-row-columns.ts  # NEW — the lifted collector
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # collector removed, imported instead (line 51)
  - packages/quereus/src/planner/analysis/check-extraction.ts  # findRejectedFunctionCall now exported
  - packages/quereus/test/lens-advertisement.spec.ts  # the deploy-validation arms
  - packages/quereus/test/schema/reserved-tags.spec.ts  # enum-member + registry-count arms
  - docs/lens-default-mapper.md  # The module mapping advertisement
difficulty: medium
----
The declaration half of `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate` landed. On its own it changes **no write behaviour**: a decomposition that declares a row-derived surrogate still updates in place exactly as today. What it adds is a fact a module can state, a tag form for it, and a deploy-time gate that refuses the fact when it cannot mean anything.

## What a reviewer is looking at

`SharedKey.derivation?: 'insert-time' | 'row-derived'` (absent ⇒ `insert-time` ⇒ today's rule). Tag form `quereus.lens.decomp.keyderivation.<id>` on the anchor's basis table, closed value set in the reserved-tag registry. `validateKeyDerivation` in `schema/lens-compiler.ts` refuses a `'row-derived'` claim unless every condition holds; each arm pushes its own sited message onto the aggregated `errors` list, so a malformed claim aborts the deploy atomically before any catalog mutation.

The `writeRowColumns` / `collectWriteRowColumns` / `collectQueryWriteRowColumns` / `collectFromWriteRowColumns` walk moved out of `planner/building/view-mutation-builder.ts` into a new `planner/mutation/write-row-columns.ts`, verbatim except for `export` on the entry point and a reworded docblock (below). It now has two consumers (the constraint-gating fallback it already served, and this validator) and will have a third in the write-path ticket.

## How to exercise it

The fixture the tests use is the Lamina-shaped one — logical `E` stored as anchor `E_core` plus mandatory member `E_ext`, stitched by surrogate `sid` / `e_sid`, with the anchor key's default looking its value up from a parent table by a column of the logical row:

```sql
create table P (rowId integer primary key, value integer) using admod;
create table E_core (sid integer primary key default (select h.rowId from P h where h.value = new.user_id), user_id integer, note text) using admod;
create table E_ext (e_sid integer primary key, extra text) using admod;
declare logical schema x { table E { user_id integer primary key, note text, extra text } };
apply schema x;
```

With `derivation: 'row-derived'` on that advertisement's shared key, `apply schema x` succeeds and the slot carries the fact; writes behave identically to an `insert-time` declaration. The tag path is the same thing spelled on a basis table — `"quereus.lens.decomp.keyderivation.d1" = 'row-derived'` beside the existing `keykind` tag — and goes through `buildAdvertisementsFromTags` onto the same field.

Each refusal has a distinct message, which is the surface most worth reading critically:

| Declared alongside `row-derived` | Refused because |
| --- | --- |
| `kind: 'logical-tuple'` | the supplied logical PK derives nothing |
| a 2-column shared key (arities agreeing) | the move has no composite form |
| a well-formed `rowRelation` | such a lens is ordinary DML on that relation and never fans out |
| `default (coalesce((select max(sid) from E_core), 0) + mutation_ordinal())` | reads no logical column — it is the documented allocator, i.e. `insert-time` |
| `… where h.value = new.nonexistent` | `nonexistent` is no column of logical table `E`, so the write path could never project it |
| `(select …) + random()` | a non-deterministic key lands somewhere different on every update |
| `(select …) + mutation_ordinal()` | allocates per inserted row, and throws outside insert-default / mutation-context evaluation |

The determinism and `mutation_ordinal()` arms run **whatever `nondeterministic_schema` says** — they are properties of the declaration, not of a statement — and the test sets that pragma on the `random()` arm precisely so `create table`'s own gate is out of the way and the deploy gate is what refuses.

## Tests added

| Test | What it verifies |
| --- | --- |
| `test/lens-advertisement.spec.ts` — "a row-derived surrogate declaration is validated at deploy time" | the seven refusal arms above, plus two accept arms: a well-formed `row-derived` declaration deploys, and an explicit `insert-time` behaves exactly as absent |
| `test/schema/reserved-tags.spec.ts` — "accepts every enum member" (2 lines added) | `keyderivation.<id>` matches its own registry spec and not `key.<id>`, whose csv-of-identifiers schema would reject a hyphenated value — the one non-obvious thing about adding a key whose literal prefix extends an existing one |
| `test/schema/reserved-tags.spec.ts` — "seeds all documented keys" | count updated 20 → 21 and the new template asserted present (pre-existing arm, adjusted) |

Nothing else here is tested on purpose: threading an optional field through the advertisement type and the tag accumulator is glue, and the engine refuses an out-of-set enum value through the same registry path the existing `role` / `presence` arms already pin — a third rejection `it` would exercise no new branch.

## Deviations from the implement ticket — read these

- **The determinism check could not use `containsNonDeterministicCall`.** That function returns `true` for *any* embedded subquery, and the canonical row-derived default *is* a lookup subquery, so following the ticket literally would have refused every well-formed declaration — the feature would have been dead on arrival. Instead `check-extraction.ts`'s private `callsRejectedFunction` (documented as "the function-only half of `containsNonDeterministicCall`") gained a public sibling `findRejectedFunctionCall`, which returns the offending call rather than a boolean so the message can name the function; `callsRejectedFunction` is now one line over it, so there is still one walk. Worth a reviewer's eye: is `schema/lens-compiler.ts` importing from `planner/analysis/` acceptable, next to its existing `planner/mutation/` and `planner/building/` imports?
- **The nested-write arm uses `findNestedWrite`, not `rejectCreateTableBodyWrites`.** The latter takes an `AST.CreateTableStmt`, not a column default, and throws instead of aggregating. More importantly the arm is a **backstop, not a live gate**: `SchemaManager.createTable` already refuses a nested write in any DEFAULT unconditionally, so a user-authored basis table can never carry one. The reachable gap is `createBackingTable`, which registers a module-supplied `TableSchema` with no such gate. That is why **this arm has no test** — it is not reachable from SQL. A reviewer who disagrees that the backstop earns its lines has a fair case for deleting it.
- **Arm order puts the "reads the row" checks first**, following the ticket's bullet order. The consequence is deliberate: the mistake a module author actually makes — declaring the documented allocator as row-derived — gets the message that names that mistake ("reads no logical column … is 'insert-time', not 'row-derived'") rather than the narrower "calls mutation_ordinal()".
- **The lifted docblock is reworded, not verbatim.** Its old paragraph opened "This walk is now only a fallback, reached by `constraintsForOp`", which is false of a shared module with several consumers. The under-collection caveat the ticket asked to keep is kept, now attributed to the consumer it constrains, plus a sentence saying why it does not bite here (a row-derived default's refs are `new.`-qualified or top-level bare, both of which the walk collects).
- **`mutation_ordinal()` detection** is spelled as a determinism probe rejecting exactly that one name (`findMutationOrdinalCall`), so it reuses the same walk — window calls skipped, subqueries descended into — rather than hand-rolling a second traversal.

## Tripwires and accepted tradeoffs recorded (not filed as tickets)

- **Accepted tradeoff `NOTE:`** at the `rowRelation` arm: a dead write-path declaration is *refused* rather than accepted and documented as inert, because deploy is the one moment someone is looking at it. Revisit condition stated: a module needing both set for unrelated reasons.
- **`NOTE:`** at the same site: an *override* on the logical table makes the claim equally inert and is deliberately **not** refused, because an override may be added or dropped after deploy while the advertisement is validated once — so the claim's legality would otherwise depend on a separate declaration's lifetime.
- **Tripwire `NOTE:`** at the determinism arm: determinism is judged as of deploy, and a UDF the default calls could be re-registered as non-deterministic afterwards. That class is already tracked generally by `bug-function-reregistration-leaves-stale-optimizer-facts`.

## Verified by inspection, no arm

- **`derivation` on an `auxiliary-access` advertisement** is neither validated nor used, exactly as `rowRelation` is — `validatePrimaryAdvertisement` is the only validator, and the field's docblock says so.
- **A singleton (`primary key ()`) anchor** is always `logical-tuple` in this tree, so the `kind === 'surrogate'` arm already refuses a row-derived claim on one.
- **Case folding** — `writeRowColumns` lowercases every name it collects and `TableSchema.columnIndexMap` is keyed lowercase (`buildColumnIndexMap`), so a mixed-case logical column read as `new."userId"` matches. The test fixture uses a lowercase name, so this is reasoning rather than coverage.
- **The tag path end to end** was checked with a throwaway spec (since deleted): `keyderivation.d1 = 'row-derived'` on the existing allocator-shaped tag fixture is refused with the allocator message, and `= 'insert-time'` lands on `sharedKey.derivation`. There is no committed test for that plumbing.

## Validation run

`yarn workspace @quereus/quereus run typecheck` clean, `run lint` clean, `run test` green (11429 passing, 23 pending, 0 failing) — the one failure the change first produced was the `RESERVED_TAGS` count assertion, now updated. The wider `yarn test` fan-out was also green on every leg that completed. No pre-existing failures surfaced.
