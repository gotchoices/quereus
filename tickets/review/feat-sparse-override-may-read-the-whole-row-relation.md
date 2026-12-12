description: A hand-written mapping that spells out only some columns of an application table used to be refused when the storage module described that table as stored in per-column pieces; it is now accepted when the mapping reads the one table the module itself says holds the same rows whole, and the columns it leaves out are filled in from that table.
architecture: docs/lens-default-mapper.md#override-composition-with-an-advertisement
files:
  - packages/quereus/src/schema/lens-compiler.ts  # validateOverrideAdvertisementConflict + new readsOnlyRowRelation; the call in deployLogicalSchema's override branch
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape.rowRelation doc comment
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # DeployOptions.lens; describe 'a sparse override over the relation'
  - docs/lens-default-mapper.md  # § The whole-row relation; § Override composition with an advertisement
----

# A sparse override may read the relation a decomposition presents whole

Implemented as the ticket's *Design* specified, with no deviations. Both prerequisites were already landed in the tree, in the shapes the ticket described (`StorageShape.rowRelation`, `validateRowRelation`, `LensSlot.decomposition`), so no re-derivation was needed.

## What changed

- `validateOverrideAdvertisementConflict` (`lens-compiler.ts`) now takes `basis: { schema, schemaName }` and `db` in place of `basisSchemaName` and `schemaManager`, collects the override's FROM sources first, and returns before building the member set when `readsOnlyRowRelation` is true. Its one caller (the override branch of `deployLogicalSchema`'s compile loop) passes `basis, db`.
- New `readsOnlyRowRelation(sources, storage, basis, db)` beside it: resolves `storage.rowRelation` with `resolveBasisRelation` and compares `qualifiedTableName` of the resolved table against each source's resolved table — the same identity test `validateRowRelation` uses for "the whole-row relation is not a member". An unresolved reference answers false, so the ordinary refusal loop runs.
- Nothing else in the compile loop, `compileOverrideBody`, `annotateProvenanceWithAdvertisement` or the slot literal was touched. The slot of such an override is the full override's slot with `'default'` provenance on the gap-filled columns, as the ticket's *Expected* table says.
- Doc comments updated in three places: the function, the comment above its call, and `StorageShape.rowRelation` (one added paragraph).
- `docs/lens-default-mapper.md`: the "Unchanged by the field: an **override**" paragraph rewritten, the second bullet of § Override composition with an advertisement corrected on the gap-fill fallback order, and a fourth bullet added for the exception — all three edits as the ticket dictated, verbatim.

## Validation

- `yarn workspace @quereus/quereus test` — 11351 passing, 23 pending, no failures. No pre-existing failures surfaced.
- `yarn workspace @quereus/quereus lint` — clean (eslint + the test-file `tsc` pass).
- `yarn docs:check` — OK (the size-ratchet warnings it prints are pre-existing and about other files).
- The two new cases run green: confirmed by `--grep "sparse override over the relation"`.

## Tests added

`packages/quereus/test/lens-whole-row-relation.spec.ts`, new `describe('lens whole-row relation: a sparse override over the relation')`, plus a `lens?: string` option on that file's `DeployOptions`/`deploy` helper (the helper previously hard-coded an empty `declare lens` block).

| test | what it verifies |
| --- | --- |
| refuses a sparse override that joins the relation to a member | The one branch of the new condition no other test reaches: `rowRelation` set but not *every* introspectable source is it. An implementation testing "some source is the relation" passes everything else and fails this. |
| deploys a sparse override over the relation, gap-fills from it, and enforces the logical rule | The accepted case end to end — deploy succeeds; `quereus_effective_lens` reports `id`/`v` as `override` and `w` as `default`; `select … from app.t` returns the gap-filled `w`; and a logical CHECK over the gap-filled column refuses an insert through the lens (the assertion that depends on the second prerequisite's reader changes reaching this slot). |

No test for a self-join of the relation, an opaque source beside it, or the wrapped-module path: the ticket's *Edge cases* research observed each, and none exercises a branch the two cases above leave unverified (the wrapper's forwarding of the field is already covered by `packages/quereus-isolation/test/lens-whole-row-relation.spec.ts`, and this change is a compile-time decision no module takes part in).

## Known gaps / things to look at

- **The last assertion passes**, so the second prerequisite's attribution fix does reach an override slot — the ticket's fallback instruction ("report that in the handoff") does not apply.
- **`surrogateMemberKeys` on a surrogate-keyed advertisement was not exercised.** The ticket reasoned by inspection that a slot without `decomposition` records only the surrogate members its body reads (none, here) once the second prerequisite's `deriveSurrogateMemberKeys` change landed. `WholeRowMemberModule` has no surrogate key, so this implementation ran no such case. Worth a reviewer's read of the landed `deriveSurrogateMemberKeys` against a sparse-override slot.
- **The gap-fill path for this case is `gapFillRef`'s name-match, not the advertisement's per-column mapping.** `resolveAdvertisedColumn` returns `unreachable`/`none` because no source is a member, and both fall through. That is the intended behaviour and the reason the second doc bullet needed correcting, but it means the new case relies on a fallback that was previously documented as an error path — worth confirming the corrected wording reads right.
- No tripwires parked; no `NOTE:` comments added.
