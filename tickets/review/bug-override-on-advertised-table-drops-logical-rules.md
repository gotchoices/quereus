description: A hand-written table mapping used to lose or break the table's rules (checks, unique keys, foreign keys) whenever the storage layer also described that table as stored in several pieces; it now behaves exactly as it does when the storage layer describes nothing.
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/schema/lens.ts  # new `LensSlot.decomposition` field; `advertisement` and `injectedInds` doc comments rewritten
  - packages/quereus/src/schema/lens-compiler.ts  # compile loop sets `decomposition`; `deriveSurrogateMemberKeys` + new `bodyTableSourceKeys`
  - packages/quereus/src/planner/mutation/propagate.ts  # `decompositionStorage` now one line
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # three reads switched to `slot.decomposition`
  - packages/quereus/src/schema/lens-prover.ts  # `readsNotNullColumnOfOptionalMember` switched to `slot.decomposition`
  - packages/quereus/test/logic/52.1-lens-override-on-advertised-table.sqllogic  # new, two blocks
  - packages/quereus/test/lens-advertisement.spec.ts  # two slot assertions + two surrogate-snapshot tests; header rewritten
  - docs/lens-constraints.md, docs/lens-default-mapper.md, docs/lens.md
difficulty: medium
----

# Review: an override on a table that has a storage advertisement keeps the table's logical rules

## Terms (for a reader without the implement context)

- **Logical schema / lens** — `declare logical schema x { table T {…} }` declares an application-facing table with its own constraints; `declare lens for x over main { … }` maps it onto tables of the basis schema `main`. Writes to `x.T` are lowered to basis writes, and the logical constraints are added to those writes.
- **Slot** (`LensSlot`, `packages/quereus/src/schema/lens.ts`) — the per-logical-table record the lens compiler registers: the compiled body the table reads through, the authored override if any, provenance, and the prover's verdict.
- **Advertisement** — a `primary-storage` `MappingAdvertisement`: a storage module's statement (or `quereus.lens.decomp.*` tags on basis tables) that the logical table is stored as an anchor relation plus member relations joined on a shared key.
- **Synthesized member join** — the body `compileDecompositionBody` builds from the advertisement when the lens has no override. Writes through it fan out one basis write per member.
- **Override** — `view T as select …` inside the `declare lens` block. *Full* covers every logical column; *sparse* covers some and the compiler gap-fills the rest from the override's own FROM.

## What changed

One field, and five readers that now read it.

`LensSlot` gained `decomposition?: StorageShape`, set by the compile loop of `deployLogicalSchema` **exactly** in the branch that synthesizes the member-join body. Every other branch leaves it undefined: full and sparse overrides, the name-matched default, and a table addressed through its whole-row relation. It replaced the `fromDecomposition` local the IND-injection gate used, so that gate is now the same predicate.

`LensSlot.advertisement` is unchanged in what it holds — including on an override's slot — but its documented meaning is now narrow: how the table is *stored*, read only at compile time (sparse gap-fill, conflict check), by the deployment snapshot, and by introspection. Nothing that plans a write or proves a slot may read it for the shape of the body.

The readers switched from `slot.advertisement?.storage` to `slot.decomposition`:

- `decompositionStorage` (`propagate.ts`) — collapsed to one line; the `override` and `role` tests it carried are both encoded by the field.
- `makeOwningRelationResolver` (`lens-enforcement.ts`) — an override slot now falls through to the pre-existing body-derived attribution (`resolveSlotBasisSource` for a one-table body, `joinBodyColumnOwners` for a join body). **This is symptom 1's fix.**
- the `relationQualify` test in `collectLensRowLocalConstraints` — an override keeps the bare `NEW` write-row correlation. **This is symptom 2's fix.**
- `memberSharedKeyColumnResolver` — unreachable for an override today; changed so no write-side reader of the old meaning is left behind.
- `readsNotNullColumnOfOptionalMember` (`lens-prover.ts`) — no behaviour change (its other gate, `provenance.memberColumn`, is already member-join-only).

`deriveSurrogateMemberKeys` kept reading `slot.advertisement` (it describes storage, which is the question it asks) but now **filters by what the body reads** when the slot has no `decomposition`: a member counts only if the compiled body names its relation as a table source somewhere, found with the existing reflective `forEachAstNode` walk via a new `bodyTableSourceKeys` helper. Rationale and the measured reason it is not filtered through the snapshot's `relationBacking` are in the function's doc comment.

## How to exercise it by hand

```sql
pragma foreign_keys = true;
create table P (id integer primary key);
create table Whole (id integer primary key, a integer null, b integer null);
-- T_core / T_ext carry quereus.lens.decomp.* tags advertising T as T_core (mandatory) + T_ext (optional);
-- the full tag block is in test/logic/52.1-lens-override-on-advertised-table.sqllogic.
declare logical schema x {
	table P { id integer primary key }
	table T { id integer primary key, a integer null, b integer null,
		constraint la check (a < 1000), constraint uq unique (b), constraint fk foreign key (a) references P(id) }
}
declare lens for x over main { view T as select id, a, b from main.Whole }
apply schema x;
insert into x.P values (1);
insert into x.T (id, a, b) values (1, 5000, 1);   -- was silently accepted; now CHECK constraint failed: lens:la
```

The invariant to hold the change against: **delete the tags and the behaviour must be identical.** That is what the test's expected values were taken from — an untagged control run of the same script.

## Tests

| test | what it verifies |
| --- | --- |
| `test/logic/52.1-lens-override-on-advertised-table.sqllogic` block A | A full override over a table **outside** the advertised decomposition enforces check, unique and foreign key on insert and update, and only the legal row reaches the override's basis table. Fails before the change at the first `-- error:` (the insert was accepted). |
| `test/logic/52.1-lens-override-on-advertised-table.sqllogic` block B | An override **joining** the advertised members, with a check over the optional member's column: a valid insert lands, and an insert with that column NULL (the row the outer-joined side's absent-side envelope check guards) fails on the check. Fails before the change at every insert with `__lens_new__main__u_ext.b isn't a column`. |
| `lens-advertisement.spec.ts` — one assertion in `stores the primary columnar split …` | A synthesized member join records its shape on the slot (`decomposition === advertisement.storage`). |
| `lens-advertisement.spec.ts` — one assertion in `an override renaming an advertised value column …` | An override's slot carries the advertisement but **no** `decomposition`. This is the pair that pins the two fields apart. |
| `lens-advertisement.spec.ts` — `a full override over an unrelated table records no surrogate member` | The deployment snapshot's `surrogateMemberKeys` is empty for a body that reads no member. |
| `lens-advertisement.spec.ts` — `an override reading a member only through a scalar subquery still records it` | The same derivation records a member the body reads indirectly — the case that would be wrongly dropped if the filter were ever re-implemented over the snapshot's `relationBacking`. |

The last two are a **deviation from the implement ticket**, which specified "No test" for the surrogate arm on the grounds that nothing reads `surrogateMemberKeys` from a real deploy. That is an argument about existing coverage, not about the test's value: the filter is new branching logic whose wrong answer is silent (a `@quereus/sync` peer wrongly exempts a basis relation from retirement) and invisible to every other test in the repo. Two cases, pinning the two edges. Cut them if you disagree.

### Verification actually run

Both logic blocks were run against the pre-change readers (by temporarily restoring the two `slot.advertisement?.storage?.members` reads) and fail there exactly as the implement ticket predicted; both pass after. Block B was extracted to a scratch file for that run because the suite bails on the first failure; the scratch file was deleted.

- `yarn workspace @quereus/quereus test` — **11344 passing, 23 pending, 0 failing**.
- `yarn workspace @quereus/quereus lint` — clean (eslint + the test-file `tsc` pass).
- `yarn workspace @quereus/sync test` — **879 passing**, run because `surrogateMemberKeys` is consumed there.
- `yarn workspace @quereus/quereus typecheck` — clean.
- Not run: `yarn test:store`. The implement ticket argued the new logic file needs no store-mode exclusion (the store module returns tag-derived advertisements too, and `51-lens-foundation.sqllogic` already runs tag-declared lenses in both modes); that argument was not re-verified by running it.

## Gaps and findings a reviewer should weigh

**The computed-column edge case resolves differently than the implement ticket anticipated.** The ticket asked for one run of an override that *computes* a logical column from a member (`select c.id, c.a + 0 as a, e.b from … left join …`) with a logical check over that column. Run: the deploy is **refused outright**, tagged and untagged alike, with `lens.unrealizable-constraint — check 'la' on 'T' references column 'a', which has computed lineage (no write path)`. So attribution never comes into play for a computed column, and the ticket's worry (that the tagged lens might have enforced the rule before the change and stop after) cannot arise — nothing deploys either way. The ticket's prediction about `joinBodyColumnOwners` leaving a computed output unattributed is still true of the code; it is just unreachable from a constraint, because the prover refuses first.

**Two shapes verified by probe rather than by a kept test.** The implement ticket covered these "by inspection"; I ran each once as a scratch logic file and deleted it. Both passed after the change:

- *Sparse* override joining the members (`select c.id, c.a from T_core c left join T_ext e …`, `b` gap-filled) with all three constraints — all enforced, insert and update.
- The same with an **inner** join — all enforced.

No test was kept for either: both ride the same reader and the same write path as block B, which is tested. If a reviewer wants one of them pinned, the sparse form is the better candidate (it is the one where gap-fill supplies a column from a relation the projection never names).

**A user-visible message changed for overrides that join the members.** A violated row-local check on such a lens now reads `lens:la (NEW.a < 1000)` where it previously read `lens:la (__lens_new__main__t_core.a < 1000)`. No test asserted the old spelling (the full suite is green), and the per-member correlation assertions at `lens-put-fanout.spec.ts` l.2971-2972 are on a slot with no override, so they are unaffected. Flagging it because it is the only externally visible change beyond "rules now fire".

**`memberSharedKeyColumnResolver` is a no-op change today.** Its only caller chain starts at `requireLensLogicalRowAddress`, reached on member fan-out paths only, so an override never gets there. Changed anyway so a future caller cannot reintroduce the bug by reusing it. Worth a reviewer's eye on whether that is the right call or dead-weight churn.

**Future slot construction sites must leave `decomposition` undefined.** The only `LensSlot` literal in the tree is the one in `deployLogicalSchema`. The backlog ticket `feat-lens-reads-members-while-writing-the-whole-row-relation` would add a second (its write slot), and it must not set the field. There is no guard enforcing this — the field being optional makes the safe default the easy one, which is the reason it was shaped that way rather than as a required discriminant.

## Docs updated

- `docs/lens-constraints.md` § Which member op a constraint rides — member attribution applies only to the synthesized member join; an authored body is attributed to what it reads, and *why* the advertisement is deliberately not consulted. § Row-local — the per-member correlation is the member-join body's, and an override joining the members keeps `NEW` (with the envelope-check reason).
- `docs/lens-default-mapper.md` § Override composition with an advertisement — a new bullet stating that an override's body is whatever its author wrote and the constraints are enforced on it as for an unadvertised table. § The whole-row relation — the paragraph claiming that slot drops its advertisement because "every reader of one takes it to mean the body is the member join" was made false by this change; it now gives the reason that survives (introspection describes what the lens addresses) and says the write/proof readers key on `decomposition`.
- `docs/lens.md` § `quereus_effective_lens` — for an override, the two advertisement columns describe storage, not what the body reads; `effective_sql` is the surface that shows the body.
- The matching stale comment in the compile loop's whole-row branch, and the module-advertisement-resolution section header (which still said synthesis had not landed), were reworded the same way.
