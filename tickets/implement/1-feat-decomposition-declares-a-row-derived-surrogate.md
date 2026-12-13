description: A storage module can now state that the hidden row number it files a split table's rows under is computed from the row's own data, rather than handed out once when the row is created. Nothing about writes changes yet — this records the fact and refuses it when it does not make sense.
architecture: docs/lens-default-mapper.md#the-module-mapping-advertisement
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # SharedKey (~158) — the new `derivation` facet
  - packages/quereus/src/schema/lens-compiler.ts  # validatePrimaryAdvertisement (~1944); the surrogate-needs-a-DEFAULT arm (~2019) is where the new arms go
  - packages/quereus/src/schema/mapping-advertisement-tags.ts  # buildAdvertisementsFromTags; the `keykind` facet (~36) is the sibling to copy
  - packages/quereus/src/schema/reserved-tags.ts  # the decomp tag table (~340), the closed value sets (~72), the recognized-keys suggestion (~679)
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # writeRowColumns / collectWriteRowColumns (~1851-1935) — lift to a shared module
  - packages/quereus/src/planner/analysis/check-extraction.ts  # containsNonDeterministicCall
  - packages/quereus/src/planner/building/reject-stored-body-writes.ts  # rejectCreateTableBodyWrites, already imported by lens-compiler.ts
  - packages/quereus/test/lens-advertisement.spec.ts  # deploy-validation arms
  - docs/lens-default-mapper.md  # The module mapping advertisement
difficulty: medium
----
This is the declaration half of `feat-decomposition-update-moves-a-row-to-a-rederived-surrogate`, split off so the write-path change lands on a fact that is already recorded and validated. On its own it changes no write behaviour: a decomposition that declares a row-derived surrogate still updates in place exactly as today.

## Why the fact has to be declared at all

A decomposition's surrogate shared key takes its value from the anchor key column's declared `default`, evaluated once per produced row at the INSERT envelope. Two very different declarations look identical from the engine's side, and both legitimately read a supplied logical column:

- **row-derived** — the key *is* a function of the row's data. The canonical case is an extension table whose primary key is a foreign key to one parent: `default (select h."rowId" from users__col_id h where h."value" = new."user_id")`. The module relies on "a row at a parent's hidden id extends that parent", so changing `user_id` ought to move the row.
- **allocated** — the key is freshly minted and merely *seeds* off the row. The documented recipe is exactly this shape: `default (coalesce((select max(rid) from anchor), 0) + mutation_ordinal())`, and `default (coalesce((select max(rid) from anchor), 0) + new.seq)` is a plain variant of it.

Re-deriving the second on UPDATE would allocate a brand-new key and relocate the row every time `seq` is assigned — a silent regression for a correct existing declaration. So "the default reads `new.<col>`" is **not** a sound trigger for re-derivation, and the trigger must be declared by the party that knows which of the two it wrote: the module that laid the storage out.

That is also the honest answer to the objection the parked ticket recorded ("it overloads `default`"). The overload is now opt-in and named, and `default` keeps meaning insert-time by itself; the advertisement says the *surrogate* is row-derived, which is a statement about storage, not a redefinition of `default`.

## The facet

`SharedKey` gains one optional field:

```ts
/**
 * Where a `surrogate` key's value comes from on a write that is not an insert.
 * Absent / `'insert-time'`: the anchor key column's `default` is an insert-time
 * value source only — a write through the lens that changes a column the default
 * reads lands in place and leaves the stored surrogate as it was (today's rule).
 * `'row-derived'`: the default is a function of the logical row, so a write
 * through the lens that changes a column it reads re-derives the key and moves
 * the row's member rows to it.
 */
readonly derivation?: 'insert-time' | 'row-derived';
```

Absent is today's behaviour, so every shipped advertisement is unaffected.

**Tag form.** Unlike `rowRelation`, this one gets a tag: `quereus.lens.decomp.keyderivation.<id>` = `insert-time | row-derived`, on the anchor's basis table, read by `buildAdvertisementsFromTags`. There is no reason a tag-declared decomposition cannot have a row-derived anchor default — the reason `rowRelation` has no tag form (a tag-declared decomposition has no second table presenting its rows whole) does not apply here. Closed value set in `reserved-tags.ts` beside the `keykind` one, plus the recognized-keys suggestion string.

## Deploy-time validation

All of it in `validatePrimaryAdvertisement`, beside the existing "surrogate but the anchor key column declares no DEFAULT" arm, so a malformed claim aborts the deploy atomically before any catalog mutation. `derivation: 'row-derived'` requires every one of:

- **`sharedKey.kind === 'surrogate'`.** A `logical-tuple` key is the supplied logical PK and derives nothing.
- **A single-column shared key** — `keyColumnsByRelation` holds exactly one column for every member. The composite shape is deferred everywhere else in the fan-out and the move has no composite form.
- **No `rowRelation`.** A decomposition that names a whole-row relation is written as ordinary DML on that relation and never reaches the fan-out, so the declaration would be dead. Refuse rather than accept silently. (The alternative — accept and document it as inert — was weighed and declined: a dead write-path declaration is a mistake worth naming at the one moment someone is looking. If a module ever needs to set both for unrelated reasons, that is the revisit condition.)
- **The anchor key column's `default` reads at least one logical column.** A default that reads nothing of the row is not row-derived, and re-deriving it would relocate rows for no reason. Collect the referenced names with the lifted `writeRowColumns` (below).
- **Every name it reads is a declared logical column of the logical table.** It need not be member-backed — the capture the write path builds projects it off the get body, which projects every logical column — but a name that is not a logical column at all can never be projected.
- **The default contains no non-deterministic call** (`containsNonDeterministicCall`, with `permissiveDeterminismProbe` as the decomposition write path already uses it) **and no `mutation_ordinal()`.** A non-deterministic row-derived key would move the row somewhere different on every update; `mutation_ordinal()` is only valid during insert-default / mutation-context evaluation and would throw when the re-derivation is evaluated outside one. This check is unconditional — it is a property of the declaration, not of a statement, so unlike the insert path's `validateDeterministicDefault` it is **not** skipped under `nondeterministic_schema`. Say so in the message.
- **No stored-body write in the default** — `rejectCreateTableBodyWrites`, which `lens-compiler.ts` already imports.

Each arm pushes its own precise message onto `errors`, naming the advertisement id, the anchor relation and the key column, in the style of the arms already there.

## The collector has to move

`writeRowColumns` / `collectWriteRowColumns` (`view-mutation-builder.ts` ~1851-1935) is the walk that collects `new.<col>` / `old.<col>` refs, descending into subqueries and keeping the correlated write-row refs there — which is exactly what the Lamina-shaped default needs (its `new."user_id"` sits inside the lookup subquery's `WHERE`). It is module-private today and gets a second and third consumer here and in the write-path ticket.

Lift it verbatim to `packages/quereus/src/planner/mutation/write-row-columns.ts` and import it from both sites. `schema/lens-compiler.ts` already imports from `planner/mutation/capture-correlation.js` and `planner/building/reject-stored-body-writes.js`, so the direction is established practice, not a new layering. Keep the docblock — including the paragraph about the walk under-collecting a bare write-row ref nested in a subquery, which is why `constraintsForOp` prefers supplied metadata over it. That caveat does not bite here: a row-derived default's refs are `new.`-qualified or top-level bare, both of which the walk collects.

## Edge cases & interactions

- **An `auxiliary-access` advertisement carrying `derivation`.** `rowRelation` on an auxiliary is "neither validated nor consulted"; follow the same rule — the field is only meaningful on the single `primary-storage` advertisement, and `validatePrimaryAdvertisement` is the only validator. Verified by inspection; no arm.
- **A tag value that is neither `insert-time` nor `row-derived`.** The closed value set in `reserved-tags.ts` rejects it at the tag-validation site, before the advertisement is built — the same path a `keykind` typo takes. One arm, with the other reserved-tag value-set arms.
- **`derivation: 'insert-time'` written explicitly.** Must be accepted and behave exactly as absent. One accept arm.
- **A singleton (`primary key ()`) anchor.** No key to derive; every singleton in the tree is `logical-tuple`, so the `kind === 'surrogate'` arm already refuses it. Verified by inspection.
- **An override on the logical table.** An override's writes never reach the member fan-out either, so a row-derived declaration is inert there too. Do **not** refuse that combination: an override may be added or dropped after deploy while the advertisement is validated once, so the legality of the advertisement would depend on a separate declaration's lifetime. Record it as a `NOTE:` at the `rowRelation` arm instead, since that is the asymmetry a reader will notice.
- **Determinism as of deploy.** A UDF the default calls could be re-registered as non-deterministic afterwards. That class is already tracked generally (`bug-function-reregistration-leaves-stale-optimizer-facts`); record it as a tripwire `NOTE:` at the determinism arm, not a ticket.

## Tests

`packages/quereus/test/lens-advertisement.spec.ts` — one `it` ("a row-derived surrogate declaration is validated at deploy time") with one arm per refusal plus the two accept arms (`row-derived` on a well-formed fixture, explicit `insert-time`). This is branching validation logic pinning named specification rules, which is the bar; threading a type field through is not, so nothing else here gets a test.

No new test asserts write behaviour — there is none to assert in this ticket.

## TODO

- Add `derivation?: 'insert-time' | 'row-derived'` to `SharedKey` with the docblock above.
- Lift `writeRowColumns` / `collectWriteRowColumns` / `collectQueryWriteRowColumns` / `collectFromWriteRowColumns` to `planner/mutation/write-row-columns.ts`; re-point `view-mutation-builder.ts` at it.
- Add the `quereus.lens.decomp.keyderivation.<id>` tag: closed value set + table entry + recognized-keys suggestion in `reserved-tags.ts`, and the facet read in `mapping-advertisement-tags.ts` (and its docblock tag list).
- Add the validation arms to `validatePrimaryAdvertisement`, each with its own message.
- Write the facet into `docs/lens-default-mapper.md` § The module mapping advertisement, beside the existing surrogate-vs-logical-tuple paragraph. Say plainly that the write-path behaviour it unlocks is the next ticket's and that today it changes nothing.
- Tests as above.
- `yarn workspace @quereus/quereus run test`, `lint`, `typecheck`.
