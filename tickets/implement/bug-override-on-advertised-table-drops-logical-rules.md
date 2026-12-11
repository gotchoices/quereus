description: When a storage module describes an application-schema table as stored in several pieces, a hand-written mapping for that table that reads some other table silently stops applying the table's rules (checks, unique keys, foreign keys) to writes, and a hand-written mapping that joins the pieces refuses every insert once a rule covers a column of an optional piece; both should behave exactly as they do when the module describes nothing.
prereq: bug-decomposition-write-skips-whole-row-table-checks
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/schema/lens.ts  # LensSlot (l.93-185): new `decomposition?: StorageShape` field with its doc comment; `advertisement` doc comment (l.146-154) rewritten; `injectedInds` doc comment (l.165-183) names the new field
  - packages/quereus/src/schema/lens-compiler.ts  # compile loop of deployLogicalSchema: the `fromDecomposition` local (l.130, l.155) is replaced by the stored field, the injectedInds gate (l.172-181) reads it, the slot literal (l.183-193) sets it; deriveSurrogateMemberKeys (l.562-575) records only the surrogate members an authored body reads
  - packages/quereus/src/planner/mutation/propagate.ts  # decompositionStorage (l.180-196): returns `slot?.decomposition`; doc comment
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # makeOwningRelationResolver (l.88-127): members from `slot.decomposition`; collectLensRowLocalConstraints relationQualify (l.449-454); memberSharedKeyColumnResolver (l.685-700)
  - packages/quereus/src/schema/lens-prover.ts  # readsNotNullColumnOfOptionalMember (l.635-658): reads `slot.decomposition` (no behaviour change)
  - packages/quereus/test/logic/52.1-lens-override-on-advertised-table.sqllogic  # new: blocks A and B below
  - packages/quereus/test/lens-advertisement.spec.ts  # one assertion each in two existing tests (l.111 and l.286)
  - docs/lens-default-mapper.md  # § Override composition with an advertisement
  - docs/lens-constraints.md  # § Which member op a constraint rides
  - docs/lens.md  # § `quereus_effective_lens(schema, table)`
difficulty: medium
repro: verified
----

# An override on a table that has a storage advertisement loses or breaks the table's logical rules

Line numbers below are of the tree before the prerequisite `bug-decomposition-write-skips-whole-row-table-checks` lands; that ticket adds a branch to the same compile loop, so expect them to shift there.

## Terms

- **Logical schema / lens** — `declare logical schema x { table T {…} }` declares an application-facing table with its own constraints (logical rules); `declare lens for x over main { … }` maps it onto tables of the basis schema `main`. Writes to `x.T` are lowered to writes on basis tables, and the logical rules are added to those basis writes.
- **Slot** — the `LensSlot` (`packages/quereus/src/schema/lens.ts`) the lens compiler registers per logical table: the compiled body (`compiledBody`, the select the logical table reads through), the authored override if any, provenance, and the proof verdict. Write planning and the prover read it.
- **Advertisement** — a `primary-storage` `MappingAdvertisement` (`packages/quereus/src/vtab/mapping-advertisement.ts`), returned by a module's `getMappingAdvertisements` or built from `quereus.lens.decomp.*` tags on basis tables. It says the logical table is stored as an anchor relation plus member relations joined on a shared key (`StorageShape`).
- **Member** — one basis relation of that storage shape. Members are `mandatory` (inner-joined) or `optional` (outer-joined; a logical row may lack it).
- **Synthesized member join** — the body `compileDecompositionBody` (`lens-compiler.ts` l.790) builds from the advertisement when the lens has no override: the anchor joined to every member. Writes through it fan out one basis write per member.
- **Full / sparse override** — `view T as select …` inside the `declare lens` block. A full override covers every logical column; a sparse override covers some, and the compiler fills the rest ("gap-fill") from the override's own FROM (from the advertised member mapping when there is one).

## What is wrong (reproduced 2026-12-10 on current source, memory module only)

### Symptom 1 — a full override over another table enforces no logical rule

```sql
pragma foreign_keys = true;
create table P (id integer primary key);
create table Whole (id integer primary key, a integer null, b integer null);
create table T_core (id integer primary key, a integer null) with tags (
	"quereus.lens.decomp.logical.d1" = 'T', "quereus.lens.decomp.role.d1" = 'primary-storage',
	"quereus.lens.decomp.anchor.d1" = 'T_core', "quereus.lens.decomp.presence.d1" = 'mandatory',
	"quereus.lens.decomp.keykind.d1" = 'logical-tuple', "quereus.lens.decomp.key.d1" = 'id',
	"quereus.lens.decomp.col.d1.id" = 'id', "quereus.lens.decomp.col.d1.a" = 'a');
create table T_ext (id integer primary key, b integer) with tags (
	"quereus.lens.decomp.logical.d1" = 'T', "quereus.lens.decomp.role.d1" = 'primary-storage',
	"quereus.lens.decomp.anchor.d1" = 'T_core', "quereus.lens.decomp.presence.d1" = 'optional',
	"quereus.lens.decomp.keykind.d1" = 'logical-tuple', "quereus.lens.decomp.key.d1" = 'id',
	"quereus.lens.decomp.col.d1.b" = 'b');
declare logical schema x {
	table P { id integer primary key }
	table T { id integer primary key, a integer null, b integer null,
		constraint la check (a < 1000), constraint uq unique (b), constraint fk foreign key (a) references P(id) }
}
declare lens for x over main { view T as select id, a, b from main.Whole }
apply schema x;
insert into x.P values (1);
```

| statement | observed | the same script without the tags (expected) |
| --- | --- | --- |
| `insert into x.T (id, a, b) values (1, 5000, 1)` | ok | `CHECK constraint failed: lens:la (NEW.a < 1000)` |
| `insert into x.T (id, a, b) values (2, 99, 2)` | ok | `CHECK constraint failed: lens:fk:fk` |
| `insert into x.T (id, a, b) values (3, 1, 3)`, then `(4, 1, 3)` | ok, ok | ok, then `CHECK constraint failed: lens:unique:uq ((select count(*) from x.T as _u where _u.b = NEW.b) <= 1)` |
| `update x.T set a = 7000 where id = 3` | ok | `CHECK constraint failed: lens:la (NEW.a < 1000)` |
| `select id, a, b from main.Whole order by id` | `(1,5000,1), (2,99,2), (3,7000,3), (4,1,3)` | `(3,1,3)` |

Also observed with the tags: on a row `(3,1,3)`, `update x.T set a = 99 where id = 3` (foreign key) and, with a second row `(5,1,5)`, `update x.T set b = 3 where id = 5` (unique) are both accepted. Both deploys succeed with the same single advisory (`lens.no-backing-index` for `uq`). The same was observed earlier with a module-supplied advertisement (a test module advertising `t` as per-column members, lens `view t as select id, v, w from main.t`).

### Symptom 2 — an override joining the members refuses every insert when a rule covers the optional member's column

```sql
create table T_core (…as above, with tags…);
create table T_ext (…as above, with tags…);
declare logical schema x { table T { id integer primary key, a integer null, b integer null, constraint lb check (coalesce(b, -1) > 0) } }
declare lens for x over main { view T as select c.id, c.a, e.b from main.T_core c left join main.T_ext e on e.id = c.id }
apply schema x;
```

| statement | observed | without the tags (expected) |
| --- | --- | --- |
| `insert into x.T (id, a, b) values (1, 1, null)` | `__lens_new__main__t_ext.b isn't a column` | `CHECK constraint failed: lens:lb (coalesce(NEW.b, -1) > 0)` |
| `insert into x.T (id, a) values (2, 1)` | `__lens_new__main__t_ext.b isn't a column` | `CHECK constraint failed: lens:lb (coalesce(NEW.b, -1) > 0)` |
| `insert into x.T (id, a, b) values (3, 1, -5)` | `__lens_new__main__t_ext.b isn't a column` | `CHECK constraint failed: lens:lb (coalesce(NEW.b, -1) > 0)` |
| `insert into x.T (id, a, b) values (4, 1, 5)` | `__lens_new__main__t_ext.b isn't a column` | ok; `select * from x.T` → `(4, 1, 5)` |

## Root cause

Every write-side reader of `slot.advertisement` takes "this logical table has an advertisement" to mean "this slot's body is the synthesized member join". The compiler stores the advertisement on an override's slot too (`lens-compiler.ts` l.183-193; the override branch at l.131 receives it for sparse gap-fill and introspection), so for an override slot those readers describe a body that does not exist.

- `makeOwningRelationResolver` (`planner/mutation/lens-enforcement.ts` l.106-127) attributes each logical column to the member that maps it whenever `slot.advertisement.storage.members` is non-empty. Its callers (l.448 row-local checks, l.1129 child-side foreign keys, l.1474 commit-time unique keys) put those members into every lens rule's `referencedWriteRowRelations`. The write itself is planned on the override path — `decompositionStorage` (`propagate.ts` l.192-196) already returns undefined when `slot.override` is set — so the only basis write targets `main.Whole`. `constraintsForOp` (`planner/building/view-mutation-builder.ts` l.1631-1668) keeps a rule on a basis write only when every referenced relation is that write's target, so every rule is dropped and only traced at debug level (l.364-372). Symptom 1.
- `collectLensRowLocalConstraints` (`lens-enforcement.ts` l.453-454) sets `relationQualify` whenever the advertisement has more than one member, so a row-local check's write-row references are spelled `__lens_new__<schema>__<table>.<column>` (the per-member correlation a member fan-out uses) instead of `NEW.<column>`. An override that joins the members is written through the join path, whose insert adds an envelope check for rows the outer-joined side skips (`buildAbsentSideRowChecks`, `view-mutation-builder.ts` l.1171-1192); that check replaces only `NEW.`-qualified references with NULL (l.1182-1185), so the relation-qualified reference reaches the envelope unresolved and planning fails for every insert. Symptom 2.

## Evidence: what each kind of body does today (tagged advertisement as above; check `la`, unique `uq`, foreign key `fk`)

Attribution is the `referencedWriteRowRelations` the collectors produce; "body-derived" is what they produce for the same slot with the advertisement removed (the existing fallback of `makeOwningRelationResolver`: `resolveSlotBasisSource` for a one-table body, `joinBodyColumnOwners` for a join body).

| lens | deploys | write path | basis writes (insert / `set a` / `set b`) | attribution today | body-derived attribution | rules enforced |
| --- | --- | --- | --- | --- | --- | --- |
| sparse `select id, a from main.T_core` | no: `leaves column 'b' to advertisement gap-fill, but its backing member 'T_ext' is absent from the override's FROM` | – | – | – | – | – |
| sparse `select c.id, c.a from main.T_core c left join main.T_ext e on e.id = c.id` (b gap-filled as `e.b`) | yes (+ `lens.partial-override`) | join | T_core+T_ext / T_core / T_ext | la, fk → T_core.a; uq → T_ext.b | same | all three, insert and update |
| sparse, same with inner join | yes | join | same | same | same | all three |
| full `select c.id, c.a, e.b from … left join …` (and inner join) | yes | join | same | same | same | all three (symptom 2 only with a check over `b`) |
| full `select id, a, b from main.Whole` | yes | single table | Whole / Whole / Whole | la, fk → T_core.a; uq → T_ext.b | la, fk → Whole.a; uq → Whole.b | none (symptom 1) |
| no override | yes | member fan-out | T_core+T_ext / T_core / T_ext | la, fk → T_core.a; uq → T_ext.b | (not used) | all three |

Gap-fill never adds a join: `compileOverrideBody` keeps the authored FROM (l.1442-1444) and resolves an uncovered column only through a member already present in it (`overrideAliasOf`, l.1344-1349), else the deploy fails. So in every override that deploys, a gap-filled column is a reference qualified by an authored alias, and the body-derived attribution equals the basis writes the statement plans.

`readsNotNullColumnOfOptionalMember` (`lens-prover.ts` l.646-658) does not demote a real nullability error for an override, contrary to the source fix ticket: it returns false unless the provenance carries `memberColumn`, which only `compileDecompositionBody` sets (l.887). Observed: logical `b integer not null` over optional member `T_ext (b integer not null)` gives the `lens.nullability-mismatch` error for a full override over `Whole`, a full override joining the members and a sparse override joining them, tagged or not; only the synthesized member join deploys with the advisory.

## The design

### The slot states what its body is

`LensSlot` gains:

```ts
/**
 * The storage shape of the synthesized member join, set exactly when `compiledBody` is the body
 * `compileDecompositionBody` built from the primary-storage advertisement (no override). Undefined
 * for every other body: full and sparse overrides, the name-matched default, and a table addressed
 * through its whole-row relation. Everything that plans a write or proves the slot reads the body's
 * shape here, never from `advertisement`.
 */
readonly decomposition?: StorageShape;
```

The compile loop of `deployLogicalSchema` (`lens-compiler.ts` l.106-236) sets it in the branch that today sets the `fromDecomposition` local (l.147-155), to `advertisement.storage`; the local goes away. The `injectedInds` gate (l.179-181) reads the stored value: `slot.decomposition ? computeExistenceAnchorInds(advertisement!, basis, db) : []` (or the same test on a local set alongside it). Every other branch leaves the field undefined.

`LensSlot.advertisement` stays on the slot, including override slots, with one meaning: the primary-storage advertisement resolved for the logical table, whatever the body reads. Rewrite its doc comment (`lens.ts` l.146-154, which still says "this ticket **stores** the advertisement; … synthesis lands in the follow-up") to say exactly that, to name its readers (sparse-override gap-fill and conflict check at compile time, `quereus_effective_lens`, `deriveSurrogateMemberKeys`), and to say that nothing that plans a write or proves a slot may read it for the shape of the body — that is `decomposition`.

### Readers

Each reader that asks "is the body the synthesized member join" reads `slot.decomposition`:

- `decompositionStorage` (`propagate.ts` l.192-196) returns `slot?.decomposition`. The `override` and `role` tests go: the field encodes both (`resolveAdvertisement` only ever stores a `primary-storage` advertisement in `advertisement`, l.1788-1797). Update its doc comment (l.180-191).
- `makeOwningRelationResolver` (`lens-enforcement.ts` l.110): `const members = slot.decomposition?.members;`. An override slot falls through to the existing body-derived attribution. Update the doc comment (l.88-105): member attribution applies to the synthesized member join only.
- `collectLensRowLocalConstraints` (l.453-454): `const members = slot.decomposition?.members;`. An override gets plain `NEW`, which is what the join path expects (each side's write has its own write row). Fixes symptom 2.
- `memberSharedKeyColumnResolver` (l.686): `const storage = slot.decomposition;`. Unreachable for an override today (its only caller chain starts at `requireLensLogicalRowAddress`, `view-mutation-builder.ts` l.631-643, on member fan-out paths); changed so no write-side reader of the old meaning remains.
- `readsNotNullColumnOfOptionalMember` (`lens-prover.ts` l.648): `const storage = ctx.slot.decomposition;`. No behaviour change (see Evidence).
- `deriveSurrogateMemberKeys` (`lens-compiler.ts` l.562-575): keeps reading `slot.advertisement` (the table's advertised storage). For a slot with `decomposition` it records every member, as today, so `basis-backfill.ts` l.126 and the sync consumer see what they see today. For a slot without `decomposition` it records only the surrogate members whose relation the compiled body reads — every `table` source the body names anywhere, nested selects included, found with the reflective walk `forEachAstNode` (l.1460) the way `validateOverrideBasisSources` (l.1643) walks the body, keyed `schema.table` lowercased with an empty member schema resolved to the basis schema (as l.570 does). A full override over an unrelated table then records none; today it records `main.t_core, main.t_ext` beside `relationBacking = main.whole`. Return undefined when the set is empty.
  - Why not "the members in the snapshot's `relationBacking`": `deriveRelationBacking` (l.403-464) keys a relation only when a projected column reads it directly (step 1) or a join-key equivalence ties it to a projected logical column (step 2), and a surrogate key is not a logical column. Observed, surrogate-keyed `T_core (rowId, id, a)` / `T_ext (rowId, b)`: an authored left join projecting `e.b` gives `relationBacking = main.t_core, main.t_ext`, but a body reading `b` through `(select e.b from main.T_ext e where e.rowId = c.rowId)` gives `relationBacking = main.t_core`, and so does an inner join on `T_ext` that projects none of its columns. Filtering by `relationBacking` would drop `T_ext` in those two bodies although they read it.
  - What the wrong record does (by reading `packages/quereus-sync/src/sync/sync-manager-impl.ts` l.616-626): `recordLensDeployment` folds `surrogateMemberKeys` into the logical schema's directly-mapped set, so the advertised members are classified as mapped by the lens — never retirement (eviction) candidates — although the lens reads only `Whole`.
- Unchanged: `quereus_effective_lens` (`func/builtins/explain.ts` l.827, `advertisement_anchor`) and `annotateProvenanceWithAdvertisement` (`lens-compiler.ts` l.163, l.2070-2087, `advertised_member`). They describe the advertisement, as documented. Also unchanged: `compileOverrideBody`'s gap-fill from the advertisement (l.1407-1414) and `validateOverrideAdvertisementConflict` (l.142-146), which are about the table's advertisement at compile time.

### The prerequisite's whole-row slot

After `bug-decomposition-write-skips-whole-row-table-checks`, a table whose advertisement names a whole-row relation and has no override gets a slot with no override, no advertisement and (by this ticket) no `decomposition`. Nothing to do for it: every reader above treats it as an ordinary single-table slot already. When that ticket's `decompositionStorage` doc comment lands first, merge its sentence into the rewritten one.

## Declined

- **Dropping the advertisement from override slots** (the choice the prerequisite makes for its whole-row slot). One edit would fix the readers, but it removes documented and tested introspection of an override over an advertised table (`docs/lens.md` § `quereus_effective_lens`; `lens-advertisement.spec.ts` l.309 "advertisement still stored under an override", l.312-316), and the field's name would still say nothing about the body.
- **A planning error when a lens rule references a relation that none of the statement's basis writes targets.** It fires on legitimate statements. Observed: with a sparse override joining the members, `update x.T set b = 7 where id = 1` plans one write on `T_ext` and drops `la` and `fk`, which reference `T_core` and cannot be violated by a write that leaves `a` unchanged; the member-only update that drops the uniqueness check is pinned as correct by `test/lens-put-fanout.spec.ts` l.2291-2305. With no override, `insert into x.T (id, a) values …` plans no `T_ext` write, so `uq` rides nothing (a NULL cannot duplicate). A rule over columns of two members rides nothing by design (`lens-put-fanout.spec.ts` l.2541). The narrower slot-level rule ("an attributed relation the body never reads") is true by construction after this change — attribution comes either from the members of the body's own synthesized shape or from the body's FROM — so an assertion would test nothing.

## Edge cases & interactions

- **Full override over an unrelated table** — rules attributed to that table and enforced. Test 1, block A.
- **Full or sparse override joining the members, inner or left join** — attribution unchanged (already body-derived-equal, see Evidence); write-row references change from `__lens_new__main__t_core.a` to `NEW.a`, so violation messages read `lens:la (NEW.a < 1000)` instead of `lens:la (__lens_new__main__t_core.a < 1000)`. The left-join insert with a check over the optional side stops failing: test 1, block B. Inner join and the sparse forms: by inspection (same reader, same path as observed today).
- **An override that computes a column from a member** (not run) — `joinBodyColumnOwners` leaves a computed output unattributed, so a rule over it has no `referencedWriteRowRelations` and `constraintsForOp` uses its bare-name path (l.1651-1661), as it does today for any authored join body without an advertisement. By reading. Run this case once while implementing (an override such as `select c.id, c.a + 0 as a, e.b from … left join …` with a logical check over `a`, with and without the tags, before and after the change): after the change the tagged and untagged results must match; if the tagged lens enforced the rule before the change and no longer does, say so in the handoff rather than adding an advertisement read back.
- **EAV pivot members under an override** — an override reading an attribute through a scalar subquery has a computed output; same as the previous case. By reading.
- **Module-supplied vs tag-declared advertisement** — both resolve to the same `MappingAdvertisement` and the same slot; by inspection. The source fix ticket observed symptom 1 with a module-supplied advertisement.
- **No override over an advertisement** — `decomposition` set; every reader returns what it returns today. Covered by the existing decomposition suites (`lens-put-fanout.spec.ts`, `lens-row-local-null-write.spec.ts`, `51-lens-foundation.sqllogic`, `47.6-upsert-do-update-decomposed.sqllogic`) and the added assertion in test 3. The per-member correlation assertions at `lens-put-fanout.spec.ts` l.2971-2972 are on a slot with no override and keep passing.
- **The prerequisite's whole-row slot** — no field set, see The design. By inspection.
- **Re-deploy switching between override and no override** — each `apply schema` builds new slot objects and replaces the set (`clearLensSlots` then `addLensSlot`, `lens-compiler.ts` l.257-261); slots are not edited in place except for the proof fields. By inspection.
- **Proof cache and re-proof** — `recordLensVerdict` (`lens-prover.ts` l.320-324) assigns `obligations` / `readOnly` / `provedAgainst` on the same object and `reproveSlot` (l.384) re-proves that object; nothing copies a slot. The only `LensSlot` construction site in `packages/*/src` and `packages/*/test` is the literal at `lens-compiler.ts` l.183 (searched for `compiledBody:`, `columnProvenance:`, `defaultBasis:` and slot spreads). The backlog ticket `feat-lens-reads-members-while-writing-the-whole-row-relation` would add a second literal (its write slot), which must leave `decomposition` undefined. By inspection.
- **Introspection** — `quereus_effective_lens` output unchanged for every lens; pinned by the existing `lens-advertisement.spec.ts` l.312-316 and l.439-445.
- **Deployment snapshot** — `surrogateMemberKeys` unchanged for a synthesized member join and for an authored body that reads the members; empty (undefined) for an authored body that reads none. Verified by inspection: no existing test reads `surrogateMemberKeys` from a real deploy (the three `packages/quereus-sync/test/sync/*.spec.ts` uses build snapshots by hand), and the field's only consumers are a backfill filter that never sees a non-member relation and the sync classification described above.
- **Store re-run** — the new logic file needs no `using` clause and no entry in `MEMORY_ONLY_FILES` (`test/logic.spec.ts` l.44): the store module returns tag-derived advertisements too (`packages/quereus-store/src/common/store-module.ts` l.215) and the isolation wrapper forwards them; `51-lens-foundation.sqllogic` already runs tag-declared lenses in both modes. Not run under `yarn test:store` during research.

## Tests

### 1. `packages/quereus/test/logic/52.1-lens-override-on-advertised-table.sqllogic` (new)

Neighbours: `52-lens-overrides.sqllogic` (overrides without advertisements) and `51-lens-foundation.sqllogic` (the tag-declared advertisement with `declare lens`, section 4 — the format is known to work). `-- error:` matches a case-insensitive substring of the error message (`test/logic.spec.ts` l.638). Every fragment below was observed on the untagged control. The two blocks share one database, so block B uses its own table names.

Block A fails before the change at each `-- error:` (the statement succeeds) and at the final select; block B fails before the change at every insert (`__lens_new__main__u_ext.b isn't a column`).

```sql
-- A. A full override over a table outside the advertised decomposition enforces the
--    logical rules on its own body.
pragma foreign_keys = true;
create table P (id integer primary key);
create table Whole (id integer primary key, a integer null, b integer null);
create table T_core (id integer primary key, a integer null) with tags (
	"quereus.lens.decomp.logical.d1" = 'T', "quereus.lens.decomp.role.d1" = 'primary-storage',
	"quereus.lens.decomp.anchor.d1" = 'T_core', "quereus.lens.decomp.presence.d1" = 'mandatory',
	"quereus.lens.decomp.keykind.d1" = 'logical-tuple', "quereus.lens.decomp.key.d1" = 'id',
	"quereus.lens.decomp.col.d1.id" = 'id', "quereus.lens.decomp.col.d1.a" = 'a');
create table T_ext (id integer primary key, b integer) with tags (
	"quereus.lens.decomp.logical.d1" = 'T', "quereus.lens.decomp.role.d1" = 'primary-storage',
	"quereus.lens.decomp.anchor.d1" = 'T_core', "quereus.lens.decomp.presence.d1" = 'optional',
	"quereus.lens.decomp.keykind.d1" = 'logical-tuple', "quereus.lens.decomp.key.d1" = 'id',
	"quereus.lens.decomp.col.d1.b" = 'b');
-- run
declare logical schema x {
	table P { id integer primary key }
	table T { id integer primary key, a integer null, b integer null,
		constraint la check (a < 1000), constraint uq unique (b), constraint fk foreign key (a) references P(id) }
}
-- run
declare lens for x over main { view T as select id, a, b from main.Whole }
-- run
apply schema x;
-- run
insert into x.P values (1);
-- run
insert into x.T (id, a, b) values (1, 5000, 1);
-- error: CHECK constraint failed: lens:la
insert into x.T (id, a, b) values (2, 99, 2);
-- error: CHECK constraint failed: lens:fk:fk
insert into x.T (id, a, b) values (3, 1, 3);
-- run
insert into x.T (id, a, b) values (4, 1, 3);
-- error: CHECK constraint failed: lens:unique:uq
update x.T set a = 7000 where id = 3;
-- error: CHECK constraint failed: lens:la
update x.T set a = 99 where id = 3;
-- error: CHECK constraint failed: lens:fk:fk
select id, a, b from main.Whole order by id;
→ [{"id": 3, "a": 1, "b": 3}]

-- B. An override joining the advertised members, with a check over the optional
--    member's column: a valid insert is written, a violating one fails on the check.
create table U_core (id integer primary key, a integer null) with tags (
	"quereus.lens.decomp.logical.d2" = 'U', "quereus.lens.decomp.role.d2" = 'primary-storage',
	"quereus.lens.decomp.anchor.d2" = 'U_core', "quereus.lens.decomp.presence.d2" = 'mandatory',
	"quereus.lens.decomp.keykind.d2" = 'logical-tuple', "quereus.lens.decomp.key.d2" = 'id',
	"quereus.lens.decomp.col.d2.id" = 'id', "quereus.lens.decomp.col.d2.a" = 'a');
create table U_ext (id integer primary key, b integer) with tags (
	"quereus.lens.decomp.logical.d2" = 'U', "quereus.lens.decomp.role.d2" = 'primary-storage',
	"quereus.lens.decomp.anchor.d2" = 'U_core', "quereus.lens.decomp.presence.d2" = 'optional',
	"quereus.lens.decomp.keykind.d2" = 'logical-tuple', "quereus.lens.decomp.key.d2" = 'id',
	"quereus.lens.decomp.col.d2.b" = 'b');
-- run
declare logical schema y { table U { id integer primary key, a integer null, b integer null, constraint lb check (coalesce(b, -1) > 0) } }
-- run
declare lens for y over main { view U as select c.id, c.a, e.b from main.U_core c left join main.U_ext e on e.id = c.id }
-- run
apply schema y;
-- run
insert into y.U (id, a, b) values (4, 1, 5);
-- run
select id, a, b from y.U order by id;
→ [{"id": 4, "a": 1, "b": 5}]
insert into y.U (id, a, b) values (1, 1, null);
-- error: CHECK constraint failed: lens:lb
```

Block B uses decomposition id `d2`: the tag id names one decomposition across the whole basis schema, and reusing `d1` for `U_*` fails `apply schema y` with `lens decomposition 'd1' has conflicting 'logicalTable' across its member tables ('T' vs 'U', …)` (observed). Both blocks were run as one script on current source: block A accepted every statement and `main.Whole` ended `(1,5000,1), (2,99,2), (3,99,3), (4,1,3)`; block B deployed and both inserts failed with `__lens_new__main__u_ext.b isn't a column`, `y.U` empty. The expected results after the change are those of the untagged control (observed in a separate database with `T_*` names). The violating insert with `b` NULL is the one that exercises the envelope check for an outer-joined side the insert skips. Check the `-- run` / `→` conventions against `51-lens-foundation.sqllogic` when writing the file.

### 2. Surrogate members in the deployment snapshot

No test. No existing spec reads `surrogateMemberKeys` from a real deploy, and the change keeps every recorded set that a synthesized member join or a member-reading override records today; it only stops recording members for a body that reads none. Verified by inspection, with this observation from research (surrogate-keyed members `T_core (rowId integer primary key default ((select coalesce(max(rowId), 0) from T_core) + mutation_ordinal()), id integer unique, a integer null)` and `T_ext (rowId integer primary key, b integer null)`, tags `keykind 'surrogate'`, `key 'rowId'`, `pragma nondeterministic_schema = true`): full override over `main.Whole` → today `surrogateMemberKeys = main.t_core, main.t_ext`, `relationBacking = main.whole`; expected after the change: `surrogateMemberKeys` undefined. The other three observed bodies (left join projecting `e.b`; `b` through a scalar subquery on `T_ext`; inner join on `T_ext` projecting none of its columns) keep `main.t_core, main.t_ext`.

### 3. `packages/quereus/test/lens-advertisement.spec.ts` (two assertions in existing tests)

No new test. These existing assertions keep passing unchanged: l.122-125 (primary advertisement stored, id, role, three members), l.309-310 (advertisement still stored under an override), l.312-316 (override provenance `advertised_member`), l.439-445 (decomposition provenance and anchor).

- In `stores the primary columnar split + the nd-tree auxiliary on the slot` (l.111), after l.125: `expect(slot.decomposition, 'the synthesized member join records its shape').to.equal(slot.advertisement!.storage);`
- In `an override renaming an advertised value column stores the advertisement + records provenance` (l.286), after l.310: `expect(slot.decomposition, 'an override body is not the member join').to.be.undefined;`

## Docs

- `docs/lens-default-mapper.md` § Override composition with an advertisement. Current third bullet ends: "The developer must instead author a *full* hand-authored body (covering every column), which then bypasses the advertisement entirely." Add a bullet after it: an override's body is whatever the author wrote; the advertisement describes the table's storage, not the override's body. A full or sparse override is written through its authored body (one table, or the join path), and the table's logical constraints are enforced on those writes exactly as for a table with no advertisement. Introspection still reports the advertised members (see `docs/lens.md`).
- `docs/lens-constraints.md` § Which member op a constraint rides. Current sentence (second paragraph): "Each constraint carries its write-row dependency as **relation-qualified metadata** (`referencedWriteRowRelations`: each basis column tagged with the member relation that owns it), sourced per class from the slot's decomposition advertisement members, else its single basis source, else — for a user-written join body — the body's FROM: …". Change "sourced per class from the slot's decomposition advertisement members" to say the member attribution applies only when the body is the synthesized member join (the slot's `decomposition`); for any authored body — a full or sparse override, whether or not the table has an advertisement — a constraint is attributed to the relation its body reads the column from (the single basis source, else the body's FROM). Also § Row-local (`not null`, `check`), the paragraph beginning "On a **multi-member decomposition** the write-row qualifier is not bare `NEW` but a **per-member synthetic correlation**": add that this applies to the synthesized member join only; an override joining the members keeps `NEW`.
- `docs/lens.md` § `quereus_effective_lens(schema, table)`. Current `advertised_member` row: "… for an override, the explicitly mapping member, else the sole EAV pivot member; `NULL` without an advertisement, or for an override column the advertisement does not map". Add one sentence after the table: for an override, `advertised_member` and `advertisement_anchor` describe the table's advertisement, not what the override's body reads (`effective_sql` shows that).

## TODO

- Add `decomposition?: StorageShape` to `LensSlot` with its doc comment; rewrite the `advertisement` doc comment; mention `decomposition` in the `injectedInds` comment.
- In `deployLogicalSchema`, set `decomposition` in the synthesized-member-join branch, remove the `fromDecomposition` local, gate `injectedInds` on the new value, and update the comment at l.172-178.
- `decompositionStorage` returns `slot?.decomposition`; update its doc comment.
- Switch `makeOwningRelationResolver`, the `relationQualify` test and `memberSharedKeyColumnResolver` to `slot.decomposition`; update `makeOwningRelationResolver`'s doc comment.
- Switch `readsNotNullColumnOfOptionalMember` to `slot.decomposition`.
- Change `deriveSurrogateMemberKeys` as specified (all members with `decomposition`; members the body names as a table source without it).
- Write `52.1-lens-override-on-advertised-table.sqllogic`; confirm both blocks fail before the change and pass after.
- Add the two assertions to `lens-advertisement.spec.ts`.
- Update the three docs.
- Reword the two statements the prerequisite wrote about its whole-row slot, which this change makes false (added 2026-12-11, found while planning `feat-sparse-override-may-read-the-whole-row-relation`; find each by its text, since the prerequisite was still in review). Both say that slot drops its advertisement because every reader of `slot.advertisement` takes it to mean the body is the member join: the paragraph of `docs/lens-default-mapper.md` § The whole-row relation that begins "The slot of a table addressed this way carries **no** advertisement", and the comment above `slotAdvertisement = undefined` in the whole-row branch of the compile loop of `deployLogicalSchema`. After this ticket the write-side and prover readers read `slot.decomposition`, not `slot.advertisement`. The slot still stores no advertisement; the reason that remains is the one the doc paragraph already ends on (introspection describes what the lens addresses, so `quereus_effective_lens` reports both advertisement columns NULL for it). Give that reason in both places, and say the write and proof readers key on `decomposition`, which this slot also leaves unset.
- `yarn workspace @quereus/quereus test`
- `yarn workspace @quereus/quereus lint`
