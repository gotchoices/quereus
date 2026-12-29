description: A reference one application-facing table makes to another is silently not checked when the reference is built from two columns that the storage module keeps in separate tables — the write is admitted even though the row it points at does not exist.
architecture: docs/lens-constraints.md#which-member-op-a-constraint-rides
files:
  - packages/quereus/src/planner/mutation/lens-enforcement.ts  # collectLensForeignKeyConstraints l.1135 — the child-side existence check, synthesized in basis terms over the write row; synthesizeLensRowLocalDeferredConstraint l.874 and resolveLensLogicalRowAddress l.723 — the logical-row seam it should move to
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # constraintsForOp l.1776 — the per-member gate that drops it; the unridden-constraint trace at l.386-394
  - docs/lens-constraints.md  # § Which member op a constraint rides; § Current limitations (third bullet)
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a multi-column foreign key whose columns the storage module splits across member tables, so no known composition hits it today; the fix moves a constraint class onto a second seam, and a maintainer may reasonably prefer to keep the documented drop until a real workload produces the shape.
----

# A child-side logical foreign key spanning two decomposition members is dropped

A logical foreign key is enforced on the child side as a deferred existence check synthesized in **basis** terms over the write row (`collectLensForeignKeyConstraints`, `planner/mutation/lens-enforcement.ts` l.1135). On a decomposition write the basis writes are the per-member writes, and `constraintsForOp` (`planner/building/view-mutation-builder.ts` l.1776) rides a synthesized constraint only on an op whose target relation owns **every** write-row column the constraint references. A foreign key whose columns live on two different member tables is owned by no single member op, so it rides none and is not enforced. A debug `log` traces the drop; nothing else reports it. `docs/lens-constraints.md` § *Current limitations* records it as a known gap.

The effect is that an insert or update through such a logical table is admitted with a reference to a parent row that does not exist — the same class of silent non-enforcement that `bug-lens-parent-fk-actions-skip-multi-table-parent` resolved on the parent side.

## Why it is one site, and where it should go

The root cause is the **seam**, not the gate: the check is expressed over the write row, and a decomposition write has no single write row carrying the whole key. The row-local CHECK class already solved exactly this for decompositions by moving to a **logical-row seam** — one deferred re-read of the logical view, addressed by the written row's key (`resolveLensLogicalRowAddress`, `synthesizeLensRowLocalDeferredConstraint`), refusing loudly when no row address exists rather than skipping. The parent-side class has since gained its own logical-row seam for the same reason (`docs/lens-constraints.md` § *Parent-side actions on a multi-table parent*). Carrying the child-side existence check onto one of those seams is the fix: expressed over the logical row, the key's columns are just columns of that row and the member split stops mattering.

Which of the two seams it should use — the deferred logical-row re-read the row-local class uses, or the statement-level capture the parent side uses — is the open design question, and is why this is a backlog item rather than an implement ticket. The deferred re-read looks closer: a child-side foreign key is a commit-time existence check already, and a re-read of the logical child row can carry the whole key with no capture.

## Expected behaviour

An insert or update through a decomposition-backed logical table whose logical foreign key spans member tables is checked against the referenced logical parent, with the same gating (`foreign_keys`) and the same commit-time timing the single-member case already has; a shape that cannot be checked refuses loudly rather than admitting the row.

After `bug-a-lens-rule-that-no-write-can-check-is-accepted-and-ignored` the deploy reports such a foreign key: a warning (`lens.unenforced-constraint`) when the storage module chose the split, an error (`lens.unrealizable-constraint`) when a hand-written join did. The fix here covers both cases and removes both messages for foreign keys.

One case still has no message: a key with a column that the advertisement does not map explicitly (matched by name, or stored as an attribute row). `makeOwningRelationResolver` gives no owner for it, so the deploy cannot tell whether the key spans two tables and stays silent. Read in the source on 2026-12-29, not run.
