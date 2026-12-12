description: A hand-written mapping that spells out only some columns of an application table used to be refused when the storage module described that table as stored in per-column pieces; it is now accepted when the mapping reads the one table the module itself says holds the same rows whole, and the columns it leaves out are filled in from that table.
architecture: docs/lens-default-mapper.md#override-composition-with-an-advertisement
files:
  - packages/quereus/src/schema/lens-compiler.ts  # validateOverrideAdvertisementConflict + readsOnlyRowRelation; sourceRelKey; the call in deployLogicalSchema's override branch
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape.rowRelation doc comment
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # file header; DeployOptions.lens; describe 'a sparse override over the relation'
  - docs/lens-default-mapper.md  # § The whole-row relation; § Override composition with an advertisement
----

# A sparse override may read the relation a decomposition presents whole

Landed in `ticket(implement): feat-sparse-override-may-read-the-whole-row-relation`, reviewed and completed here.

## What the capability is

When a `primary-storage` mapping advertisement names a whole-row relation (`StorageShape.rowRelation` — the basis table that holds the decomposition's rows whole, one column per logical column), a `view T as select …` override that covers only some of the logical table's columns and whose `FROM` tables are all that relation now deploys. Its uncovered columns are filled by name from the relation, and it is compiled, read, written and proved exactly as the full override over the same relation is — the only difference being `source: 'default'` provenance on the columns the author left out.

Before this, such an override was refused as a re-anchor, on the rule that a sparse override may not move the lens off the advertised storage. That rule still holds for every other `FROM`: joining the relation to a member or to any other table is refused, as is a sparse override over any other relation, and an advertisement that names no whole-row relation (every tag-derived one) has no exception at all — a basis table that merely shares the logical table's name may be unrelated to the members.

## The shape of the change

One early return, in the function that defines what a re-anchor is. `validateOverrideAdvertisementConflict` collects the override's introspectable `FROM` sources first and returns before building the member set when `readsOnlyRowRelation` answers true: the advertisement names a whole-row relation, it resolves, and every source is it. Identity is the one `validateRowRelation` already uses for "the whole-row relation is not a member" — resolve the reference with `resolveBasisRelation` and compare the two resolved tables' lowercased `schema.table`. The function took `basis` and `db` in place of `basisSchemaName` and `schemaManager` so it can resolve the reference; its one caller, the override branch of `deployLogicalSchema`'s compile loop, had both in scope.

Nothing else was touched. `compileOverrideBody` still receives the advertisement and still builds the body a name-match alone would give: no source is a member, so `resolveAdvertisedColumn` resolves no expression and each uncovered column falls through to the `FROM` name-match against the relation. The slot keeps the table's advertisement (so introspection still describes how the table is stored) and leaves `decomposition` unset (so every write-side and prover reader treats the body as the authored single-table body it is).

## Review findings

### Checked

- **The diff first, then the handoff.** Read `ticket(implement): feat-sparse-override-may-read-the-whole-row-relation` against the implement ticket's *Design*, *Expected* and *Edge cases*; the implementation matches it with no deviation.
- **The acceptance condition's precondition chain.** `validateRowRelation` runs from `validatePrimaryAdvertisement` whether or not the table has an override, and its failures abort the deploy before any body compiles. So when the new check runs, the relation has already been proved to resolve, to be an ordinary writable table, and not to be a member. The defensive `return false` on an unresolved reference is therefore unreachable, and correct where it is — it leaves the ordinary refusal loop to run.
- **An all-opaque `FROM`.** `sources.every(…)` is vacuously true on an empty list, so the new check early-returns where the refusal loop would have iterated nothing. The two are the same no-op; no behaviour change, and `compileOverrideBody` has already failed on such a body before the check is reached.
- **The gap-fill path actually taken.** In `compileOverrideBody` the `FROM` name-match (`gapFillRef`) is tried *before* the "backing member is absent from the override's FROM" error, so a column no member reaches is filled from the relation. That is what the corrected second bullet of § Override composition with an advertisement now says, and the correction was needed — the bullet described an error path the code only takes when the name-match also finds nothing.
- **A column the relation lacks.** `validateRowRelation` skips its per-logical-column check under an override, but still checks every column a member maps, so a gap-filled *mapped* column always exists on the relation. One that no member maps and the relation lacks fails in `compileOverrideBody` with the existing uncovered-column error. No unsound body is reachable.
- **Every reader of the slot.** `makeOwningRelationResolver`, `decompositionStorage`, `collectLensRowLocalConstraints` and the existence-anchor IND gate key on `slot.decomposition`, which this branch leaves unset; the only `slot.advertisement` readers left are `quereus_effective_lens` and `deriveSurrogateMemberKeys`.
- **The handoff's one open question, resolved by reading.** `deriveSurrogateMemberKeys` on a surrogate-keyed advertisement: with `decomposition` unset it intersects the advertised members against `bodyTableSourceKeys(slot.compiledBody)`, which for this body is the relation alone, so no member is recorded and the result is `undefined`. That is what the implement ticket predicted by inspection, and it makes the sparse override's deployment snapshot identical to the full override's over the same relation. No new risk, nothing to test.
- **`*` projections.** `select *` and `select r.*` cover every column the relation has, so `provenance.some(p => p.source === 'default')` is false and the conflict check never runs — unchanged by this ticket, including for a star over a relation joined to a member.
- **The refusal loop with no whole-row relation** stays covered by `packages/quereus/test/lens-advertisement.spec.ts:355`, which the signature change passes through.
- **Docs.** All three `docs/lens-default-mapper.md` edits are present, in the stated order, and read correctly in place. `docs/lens.md` genuinely needs nothing: its `advertised_member` / `advertisement_anchor` rows already describe an override, and the sentence about both columns being NULL is explicitly about a table with no override. No other doc mentions the re-anchor rule in a way this change dates.
- **The two new tests were reviewed as code, not taken as a floor.** Both discriminate: case 1 (the relation joined to a member, refused) fails any implementation that asked "is *some* source the relation", and case 2 (deploy, gap-fill, introspection, logical CHECK on the gap-filled column) fails an unimplemented one. Neither restates the implementation nor verifies a mock. Nothing was cut, and nothing added — the remaining branches are either unreachable (see the precondition chain above) or covered elsewhere.
- **Validation.** `yarn workspace @quereus/quereus lint` clean (eslint + the test-file `tsc` pass); `yarn docs:check` OK; `yarn workspace @quereus/quereus test` 11351 passing, 23 pending, 0 failing; `yarn workspace @quereus/isolation test` 484 passing. No pre-existing failures surfaced.

### Found and fixed in this pass (minor)

- **A duplicated relation-identity formula.** `readsOnlyRowRelation` built a source's key with `qualifiedTableName(src.table)` while the refusal loop four lines below it used the existing `sourceRelKey(src)` — two spellings of the same string inside one function, which is the drift `basisRelKey`'s own doc comment exists to prevent. `sourceRelKey` now delegates to `qualifiedTableName`, so the formula lives in one place, and `readsOnlyRowRelation` compares through `sourceRelKey` like the loop it guards.
- **A stale test-file header.** The implement ticket's *Test* section asked for one sentence about the sparse override in `lens-whole-row-relation.spec.ts`'s header comment, which still described the file as being only about a table with no override. Added.
- **A stale measurement in `debt-oversized-source-files`.** That ticket recorded `lens-compiler.ts` at 2,327 lines; it is 2,358 (`wc -l`, 2026-12-11) after this change. Appended to its existing arm as evidence rather than filed again — the file-size class already has a ticket, and this is its Nth instance.

### Found and not fixed

Nothing. No defect survived the checks above, and no finding was declined.

### Tripwires parked

None, and not for want of looking. Every conditional concern in the area is already written down: the override slot keeping the advertisement — so `quereus_effective_lens` names a member the body does not read — is decided in the implement ticket's *Rejected* and stated in the last bullet of § Override composition with an advertisement, and `validateRowRelation` already carries the `NOTE:` about a relation column the lens never writes. This change itself is one early return in a compile-time validation with no scaling, allocation or cleanup dimension, so it offers nothing of the "fine now, becomes work if X happens" shape.

### Tickets filed

None. Nothing reached the filing bar: there is no latent defect to carry, and the one class-level concern the review met — the size of `lens-compiler.ts` — is already held by `debt-oversized-source-files`, which took this instance as evidence.
