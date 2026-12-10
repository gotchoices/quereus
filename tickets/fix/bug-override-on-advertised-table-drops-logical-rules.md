description: When an application-schema table is described as stored in several pieces but its mapping is written out by hand over some other table, no rule declared on that application-schema table (check, unique, foreign key) is applied to writes, so rows that break the rules are stored without an error.
files:
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # makeOwningRelationResolver (l.106-127), collectLensRowLocalConstraints (l.453-454), memberSharedKeyColumnResolver (l.685-700): read slot.advertisement without asking whether the body is the member join
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # constraintsForOp (l.1631-1668): the per-op gate that then drops the constraint
  - packages/quereus/src/planner/mutation/propagate.ts  # decompositionStorage (l.192-196): the one reader that does ask (slot.override)
  - packages/quereus/src/schema/lens-compiler.ts  # slot construction (l.183-193) stores the advertisement on an override slot; deriveSurrogateMemberKeys (l.562-575)
  - packages/quereus/src/schema/lens-prover.ts  # readsNotNullColumnOfOptionalMember (l.646-658)
  - packages/quereus/test/logic/  # a new sqllogic file reproduces it with the built-in memory module
  - docs/lens-default-mapper.md  # § Override composition with an advertisement
  - docs/lens-constraints.md  # § Which member op a constraint rides
repro: verified
----

# A full override on a table that has a storage advertisement drops every logical rule on write

## Terms

- **Logical schema / lens** — `declare logical schema` declares application-facing tables with their own constraints; `declare lens for X over B` maps each to a basis schema. The compiler keeps one **slot** (`LensSlot`) per logical table: the compiled body plus what write planning reads.
- **Advertisement** — a module's (or a `quereus.lens.decomp.*` tag set's) statement that a logical table is stored as an anchor relation plus **member** relations joined on a shared key. With no override, the lens body is that member join and a write fans out one op per member.
- **Full override** — `view T as select …` in the lens block covering every logical column. Its body is whatever the author wrote; the advertisement does not describe it.

## What happens (run 2026-12-09 on current source, built-in memory module only)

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

| statement | observed | the same setup without the tags on `T_core` / `T_ext` |
| --- | --- | --- |
| `insert into x.T (id, a, b) values (1, 5000, 1)` | ok | `CHECK constraint failed: lens:la (NEW.a < 1000)` |
| `insert into x.T (id, a, b) values (2, 99, 2)` | ok | `CHECK constraint failed: lens:fk:fk` |
| `insert into x.T (id, a, b) values (3, 1, 3)`, then `(4, 1, 3)` | both ok | second: `CHECK constraint failed: lens:unique:uq (…)` |
| `update x.T set a = 7000 where id = 3` | ok | `CHECK constraint failed: lens:la (NEW.a < 1000)` |
| `select id, a, b from main.Whole` afterwards | `(1, 5000, 1), (2, 99, 2), (3, 7000, 3), (4, 1, 3)` | `(3, 1, 3)` |

Both deploys succeed with the same single advisory (`lens.no-backing-index` for `uq`); nothing reports that the rules are off. The same was observed with a module-supplied advertisement (a test module advertising `t` as per-column members, lens `view t as select id, v, w from main.t`): a logical `check`, a logical `unique` and a logical foreign key all accepted violating rows.

## Expected

A full override's writes go through its authored body, and every logical rule of the table is enforced on them exactly as when no advertisement exists for the table. The right-hand column above is the oracle.

## Root cause

The slot of an override keeps the resolved advertisement (`lens-compiler.ts` l.183-193; the override branch at l.131 still receives it for sparse-override gap-fill and introspection). Write-side constraint collection then treats the advertisement as a description of the body:

- `makeOwningRelationResolver` (`lens-enforcement.ts` l.106-127) attributes each logical column to the member relation that maps it whenever `slot.advertisement.storage.members` is non-empty. It has five callers, one per constraint class (l.448, l.580, l.725, l.1129, l.1474), so every lens-synthesized constraint gets `referencedWriteRowRelations` naming member tables.
- The write itself is planned on the override path — `decompositionStorage` (`propagate.ts` l.194) returns nothing for a slot with `override` — so the only base op targets the override's table (`main.Whole`).
- `constraintsForOp` (`view-mutation-builder.ts` l.1631-1668) keeps a constraint on an op only when every referenced relation is the op's target. None is, so every constraint is dropped, silently.

`collectLensRowLocalConstraints` (l.453-454, `relationQualify`) and `memberSharedKeyColumnResolver` (l.685-700) read the advertisement the same way.

## Direction (not settled)

The question each of those readers needs answered is "is this slot's body the advertised member join", which `decompositionStorage` already answers with `!slot.override && slot.advertisement?.role === 'primary-storage'`. State that once (for example a function on the slot in `schema/lens.ts` returning the storage shape or undefined), and have `decompositionStorage`, `makeOwningRelationResolver`, the `relationQualify` test and `memberSharedKeyColumnResolver` call it. An override slot then falls through to the existing body-derived attribution in `makeOwningRelationResolver`: `resolveSlotBasisSource` for a single-table body, `joinBodyColumnOwners` for a join body.

Check in the plan:

- **A sparse override whose gap-fill reads the members.** Its body does read members, and its writes go through the generic join path. Confirm `joinBodyColumnOwners` attributes its columns to the members the body names, and that a logical check on such a table is enforced before and after the change.
- **The constraint that is dropped without being ridden.** A constraint no op rode is logged at debug level and not enforced (`view-mutation-builder.ts` l.364-372, with sibling loops near l.1122 and l.1284). Some such cases are intended (a key-unchanged update drops its uniqueness scan; a rule spanning members is deferred), so a blanket error is not available. But a constraint attributed to a relation that none of the statement's ops targets is a planning fault; decide whether that narrower case should raise, since an error there would have exposed this bug.
- **`readsNotNullColumnOfOptionalMember`** (`lens-prover.ts` l.646-658) and **`deriveSurrogateMemberKeys`** (`lens-compiler.ts` l.562-575) also read `slot.advertisement` with no regard to the body. Not run: for a full override the first would demote a real `lens.nullability-mismatch` error to an advisory when the column is mapped by an optional member, and the second would record surrogate member keys in the deployment snapshot for a body that reads no member. A sparse override over members may legitimately need both, so these want "does the body read this member", not "is there an override".
- **Introspection** (`quereus_effective_lens` `advertised_member` / `advertisement_anchor`, set by `annotateProvenanceWithAdvertisement` for an override) names a member for a column the body reads from another table. Decide whether that stays.

## Related tickets

- `bug-decomposition-write-skips-whole-row-table-checks` (implement) stores no advertisement on the slot it compiles for a table addressed through its whole-row relation, for this reason; it does not touch override slots.
- `feat-sparse-override-may-read-the-whole-row-relation` (plan) proposes that a sparse override over the whole-row relation "keeps its advertisement … as a full override's slot does". With this bug open, that slot would drop its logical rules too.

## Test

A sqllogic file under `packages/quereus/test/logic/` with the script above: each of the four violating statements fails with the message in the right-hand column, and `main.Whole` ends as `(3, 1, 3)`. A second block with a sparse override gap-filled from the members and one logical check, pinning whatever the plan establishes for it.

## Docs

`docs/lens-default-mapper.md` § Override composition with an advertisement: say that a full override's logical constraints are enforced on its authored body. `docs/lens-constraints.md` § Which member op a constraint rides: say the member attribution applies only when the body is the synthesized member join.
