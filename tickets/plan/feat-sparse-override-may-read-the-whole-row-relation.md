description: A lens override that maps only some logical columns by hand is refused when the module behind the basis describes its table's storage as a set of per-column pieces and the override reads that table by name, though reading the whole table is exactly what a full override already does; let such an override deploy and fill in the columns it leaves out from that table.
prereq: bug-decomposition-write-skips-whole-row-table-checks
files:
  - packages/quereus/src/schema/lens-compiler.ts  # per-table compile loop, override branch (~:131-146): detect an override that reads only the whole-row relation; collectOverrideSources (~:1580); validateOverrideAdvertisementConflict (~:2099); the slot literal (~:183)
  - packages/quereus/test/lens-advertisement.spec.ts  # the `admod` test module and the re-anchor conflict test (~:330-354) — the new test sits beside it
  - docs/lens-default-mapper.md  # § Override composition with an advertisement; § The whole-row relation (added by the prerequisite)
tradeoffs: Only a module that keeps a whole-row table beside its advertised per-column pieces benefits (Lamina is the one known), and the developer can already get the same result by covering every column in the override.
----

# A sparse override may read the relation a decomposition presents whole

Filed from the lamina board (lamina ticket `feat-sparse-lens-override-names-a-lamina-basis-table`, plan stage, 2026-12-07). Lamina's side is parked in its `blocked/` until a release carries this.

Terms:

- **Sparse override** — a `declare lens … { view T as select … }` body that covers only some logical columns; the compiler fills the rest ("gap-fill"). A **full override** covers every logical column.
- **Advertisement** — the `MappingAdvertisement` a module returns from `getMappingAdvertisements`; a `primary-storage` one describes a logical table as an anchor relation plus member relations joined on a shared key.
- **Whole-row relation** — a basis table that presents the decomposition's rows whole: reading it returns the rows the anchor ⋈ members join returns, and writing it maintains every member. Lamina keeps one per basis table: `store.t` is a Lamina table, and its per-column members `t__col_<column>` are `(rowId, value)` relations over the same cells.

## What happens

Lamina advertises every basis table as its per-column decomposition, with `logicalTable` equal to the basis table's name. A logical table of the same name over that basis therefore resolves the advertisement. Then:

```sql
declare schema ai7b { table T (id integer primary key, name text not null, code text not null) }
apply schema ai7b;
declare logical schema ai7x { table T (id integer primary key, name text not null, grp text not null, shout text null) }
declare lens for ai7x over ai7b {
	view T as select id, upper(code) as grp
		with inverse (code = lower(new.grp)),
		upper(name) as shout
	from ai7b.T
}
apply schema ai7x;
```

is refused by `validateOverrideAdvertisementConflict`:

```
lens: override for logical table 'ai7x.T' references basis relation 'ai7b.T', which is not part of the advertised decomposition (anchor 'T__col_id', members: 'T__col_id', 'T__col_code', 'T__col_name'); a partial override may not re-anchor or change the shared key — …
```

Verified 2026-12-07 through Lamina, `@quereus/quereus` 6.0.0. The same file (`test/logic/55.5-lens-authored-inverse.sqllogic`, scenario 7) passes on the memory module, which advertises nothing. Adding `name` to the projection (a full override) deploys over Lamina today, and reads, updates, inserts and deletes through `ai7x.T` round-trip to `ai7b.T` (checked the same day, scratch test, deleted).

## Why the rule does not fit this case

The rule (docs/lens-default-mapper.md § Override composition with an advertisement) stops a sparse override from silently moving the lens off the advertised storage: gap-fill from an advertisement joins members on the shared key, and a FROM over some other relation has no such key. A FROM over the whole-row relation is not that. It already carries every column, so gap-fill by name-match from it is complete, and reading or writing it is reading or writing the decomposition's own rows. A full override over it already deploys and bypasses the advertisement; the sparse form differs only in which columns the developer typed.

The engine cannot tell the whole-row relation from an unrelated table today. Matching by name (a basis table named like `advertisement.logicalTable`) is not enough: a generic module may hold an unrelated table of that name beside tag-declared members — `lens-advertisement.spec.ts`'s tag-builder test does exactly that, with `T` beside `T_core` / `T_ext` — and accepting a sparse override over it would move the lens off the decomposition with no error, which is what the rule forbids.

## Expected

A `primary-storage` advertisement may name its whole-row relation. A sparse override whose every introspectable FROM source (`collectOverrideSources`) is that relation, with at least one such source, compiles as an override over a table that has no advertisement:

- no `validateOverrideAdvertisementConflict` check;
- gap-fill by name-match from the FROM (`gapFillRef`), not from the advertisement's member mapping — `compileOverrideBody` gets no advertisement for this table;
- the slot stores no primary advertisement and its provenance gets no advertisement annotation — the same slot shape the prerequisite gives a table whose default lens addresses the whole-row relation. `auxiliaryAccess` is kept. Writes take the override path. (A full override's slot does keep the advertisement today, and that is a bug: every write-side reader takes `slot.advertisement` to mean the body is the member join, so the table's logical rules are dropped — `bug-override-on-advertised-table-drops-logical-rules`. This ticket must not copy it.)

Everything else is unchanged: a sparse override naming any other relation, or mixing the whole-row relation with members or other tables, is refused as today; an advertisement that names no whole-row relation (every tag-derived one) behaves as today.

## Design

- **Field.** `StorageShape.rowRelation`, added by the prerequisite `bug-decomposition-write-skips-whole-row-table-checks` together with its validation (it resolves to an ordinary writable table, is not a member, and has every mapped logical column by name; under an override only the check that every logical column exists on it is skipped). This ticket adds no field and no validation. No `quereus.lens.decomp.*` tag sets it.
- **Compiler.** In the per-table loop, before `compileOverrideBody`, decide once whether the override reads only the whole-row relation (compare each source's lowercased `schema.table` with the field, resolving an empty `schema` to the basis schema as `validateOverrideAdvertisementConflict` does for members). If so, treat the table as having no primary advertisement for the rest of the iteration: pass `undefined` to `compileOverrideBody`, skip the conflict check and `annotateProvenanceWithAdvertisement`, and store no `advertisement` on the slot (keep `auxiliaryAccess`). Otherwise today's code runs unchanged.
- **Rejected:** rewriting a FROM over the whole-row relation onto the decomposition (anchor ⋈ members) and gap-filling from the members. It keeps the per-column read/write path but means substituting a relation reference inside an authored body, aliases and self-joins included, for no difference a user sees.
- **Rejected:** matching the whole-row relation by name (see above).

## Edge cases & interactions

- **Self-join of the whole-row relation** (`from store.t a join store.t b on …`): every source is the whole-row relation, so the override bypasses; gap-fill takes the first source qualified by its alias, as `gapFillRef` does with no advertisement. By inspection.
- **Whole-row relation plus a member** (`from store.t join store.t__col_v …`): not every source is the whole-row relation, so the conflict check runs and refuses, as today. By inspection.
- **Opaque sources** (a subquery or table function in FROM beside the whole-row relation): ignored by the source comparison, as the conflict check ignores them today. By inspection.
- **CTE shadowing the relation's name**: `collectOverrideSources` already excludes CTE names, so a CTE named like the whole-row relation contributes no source; with no other source the bypass does not apply (needs at least one source). By inspection.
- **Uncovered column the whole-row relation lacks**: `gapFillError`, as for any name-match gap-fill. By inspection.
- **Provenance**: no `advertisedBy` is set, so `quereus_effective_lens` reports `advertised_member` and `advertisement_anchor` as NULL, as it does for the prerequisite's default lens over the relation. By inspection.
- **Existence-anchor inclusion dependencies**: injected only for the synthesized decomposition body (`fromDecomposition`), so none for this body — same as a full override.
- **Interaction with the prerequisite**: without an override, a table whose advertisement names a whole-row relation is already read and written through that relation, so this ticket matters only when an override is present. The override's writes are ordinary DML on the relation, so the relation's own rules fire.
- **Logical rules of the table**: enforced, because the slot stores no advertisement (see Expected). The test pins one.

## Test

One case in `test/lens-advertisement.spec.ts`, beside the re-anchor conflict test, using its `admod` module: basis `T (id, a, b)` plus member relations, the advertisement naming `main.T` as the whole-row relation; logical `x.T (id, a, b)`; `declare lens for x over main { view T as select id, a from main.T }`; `apply schema x` succeeds, `select * from x.T` returns the row inserted into `main.T`, and `quereus_effective_lens('x', 'T')` reports `b` with source `default`. The existing conflict test (`Other`, not the whole-row relation) still refuses — that is the other branch. Also declare `constraint lb check (b < 1000)` on the logical table and assert `insert into x.T (id, a, b) values (2, 1, 5000)` fails with `/CHECK constraint failed: lens:lb/` (a gap-filled column's logical rule is enforced).

## Docs

`docs/lens-default-mapper.md` § Override composition with an advertisement: add that a sparse override reading only the advertisement's whole-row relation is not a re-anchor — it compiles as an override over an un-advertised table, gap-filling by name-match. § The whole-row relation (added by the prerequisite): mention this use of the field.

## TODO

- In `lens-compiler.ts`'s per-table loop, detect an override that reads only the whole-row relation; for it skip the conflict check and the provenance annotation, pass no advertisement to `compileOverrideBody`, and store none on the slot.
- Add the test above.
- Update `docs/lens-default-mapper.md` as above.
