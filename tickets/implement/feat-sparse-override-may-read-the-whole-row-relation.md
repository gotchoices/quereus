description: A hand-written mapping that spells out only some columns of an application table is refused when the storage module describes that table as stored in per-column pieces, even when the mapping reads the one table the module itself says holds the same rows whole; accept that case and fill in the columns the mapping leaves out from that table.
prereq: bug-decomposition-write-skips-whole-row-table-checks, bug-override-on-advertised-table-drops-logical-rules
architecture: docs/lens-default-mapper.md#override-composition-with-an-advertisement
files:
  - packages/quereus/src/schema/lens-compiler.ts  # validateOverrideAdvertisementConflict (~l.2243): the only behaviour change, plus its doc comment and its one call in the override branch of deployLogicalSchema's compile loop (~l.146); reuses resolveBasisRelation (~l.2194) and qualifiedTableName (~l.2189)
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape.rowRelation doc comment (~l.73-118): one added paragraph about overrides
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # DeployOptions (~l.38) and deploy (~l.59) gain a `lens` option; one new case
  - packages/quereus/test/util/whole-row-module.ts  # read only: WholeRowMemberModule, the test module whose advertisement sets rowRelation
  - docs/lens-default-mapper.md  # § The whole-row relation (the paragraph that begins "Unchanged by the field: an **override**"); § Override composition with an advertisement (second bullet, and a new bullet after the third)
difficulty: easy
----

# A sparse override may read the relation a decomposition presents whole

Filed from the lamina board (lamina ticket `feat-sparse-lens-override-names-a-lamina-basis-table`, plan stage, 2026-12-07). Lamina's side waits in its `blocked/` until a release carries this. Only a module that keeps a whole-row table beside its advertised per-column pieces benefits (Lamina is the one known), and a developer can already get the same result by covering every column in the override.

Line numbers are of the tree on 2026-12-11, with the first prerequisite implemented and its review still open. That review and the second prerequisite both edit `lens-compiler.ts`, so find each site by its symbol.

## Terms

- **Logical schema / lens** — `declare logical schema x { table T { … } }` declares an application-facing table with its own constraints (its logical rules). `declare lens for x over main { … }` maps it onto tables of the basis schema `main`. Reads and writes of `x.T` are lowered to reads and writes of basis tables.
- **Override; sparse and full** — a `view T as select …` inside the `declare lens` block. A full override's projection covers every logical column. A sparse override covers some, and the compiler fills in the rest (**gap-fill**).
- **Advertisement** — the `MappingAdvertisement` a module returns from `getMappingAdvertisements` (`packages/quereus/src/vtab/mapping-advertisement.ts`). A `primary-storage` one says a logical table is stored as an anchor relation plus **member** relations joined on a shared key (`StorageShape`).
- **Whole-row relation** — a basis table that holds the decomposition's rows whole, one column per logical column. A module names it in `StorageShape.rowRelation`, a `BasisRelationRef` (`{ schema, table }`; an empty `schema` means the basis schema). Lamina keeps one per basis table: `store.t` is a Lamina table, and its per-column members `t__col_<column>` are `(rowId, value)` relations over the same cells.
- **Introspectable FROM source** — a top-level FROM entry of the override (a table, or a table inside a join) that resolves to a basis table. `collectOverrideSources` (`lens-compiler.ts` ~l.1644) returns these. A subquery, a table function, a basis view and a reference to a CTE are **opaque** and are not returned.
- **Slot** — the `LensSlot` (`packages/quereus/src/schema/lens.ts`) the compiler registers per logical table: the compiled body, the authored override, per-column provenance, the table's advertisement.

## What happens

Lamina advertises every basis table as its per-column decomposition, with `logicalTable` equal to the basis table's name, so a logical table of the same name over that basis resolves the advertisement. Then the declarations of scenario 7 of `packages/quereus/test/logic/55.5-lens-authored-inverse.sqllogic` (written here on fewer lines):

```sql
declare schema ai7b { table T (id integer primary key, name text null, code text not null check (code in ('a', 'b'))) }
apply schema ai7b;
declare logical schema ai7x { table T (id integer primary key, name text null, grp text null check (grp in ('A', 'B')), shout text null) }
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

Reported 2026-12-07 through Lamina on `@quereus/quereus` 6.0.0; the same file passes on the memory module, which advertises nothing. Reproduced 2026-12-11 on this repository's source with the first prerequisite's test module (`WholeRowMemberModule`, see *Test*), which advertises `main.t` as the whole-row relation of members `t__col_id`, `t__col_v`, `t__col_w`: `view t as select id, v from main.t` is refused with the message above (`'main.t'`, anchor `'t__col_id'`), while the full override `view t as select id, v, w from main.t` deploys.

## Why the rule does not fit this case

The rule (`docs/lens-default-mapper.md` § Override composition with an advertisement) stops a sparse override from silently moving the lens off the advertised storage: gap-fill from an advertisement reads members joined on the shared key, and a FROM over some other relation has no such key. A FROM over the whole-row relation is not that case. The relation carries every mapped column under its logical name (validated by the first prerequisite), so gap-fill by name from it is complete, and reading or writing it is reading or writing the decomposition's own rows. A full override over it already deploys; the sparse form differs only in which columns the developer typed.

The engine must be told which table is the whole-row relation. Matching by name (a basis table named like `advertisement.logicalTable`) is not enough: a generic module may hold an unrelated table of that name beside tag-declared members — the tag-builder test in `packages/quereus/test/lens-advertisement.spec.ts` has `T` beside `T_core` / `T_ext` — and accepting a sparse override over it would move the lens off the decomposition with no error, which is what the rule forbids.

## What the two prerequisites leave behind

- **`bug-decomposition-write-skips-whole-row-table-checks`** adds `StorageShape.rowRelation` and validates it in `validateRowRelation` (~l.2132), which runs inside advertisement resolution and so before any body is compiled: the reference resolves (`resolveBasisRelation`), the table is an ordinary writable table, it is not a member (the resolved tables are compared with `qualifiedTableName`), and it has a column for every logical column a member maps. A fifth check (it has every column the logical table declares) is skipped when the table has an override. In the compile loop the field is read only when there is no override (`const rowRelation = override ? undefined : advertisement?.storage?.rowRelation`): the default lens is then the name-matched projection over the relation (`compileWholeRowBody`), and its slot stores no advertisement (the `slotAdvertisement` local is cleared). The override branch is untouched, which is why the refusal above still happens.
- **`bug-override-on-advertised-table-drops-logical-rules`** adds `LensSlot.decomposition`, set only when the compiled body is the synthesized member join, and moves every reader that plans a write or proves a slot from `slot.advertisement` to it. An override's slot keeps `advertisement` (the table's resolved advertisement, read by `quereus_effective_lens` and by compile-time gap-fill) and has `decomposition` undefined. That ticket fixed the defect in which an override reading a table outside the decomposition lost every logical rule of its table.

**If either prerequisite landed in a different shape** (a renamed field, the advertisement dropped from override slots after all, a renamed validation function), re-read the landed code and apply this intent: a sparse override whose FROM tables are all the whole-row relation is compiled, stored, read and written exactly as the full override over the same relation is, the only difference being `source: 'default'` on the columns it leaves out. The code change below is confined to the conflict check and does not depend on the slot's fields, so only the *Expected* table and the doc wording would need adjusting. If the last assertion of the test (the logical rule is enforced) fails with both prerequisites landed, the second prerequisite's fix does not reach this slot: report that in the handoff, and do not add a workaround in the compile loop.

## Expected

When a `primary-storage` advertisement names a whole-row relation, a sparse override whose every introspectable FROM source is that relation deploys. It is compiled, read and written exactly as the full override over the same relation is:

- `validateOverrideAdvertisementConflict` does not refuse it;
- each uncovered logical column is filled by name from the relation;
- reads and writes go to the relation through the authored body (the single-table override path, or the join path for a self-join), and the table's logical rules are enforced on those writes.

The slot of such an override, field by field (observed, see *How this was checked*):

| field | value |
| --- | --- |
| `override` | the authored select |
| `compiledBody` | the authored FROM and clauses, with the projection replaced by every logical column: covered ones as authored, the rest as references to the relation's same-named columns |
| `columnProvenance` | `source: 'override'` for a covered column, `'default'` for a gap-filled one; `advertisedBy` is the member whose mapping names the column, as on every override over an advertised table; `memberColumn` unset |
| `advertisement` | set: the table's resolved `primary-storage` advertisement |
| `decomposition` | undefined |
| `auxiliaryAccess` | set when the table has `auxiliary-access` advertisements, otherwise undefined |
| `injectedInds` | undefined |

This is the slot of the full override over the same relation with one difference, the `'default'` provenance of the gap-filled columns. It is not the slot the first prerequisite gives the default lens over the relation, which has no override and no advertisement. `quereus_effective_lens` therefore reports `advertised_member` and `advertisement_anchor` from the advertisement, as it does for any override, and `effective_sql` shows the relation.

Everything else is unchanged: a sparse override naming any other relation, or mixing the whole-row relation with a member or another table, is refused as today, and an advertisement that names no whole-row relation (every tag-derived one) behaves as today.

## Design

One change, in `validateOverrideAdvertisementConflict` (`lens-compiler.ts` ~l.2243). After it collects the override's sources and before it refuses a non-member source, it returns when the advertisement names a whole-row relation and every source is that relation:

```ts
function validateOverrideAdvertisementConflict(
	ad: MappingAdvertisement,
	override: AST.LensOverride,
	basis: { schema: Schema; schemaName: string },
	db: Database,
	logicalSchemaName: string,
	logicalName: string,
): void {
	const storage = ad.storage;
	if (!storage) return;
	const { sources } = collectOverrideSources(
		override.select.from, basis.schemaName, db.schemaManager, collectCteNames(override.select),
	);
	if (readsOnlyRowRelation(sources, storage, basis, db)) return;
	// … the member set and the refusal loop, as today, with `basis.schemaName` …
}

/** Whether every introspectable FROM source of an override is the advertisement's whole-row relation. */
function readsOnlyRowRelation(
	sources: ReadonlyArray<OverrideSource>,
	storage: StorageShape,
	basis: { schema: Schema; schemaName: string },
	db: Database,
): boolean {
	const rowTable = storage.rowRelation && resolveBasisRelation(db, storage.rowRelation, basis);
	if (!rowTable) return false;
	const rowKey = qualifiedTableName(rowTable);
	return sources.every(src => qualifiedTableName(src.table) === rowKey);
}
```

- **The comparison is the first prerequisite's.** `validateRowRelation` decides "the whole-row relation is not a member" by resolving the reference with `resolveBasisRelation` and comparing `qualifiedTableName` (lowercased `schema.table`) of two resolved tables. An override source already carries its resolved table (`OverrideSource.table`), so the same two functions answer "this source is the whole-row relation". No new key format and no new helper for building one.
- **Signature.** `resolveBasisRelation` needs the database and the basis `{ schema, schemaName }`, so the function takes `basis` and `db` in place of `basisSchemaName` and `schemaManager`, which are `basis.schemaName` and `db.schemaManager`. Its one caller, in the override branch of `deployLogicalSchema`'s compile loop (~l.146), has both in scope.
- **An unresolved reference refuses.** `validateRowRelation` has already resolved the reference before any body is compiled, so `rowTable` is always found. If it were not, `readsOnlyRowRelation` returns false and the refusal loop runs, which is the safe result.
- **No "at least one source" condition.** The check runs only for an override that has a gap-filled column, and `compileOverrideBody` can fill a column only from an introspectable source (a member present in the FROM, or a name-match against a FROM table), so `sources` is never empty here.
- **Nothing else changes, and nothing else needs to.** The decision stays inside the function that defines a re-anchor. The compile loop apart from the call's arguments, `compileOverrideBody`, `annotateProvenanceWithAdvertisement` and the slot literal are not edited. `compileOverrideBody` (~l.1372) still receives the advertisement, and the body it builds is the one a name-match alone would give: no source is a member (the relation is validated not to be one), so `resolveAdvertisedColumn` (~l.1163) never returns an expression — it returns `unreachable` for a column a member maps and `none` for any other — and both cases fall through to `gapFillRef` (~l.1762), which matches the column by name against the relation.
- **Comments.** Update the function's doc comment and the comment above its call in the compile loop ("a *sparse* override … must not re-anchor or reference relations outside the advertised decomposition") to state the exception. In `mapping-advertisement.ts`, add a paragraph to the `StorageShape.rowRelation` doc comment after the one headed "Consequence for the default lens": a `view T as ...` override that covers only some logical columns and whose FROM tables are all this relation is accepted, and its uncovered columns are read from the relation's same-named columns; without the field such an override is refused, because the engine cannot tell this table from an unrelated one; every other override composes with the advertisement as if the field were unset.

### Rejected

- **Compiling the override as if the table had no advertisement** (pass none to `compileOverrideBody`, skip the provenance annotation, clear `slotAdvertisement` as the first prerequisite's branch does) — the design of this ticket's plan-stage version. Its reason was that write-side readers took `slot.advertisement` to mean "the body is the member join" and dropped the logical rules; the second prerequisite removes that reading. What would remain is a third slot shape, an override slot without the advertisement its table resolved, so that the sparse and the full override over the same relation would differ in `quereus_effective_lens`, for a compiled body that is identical either way. The second prerequisite declined dropping the advertisement from override slots for the same introspection reason.
- **Rewriting a FROM over the whole-row relation onto the decomposition** (anchor ⋈ members) and gap-filling from the members. It keeps the per-column read and write path but means substituting a relation reference inside an authored body, aliases and self-joins included, for no difference a user sees.
- **Matching the whole-row relation by name** (see *Why the rule does not fit this case*).

## How this was checked

Research ran the cases below on 2026-12-11 with two changes applied in memory by a module-load hook, nothing written to the tree: this ticket's change as written above, and the second prerequisite's reader changes (`slot.decomposition` set for the synthesized member join and read by `decompositionStorage`, `makeOwningRelationResolver`, `collectLensRowLocalConstraints`, `memberSharedKeyColumnResolver` and `readsNotNullColumnOfOptionalMember`). "Observed" below means that run. Two fixtures were used. The first is the test's: the engine source with `WholeRowMemberModule`, whole table `main.t (id, v, w)` and members `t__col_id`, `t__col_v`, `t__col_w`. The second is the built engine with a memory-backed module returning a hand-written advertisement over three independent memory tables `T (id, a, b)`, `T_core (id, a)`, `T_b (id, b)` with `rowRelation` naming `T`; it was used where the case needs something the first module does not provide (an `auxiliary-access` advertisement, a surrogate shared key, the isolation wrapper). The second prerequisite's change to `deriveSurrogateMemberKeys` was not simulated.

## Edge cases & interactions

- **The relation alone** (`view t as select id, v from main.t`; also with a bare `from t`, and with the advertisement's reference spelled `{ schema: '', table: 'T' }`): deploys; `w` is `default`; `effective_sql` is `select id as id, v as v, w as w from main.t`. Observed; the test asserts it.
- **Self-join of the relation** (`from main.t p join main.t q on q.id = p.id`): every source is the relation, so it deploys; gap-fill takes the first source and qualifies by its alias (`p.w`), as `gapFillRef` does for any FROM with more than one table. Observed.
- **The relation joined to a member** (`from main.t r join main.t__col_w m on m.id = r.id`): refused, naming `main.t` as outside the decomposition. Observed; the test asserts it, because it is the one branch of the new condition that no existing test reaches (field set, not every source the relation).
- **The relation joined to another non-member table**, and **another table alone with the field set**: refused. Observed; same branch as the previous case.
- **An opaque source beside the relation** (`from main.t p join (select 1 as one) o on o.one = 1`): deploys, because the conflict check has always looked only at introspectable sources. Observed. A subquery in `where` is likewise not a FROM source; by inspection of `collectOverrideSources`, which walks only top-level `table` and `join` nodes.
- **A CTE named like the relation** (`with t as (…) select id, v from t`): the bare name is the CTE, so the FROM has no introspectable source and `compileOverrideBody` fails before the conflict check runs, with `leaves column 'w' to advertisement gap-fill, but its backing member 't__col_w' is absent from the override's FROM`. Observed before and after the change; unchanged.
- **An uncovered logical column the relation lacks**: possible only for a column no member maps, since validation guarantees the mapped ones. `compileOverrideBody` fails with the existing uncovered-column error (`leaves column 'z' uncovered and basis source(s) T have no column 'z' to gap-fill it from`). Observed before and after; unchanged.
- **A whole-row relation outside the basis schema**: the reference may name another schema, but an override's FROM may only name the declared basis (`validateOverrideBasisSources`), so no override can read such a relation and the new condition is never true for it. By inspection.
- **An advertisement that names no whole-row relation**: `storage.rowRelation` is undefined and the function runs as today; a sparse override over a same-named table is still refused. Observed with `WholeRowMemberModule.advertiseRowRelation = false`; the existing re-anchor conflict test in `lens-advertisement.spec.ts` (`Other`) covers the refusal loop.
- **An `auxiliary-access` advertisement's `rowRelation`**: not read. The conflict check receives only the table's `primary-storage` advertisement, and the first prerequisite neither validates nor uses the field on an auxiliary one. By inspection.
- **Logical rules.** With both prerequisites in, `insert into app.t (id, v, w) values (2, 1, 5000)` and `update app.t set w = 7000 where id = 3` fail with `CHECK constraint failed: lens:lw (NEW.w < 1000)`, the same as with a module that advertises nothing. With this ticket's change alone, both statements succeed and `main.t` holds `w = 5000`: the slot keeps the advertisement, and before the second prerequisite the rule is attributed to member `t__col_w`, which the statement does not write. That is why the second prerequisite is required. Observed in both configurations; the test asserts the insert.
- **Writes and the relation's own rules.** The override's writes are ordinary DML on the relation, so the relation's own CHECK and NOT NULL rules, defaults and dependent maintenance apply, as for the full override. Observed: insert, update and delete through `app.t` changed `main.t`, the module recorded no member read and no member write, and a relation CHECK (`v_pos check (v > 0)`) refused `insert into app.t (id, v) values (1, -1)`.
- **Introspection.** `quereus_effective_lens('app', 't')` reports `id` and `v` as `override` with `advertised_member` `t__col_id` and `t__col_v`, `w` as `default` with `advertised_member` `t__col_w`, and `advertisement_anchor` `t__col_id` on every row. Observed. This differs from the default lens over the same relation, whose slot has no advertisement and reports both columns NULL; the second prerequisite documents that for an override these two columns describe the table's advertisement, not what the body reads.
- **Existence-anchor inclusion dependencies**: computed only for the synthesized member join, so none. Observed (`injectedInds` undefined).
- **Auxiliary-access advertisements**: kept on the slot as for any override. Observed with one `auxiliary-access` advertisement beside the primary.
- **Deployment snapshot.** `relationBacking` holds the relation alone (`main.t`), as it does for the default lens and for the full override, so switching among the three between two applies adds no relation and lists nothing for backfill. Observed across default → sparse → full → default in one database. `surrogateMemberKeys`: on a surrogate-keyed advertisement the run recorded both members for the sparse and the full override, which is what a full override records before the second prerequisite; that prerequisite makes a slot without `decomposition` record only the surrogate members its body reads, which here is none. By inspection of that ticket's design.
- **Proving.** The slot is proved as any override over one table is. A logical NOT NULL column gap-filled from a nullable column of the relation is a `lens.nullability-mismatch` error, as for the full override: the demotion to an advisory applies only to the synthesized member join (`readsNotNullColumnOfOptionalMember` needs `memberColumn`, which no override has). Observed.
- **No override.** A table whose advertisement names a whole-row relation and which has no override takes the first prerequisite's branch and never reaches this function. By inspection.
- **Behind the isolation wrapper.** `IsolationModule` forwards `getMappingAdvertisements` to the underlying module and returns its result unchanged (`packages/quereus-isolation/src/isolation-module.ts`, `wireSchemaLifecycleForwards`, ~l.368), and the compiler resolves `rowRelation` and the override's sources from the catalog, so the decision does not depend on whether the module is wrapped. The override reads and writes one table, hence one per-connection overlay: with the second fixture's module wrapped, a lens insert inside a transaction was read back through the logical table, the logical check refused the next insert, `rollback` removed the first, and a committed insert was in `main.T` with `main.T_b` empty (observed).
- **Re-deploy and a refused apply.** Each `apply schema` builds new slots and replaces the set; a refused apply leaves the previous state, and re-declaring the lens and applying again works. Observed (the test's own sequence).

## Test

One case in `packages/quereus/test/lens-whole-row-relation.spec.ts`, in its own `describe` after `lens whole-row relation: logical rules and logical foreign keys`. That file is where an advertisement with `rowRelation` already comes from: `WholeRowMemberModule` (`test/util/whole-row-module.ts`, registered as `wrm` by the file's `deploy` helper) sets the field on every advertisement it returns. `lens-advertisement.spec.ts` has no advertisement with the field.

Setup change: `deploy` always declares an empty lens. Add `readonly lens?: string` to `DeployOptions` (the body of the `declare lens` block, default empty) and use it in `deploy`'s `declare lens for app over main { … }` statement; update `deploy`'s doc comment, and add one sentence about a sparse override to the file's header comment.

The case, with `whole: 'create table t (id integer primary key, v integer, w integer null)'` and `logical: 'table t { id integer primary key, v integer, w integer null, constraint lw check (w < 1000) }'`:

- The relation joined to a member is still refused: `deploy` with `lens: 'view t as select r.id, r.v from main.t r join main.t__col_w m on m.id = r.id'` throws matching `/references basis relation 'main\.t', which is not part of the advertised decomposition/`. (The basis tables and the logical declaration exist after the refused apply; the validation cases in the same file re-apply after a refused `deploy` in the same way.)
- The relation alone deploys: `declare lens for app over main { view t as select id, v from main.t }`, then `apply schema app` succeeds.
- `insert into main.t values (1, 10, 20)`, then `select logical_column, source from quereus_effective_lens('app', 't') order by logical_column` returns `[{ logical_column: 'id', source: 'override' }, { logical_column: 'v', source: 'override' }, { logical_column: 'w', source: 'default' }]`.
- `tRows(db, 'app.t')` returns `[{ id: 1, v: 10, w: 20 }]`.
- `insert into app.t (id, v, w) values (2, 1, 5000)` throws matching `/CHECK constraint failed: lens:lw/` (a logical rule over a gap-filled column is enforced on the write to the relation). The message format is the one the file's existing logical CHECK case asserts (`lens:lv`).

This sequence was run statement for statement on the source: as the tree stands, the second `apply schema app` is refused; with this ticket's change alone, the last insert succeeds; with the second prerequisite's reader changes and this change, every step gives the result above.

The first assertion is in the case because that branch (field set, a source that is not the relation) is otherwise unverified: an implementation that tested "some source is the relation" would pass everything else. No wrapped-module test is added. The wrapper's forward of the field is already tested by `packages/quereus-isolation/test/lens-whole-row-relation.spec.ts`, and this change is a compile-time decision that no module takes part in.

## Docs

`docs/lens-default-mapper.md`:

- § The whole-row relation, the paragraph that reads: "Unchanged by the field: an **override**. A `view T as …` override — full or sparse — still composes with the advertisement as below, and its slot still carries the advertisement; the whole-row branch is taken only when the logical table has no override. A sparse override whose FROM is the whole-row relation is still refused as a re-anchor." Replace it with: "The field changes one thing for an **override**. A `view T as …` override — full or sparse — still composes with the advertisement as below, and its slot still carries the advertisement; the whole-row branch is taken only when the logical table has no override. The one change: a sparse override whose `FROM` tables are all the whole-row relation is accepted, where without the field it is refused as a re-anchor, and its uncovered columns are filled by name from the relation (see [Override composition with an advertisement](#override-composition-with-an-advertisement))."
- § Override composition with an advertisement, second bullet, last sentence: "An uncovered column whose backing member is absent from the override's `FROM` errors precisely (naming the column and the member it would need)." This is already inexact — `compileOverrideBody` tries the FROM name-match first — and the new case relies on that fallback. Replace with: "An uncovered column whose backing member is absent from the override's `FROM` is name-matched against the `FROM` too, and errors precisely (naming the column and the member it would need) only when that also finds nothing."
- Same section, after the third bullet (the one ending "which then bypasses the advertisement entirely") and before the bullet the second prerequisite adds, add: "One `FROM` is not a re-anchor: when the advertisement names a [whole-row relation](#the-whole-row-relation), a sparse override whose every `FROM` table is that relation deploys. The relation holds the decomposition's own rows with every mapped column under its logical name, so the uncovered columns are filled by name from it, and the override is read and written as the full override over the same relation is. A `FROM` that joins the relation to a member or to any other table is still refused, and an advertisement that names no whole-row relation — every tag-declared one — has no such exception, because a basis table that merely shares the logical table's name may be unrelated to the members."

`docs/lens.md` needs no edit. Checked: the `advertised_member` and `advertisement_anchor` rows of § `quereus_effective_lens(schema, table)` describe an override correctly for this lens; the sentence after the table ("Both advertisement columns are also `NULL` when the default lens addresses …") is about a table with no override; § Gap-fill fidelity boundary and § Body-shape restrictions are not affected.

## TODO

- In `validateOverrideAdvertisementConflict`, take `basis` and `db` in place of `basisSchemaName` and `schemaManager`, update its call in the compile loop, and return before the refusal loop when `readsOnlyRowRelation` is true; add `readsOnlyRowRelation` beside it.
- Update that function's doc comment, the comment above its call in the compile loop, and the `StorageShape.rowRelation` doc comment.
- Add the `lens` option to `DeployOptions` / `deploy` and the test case; update the two comments named under *Test*.
- Edit `docs/lens-default-mapper.md` in the three places above.
- `yarn docs:check`
- `yarn workspace @quereus/quereus test`
- `yarn workspace @quereus/quereus lint`
