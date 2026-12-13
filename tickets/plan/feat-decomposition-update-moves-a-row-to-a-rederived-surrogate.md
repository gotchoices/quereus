description: When a logical table is stored split across several tables under a hidden row number, and that row number is computed from one of the row's own columns, changing that column leaves the row filed under its old number. This would recompute the number and move the row to its new home instead.
prereq: not-null-default-built-only-where-replace-can-substitute
architecture: docs/lens-default-mapper.md#update
files:
  - packages/quereus/src/planner/mutation/decomposition.ts  # the UPDATE fan-out; the accepted-tradeoff NOTE near the shared-key rejection (~990) records today's decision
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildKeyDefault (~1503) evaluates the surrogate default in the envelope's logical-name scope; buildDecompositionInsert (~1330) is the per-row insert envelope a move would reuse
  - docs/lens-default-mapper.md  # the UPDATE and Current limitations sections
tradeoffs: It needs the statement-wide delete-before-insert ordering the fan-out's Current limitations already defers onto absent snapshot-consistent multi-member execution, it makes a column DEFAULT behave like a generated column only when the write arrives through the lens, and no module is known to need it — the one that asked now takes such writes as ordinary DML on a whole-row relation instead.
----
Promoted from `backlog/` to `plan/` by Nathan Allan, 2026-12-12: Lamina's `debt-lens-reparent-of-extension-row-must-re-key` waits on it, and it is to be planned now rather than left declined. The plan stage weighs the objections under *Why it is not being built now* against that and settles the items under *What would have to be settled first*.

Filed from Lamina's board (`debt-lens-reparent-of-extension-row-must-re-key`), originally measured on the published `@quereus/quereus` 5.9.0, then re-planned here and split: the plan-time failure that made the write unplannable at all is `not-null-default-built-only-where-replace-can-substitute`, which lands the write **in place**. This ticket is the remaining capability — moving the row — which was considered and declined for now.

## What is asked for

A decomposition's shared key can be a hidden surrogate whose value comes from the anchor key column's declared `default`. Some modules write that default so it derives the key from the row's own data — for an extension table whose primary key is a foreign key to one parent, the surrogate is looked up from the parent by the row's foreign-key value:

```sql
-- anchor member, "rowId" not null default …
default (select h0."rowId" from users__col_id as h0 where h0."value" = new."user_id")
```

so an extension row is stored under its parent's hidden id, and the module relies on "a row at a parent's hidden id extends that parent".

The request: when an UPDATE through such a decomposition assigns a logical column the anchor key column's default reads as `new.<col>`,

- re-evaluate that default for the post-update row, in the same scope the INSERT fan-out gives it (the produced logical row's columns as `new.<col>`; any subquery sees pre-statement state, as on insert);
- equal to the row's current shared key — update in place, as today;
- different — delete the row's member rows at the old shared key and insert the post-update logical row at the new key through the INSERT fan-out (anchor first, optional members by presence), so the module sees ordinary member deletes and inserts;
- NULL — refuse the row the way an INSERT's NULL surrogate is refused (the anchor's NOT NULL key).

## Why it is not being built now

- **It overloads `default`.** A column DEFAULT is an insert-time value source, which is what the fan-out implements (evaluated once per produced row at the envelope) and what `default` means elsewhere in SQL. Re-deriving it on UPDATE makes the column behave like a generated column — a different declaration with different rules — and only when the write arrives through the lens, since a direct UPDATE of the member relation can never do the move.
- **It needs deferred substrate.** The cases below require all of a statement's member deletes to run before any of its inserts. That is the snapshot-consistent multi-member base-op execution the fan-out's Current limitations section already defers onto, and a within-statement key swap cannot be made correct by per-row ordering alone.
- **No known caller.** The module that asked can now name the table that presents a decomposition's rows whole (`StorageShape.rowRelation`), after which a lens write is ordinary DML on that one table and never reaches the fan-out — the doc says plainly that a shared-key update is then just DML on one table. Re-keying the hidden id becomes the module's own business inside that update.
- **The move is already expressible.** A `delete` followed by an `insert` through the logical table does exactly this, with the caller choosing the statement order.

Today's behaviour instead: the write lands in place, the stored surrogate keeps its original value, and the decomposition stays internally consistent (the logical table reads back the written value). A module that reads the surrogate as a derivation invariant must declare that itself — a CHECK on the member relation, or the whole-row relation above. An accepted-tradeoff NOTE at the fan-out's UPDATE site records this so it is not re-argued.

## What would have to be settled first

- **Swap within one statement.** `update app.user_profile set user_id = case user_id when 1 then 2 else 1 end` gives each row the other's old key. Per-row delete-then-insert collides with the other row's still-present member rows, so every delete of the statement must precede every insert.
- **Target already taken.** Moving onto a parent that already has an extension row derives an occupied key. It must fail as a duplicate-key insert does, not overwrite. (This is what the in-place behaviour already produces today, as `UNIQUE constraint failed` on a later insert deriving that key.)
- **Parent-side `on update cascade`.** When lens foreign-key actions reach a decomposition parent, a parent key change cascades into exactly this kind of child UPDATE. The parent keeps its surrogate, so re-evaluation gives the same key and the child updates in place — both cases must take one path and land correctly.
- **Composite keys.** The shared key is single-column today, so the derived default yields one value; nothing changes here until composite keys land.
- **RETURNING** through a decomposition is already rejected, so a moved row needs no re-query.

## If it is ever picked up

The originating report named the check on the requesting side: `packages/lamina-quereus-test/src/pk-is-fk-anchor-default-e2e.test.ts` (Lamina repo) currently pins the plan-time refusal in two arms, which would become "the moved row lives at the new parent's id, the old parent's id reads free, and a later insert of the old parent's extension co-locates there", plus the missing-parent refusal.
