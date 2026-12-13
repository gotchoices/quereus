description: Deleting a row from a logical (lens) table that another logical table references with ON DELETE RESTRICT succeeds when the referenced table is stored across several basis tables, leaving the referencing row pointing at nothing; cascades are skipped the same way. Decide whether the engine should enforce these keys there or refuse to deploy them.
architecture: docs/lens-constraints.md#foreign-key
files:
  - packages/quereus/src/runtime/foreign-key-actions.ts (`assertLensRestrictsForParentMutation` ~896, `executeLensForeignKeyActions` ~646, `resolveLensFkParentReferencedValues` — the runtime RESTRICT pre-check and cascade walker, both keyed on one basis table)
  - packages/quereus/src/planner/mutation/lens-enforcement.ts (`collectLensParentSideForeignKeyConstraints` ~1284 — the plan-time deferred `NOT EXISTS`)
  - packages/quereus/src/schema/lens-fk-discovery.ts (`buildLensBasisFkGate` ~415, `basisFksOverriddenByDivergentLensFk` ~480, `logicalToBasisColumnMap`, `mappedFkBasisPairs`, `unenforceableLogicalFkDiagnostics` — the deploy refusal)
  - packages/quereus/src/schema/lens-prover.ts (`resolveSlotBasisSource` ~387 — returns a table only for a single-table body)
  - packages/quereus/src/planner/building/view-mutation-builder.ts (`buildViewMutation` — every fan-out base op already carries `lensRouted`)
  - packages/quereus/src/planner/mutation/decomposition.ts (`decomposeDelete` ~704 — members first, anchor last)
  - packages/quereus/src/planner/mutation/multi-source.ts (`decomposeDelete` ~2680, `chooseDeleteSides` — a join delete may remove one side only)
  - packages/quereus/test/lens-enforcement.spec.ts (~1870 and ~2391 — two tests that pin the skip as "a documented no-op")
  - docs/lens-constraints.md (§ Foreign key; § Which member op a constraint rides; § Current limitations)
repro: verified
needs: decision
question: When a logical table referenced by a logical foreign key is stored across several basis tables, should the engine enforce the key's delete/update actions or refuse to deploy the key?
options:
  - A: Enforce through the decomposition's anchor table when the referenced columns live there; refuse at deploy every other multi-table parent (joins, keys spread over several members). → implement
  - B: Enforce at the logical row for every multi-table parent: capture the affected logical rows once before the basis writes, check and cascade from them. → plan
  - C: Refuse at deploy every logical foreign key whose referenced table reads more than one basis table. → implement
recommend: B — only a logical-row capture covers Lamina's composite keys (one basis table per column) and one-sided join deletes; A refuses those.
if-nothing: A delete or update through such a lens keeps orphaning referencing rows without an error. A module that names a whole-row relation for the table is not affected (its default lens reads one table); Lamina will not be once it sets the field.
reversible: yes — enforcement can be narrowed or swapped for a deploy refusal later; no stored data or format depends on it.
confidence: low — turns on whether composite-key and join-parent foreign keys matter enough now to pay for B over the smaller A.
checked: 2026-12-09
decision: B
decision-note: A foreign key's delete and update actions should be enforced, even when the referenced table is stored across several basis tables.
decided: Nathan Allan, 2026-12-12
----
Blocked category: the architecture contradicts itself. docs/lens-constraints.md § *Which member op a constraint rides* says parent-side foreign-key obligations are enforced "single-source-spine only — a multi-source or decomposition parent … routes nothing", and two tests pin that as a documented no-op; § *Foreign key* of the same document (and docs/sql-constraints.md § 7.6, *When a foreign key cannot be enforced*) says "a logical FK that cannot be checked is never skipped". Unblocked by choosing one of the options above; each option's section below is written so the stage it routes to can start from it.

Found from Lamina's board during its move to Quereus 5.8.0 (Lamina ticket `quereus-lens-restrict-skips-a-decomposition-parent`, observed in corpus file `41.16-fk-unenforceable.sqllogic` § C2 with lens writes enabled; the memory module passes the file because there every default lens reads one basis table).

Update 2026-12-09: `bug-decomposition-write-skips-whole-row-table-checks` (implement) lets a module name the table that presents a decomposition's rows whole (`StorageShape.rowRelation`). The default lens of such a table then reads and writes that one table, so it is a single-table parent and its logical foreign keys act on both sides (checked by emulation: cascade, restrict and set null behave as for a table stored whole). Once that lands and Lamina sets the field, Lamina is no longer affected by this ticket: the "over Lamina" statements below (the last sentence of *History*, the composite-key edge case under option A, and option C's cost) then describe only a module that advertises a decomposition without naming a whole-row relation. What stays open is a join parent and a decomposition with no whole-row relation (every tag-declared one). The argument for B in `recommend` rested partly on Lamina's composite keys; weigh it again for the two remaining shapes. That work landed on 2026-12-11 (`ticket(implement): bug-decomposition-write-skips-whole-row-table-checks`), with the three parent-side actions pinned for a whole-row parent in `packages/quereus/test/lens-whole-row-relation.spec.ts`; nothing else about this ticket changed.

## Terms

- **Lens / logical table**: a table declared in a `declare logical schema`, stored through a lens body (a select over basis tables).
- **Parent / child**: the logical table a logical foreign key references, and the one that declares it.
- **Multi-table parent**: a parent whose lens body reads more than one basis table. Two shapes: a user-written **join** body (`view parent as select … from y.pa join y.pb …`), and a **decomposition** — a storage module advertises that each logical row is stored across several member tables, one of which is the **anchor** (the member whose row existing means the logical row exists; a logical delete deletes it last). Lamina advertises every table as a decomposition with one member per column, stitched by a hidden row-id key, the primary-key column's member being the anchor.
- **Parent-side actions**: what a delete or update of a parent row does to referencing child rows — RESTRICT (refuse), CASCADE, SET NULL, SET DEFAULT.

## Reproduction (bare engine, verified 2026-12-01 at v5.8.0)

Join parent, memory module only:

```sql
pragma foreign_keys = true;
create table PA (px integer primary key);
create table PB (px integer primary key, py integer);
create table C (id integer primary key, pid integer null);
declare logical schema lb { table parent (px integer primary key, py integer null) }
  declare lens for lb over main { view parent as select a.px, b.py from main.PA a join main.PB b on a.px = b.px };
apply schema lb;
declare logical schema la { table child (id integer primary key, pid integer null,
  constraint fk_pid foreign key (pid) references lb.parent on delete restrict) }
  declare lens for la over main { view child as select id, pid from main.C };
apply schema la;
insert into main.PA values (1), (2); insert into main.PB values (1, 1), (2, 2);
insert into la.child values (10, 1);
delete from lb.parent where px = 1;
-- expected: error … violates RESTRICT
-- actual:   succeeds; PA and PB lose px = 1, la.child still holds (10, 1)
```

Decomposition parent: the same logical schemas over a memory module subclass that advertises `lb.parent` as anchor `main.P_core (px integer primary key)` (columns `px`) plus optional member `main.P_y (px integer primary key, py integer)` (columns `py`), `logical-tuple` shared key `px` on both — the `AdvertisingModule` / `split()` pattern in `test/lens-row-local-null-write.spec.ts`. With `on delete restrict`: `insert into la.child values (12, 777)` is refused (`CHECK constraint failed: lens:fk:fk_pid` — the child side works), but `delete from lb.parent where px = 1` succeeds and the child keeps `pid = 1`. With `on delete cascade`: the delete succeeds and the child row is not deleted.

## Cause

Every parent-side site finds "the logical parent this basis write belongs to" through `resolveSlotBasisSource` (`schema/lens-prover.ts`), which returns a table only when the parent's compiled body has exactly one `from` item. For any multi-table parent it returns `undefined`, and each site skips silently:

- `collectLensParentSideForeignKeyConstraints` (`planner/mutation/lens-enforcement.ts`) returns `[]`, so no deferred `NOT EXISTS` rides the delete.
- `buildLensBasisFkGate` (`schema/lens-fk-discovery.ts`) leaves the parent's basis tables out of the gate, so `assertLensRestrictsForParentMutation` and `executeLensForeignKeyActions` (`runtime/foreign-key-actions.ts`) return at their first line; their slot scans would skip the slot anyway (`if (!basis) continue;`, commented "never matches (documented boundary)").
- `basisFksOverriddenByDivergentLensFk` skips it the same way.

The fan-out base ops are already marked `lensRouted` (`buildViewMutation` passes `isLensWrite` to every `buildBaseOp`), so the runtime hooks do run for each member write; they find no parent to act for.

## History: deliberate, then contradicted

- `ticket(plan): lens-parent-side-fk-enforcement` scoped the first version to a single-table parent ("its `OLD.*` is one basis row … same limitation the child-side and row-local classes carry. Document; assert a multi-source parent does not crash"); `ticket(plan): lens-parent-side-fk-cascade-actions` carried the same boundary to cascades.
- Since then the child-side and row-local classes were extended to decompositions (per-member routing by owning relation; logical-row re-reads for row-local CHECK, with a loud refusal — `lens-row-local-unenforceable` — where no row address exists). The parent side was not.
- `debt-lens-logical-fk-arity-mismatch-silently-unenforced` established "never skipped" for keys that cannot be checked; its review re-read multi-table parents and kept them as "documented boundaries, not defects".

So the skip is an explicit, tested boundary, and it now contradicts an explicit rule in the same document. Over Lamina it means no logical foreign key is enforced on the parent side at all.

## Option A — enforce through the anchor, refuse the rest (→ implement)

**Rule (for docs/lens-constraints.md § Foreign key):** parent-side actions are enforced on the parent's **write spine** — the one basis relation whose write row carries every referenced column, written once per logical row: the single basis table of a single-table body, or the anchor of a decomposition. A logical foreign key whose referenced columns are not all on the spine, or whose parent is a join, is refused at `apply schema` (`lens.unrealizable-constraint`), and a delete/update through such a parent raises at plan time if it is reached anyway (a parent re-applied after the child deployed).

Design constraints:

- Add one helper, `resolveParentFkSpine(slot, schemaManager)` → `{ table, columnMap }` (logical column → spine basis column) or `undefined`, and use it at **every** parent-side site listed under *Cause* plus `mappedFkBasisPairs` / `resolveLensFkParentReferencedValues`. Do not keep `logicalToBasisColumnMap(parentSlot)` at a parent-side site: over a decomposition it reads compiled-body column names, which can name a sibling member's column that the anchor also spells (every `logical-tuple` member carries the key column).
- Decide "is this slot a decomposition" in one place: move `decompositionStorage`'s predicate (`planner/mutation/propagate.ts`: no override, advertisement role `primary-storage`) into `schema/` and have `propagate.ts` call it — `schema/` must not import the planner.
- The spine's column map comes from the anchor member's plain-column mappings, plus, for a `logical-tuple` shared key, the logical key columns → the anchor's `keyColumnsByRelation` columns. A non-column `basisExpr` is not on the spine.
- The plan-time `NOT EXISTS` must carry `referencedWriteRowRelations` naming the anchor, so `constraintsForOp` puts it on the anchor op only; the bare-name fallback would put it on every member that spells the key.
- Refusal reuses `unenforceableLogicalFkDiagnostics` and `raiseUnenforceableLogicalParentFk`; one message for both.

Edge cases: RESTRICT and each propagating action on DELETE (reproduction test); UPDATE of a referenced non-key column held on the anchor (anchor UPDATE carries OLD/NEW; a shared-key update is already refused by `decomposeUpdate` in `decomposition.ts`); a referenced column on an optional member (refused); a composite key spread over per-column members — every Lamina composite key (refused); `foreign_keys = off` (no change); the members-first delete order (the pre-check runs before the anchor delete, after sibling members are gone — a RESTRICT failure aborts the statement, inspect that the statement rollback restores the members); the gate must include the anchor table so non-lens writes keep their one-`Set.has` cost; a basis-direct write to the anchor bears no logical action (`lensRouted` false, unchanged). The two no-op tests at lens-enforcement.spec.ts ~1870 / ~2391 change to assert the refusal for the join parent.

Cost: one helper and its use at about eight sites, one deploy rule, two rewritten tests and one reproduction test. Variant: take A now and file B as a `feat-` for later; B would then retire the anchor routing.

## Option B — enforce at the logical row (→ plan)

**Principle:** a logical foreign key's parent-side actions are a fact about logical rows, so they run on the logical row image, not on one basis row. For a write through a multi-table parent, the view mutation captures the referenced columns of every affected logical row once, before any basis write (OLD values; for UPDATE, the post-write values re-read by captured identity, as the multi-source UPDATE `returning` already does); RESTRICT is checked against the logical child from the captured OLD values before the basis writes, and cascades are issued through the child view after them, once per logical row.

What plan has to settle: where the capture lives (the `identityCapture` substrate `buildViewMutation` already materializes for multi-source and decomposition UPDATE is the obvious carrier; decomposition DELETE has none today); how the logical-row steps compose with the transitive RESTRICT pre-walk (`assertTransitiveRestrictsForParentMutation`) and the divergent-basis-action suppression, both keyed on basis rows; whether the single-table spine moves to the same seam (one path for every shape) or keeps its per-basis-row hooks; the statement-level batching in `runtime/fk-statement-batch.ts`. It also covers a key spread over several members, a one-sided join delete (`chooseDeleteSides`), and gives the dropped multi-member child-side foreign key (§ Current limitations, third bullet — the same class of silent skip on the child side) a seam to move to.

Cost: a plan ticket and probably two or three implement tickets.

## Option C — refuse every multi-table parent (→ implement)

**Rule:** parent-side actions are enforced on a single-table parent only; a logical foreign key whose parent reads more than one basis table is refused at `apply schema` (`lens.unrealizable-constraint`), with the plan-time raise as backstop. Same refusal sites as option A without the spine. Small, but over Lamina every logical foreign key — child side included, which works today — stops deploying, and `41.16-fk-unenforceable.sqllogic` § C2 fails at `apply schema lfk_a` there.

## Test (all options)

The reproduction is the one required new test, beside the parent-side cases in `test/lens-enforcement.spec.ts`: the decomposition parent above, `delete from lb.parent where px = 1` → `violates RESTRICT` under A and B (`lens.unrealizable-constraint` at `apply schema la` under C), and with `on delete cascade` the child row is gone under A and B. The two tests that pin the no-op change to the chosen contract.
