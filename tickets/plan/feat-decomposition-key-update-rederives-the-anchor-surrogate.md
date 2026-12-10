description: A lens UPDATE that changes a column the split table's hidden row number is computed from currently fails to plan with a confusing error. It should plan, and when the recomputed row number differs from the stored one, the row should move to the new number rather than keep the old one.
architecture: docs/lens.md#the-put-fan-out
files:
  - packages/quereus/src/planner/building/update.ts  # ~line 300: buildNotNullDefaults over the target's NOT NULL columns, built eagerly for REPLACE substitution
  - packages/quereus/src/planner/building/constraint-builder.ts  # buildNotNullDefaults: `new.<col>` resolves only through `defaultRowContextScope`, which only the INSERT fan-out threads
  - packages/quereus/src/planner/mutation/decomposition.ts  # ~line 117: "UPDATE of a shared-key column ... stays rejected"
  - packages/quereus/src/planner/building/view-mutation-builder.ts  # buildDecompositionInsert: the per-row surrogate envelope this would reuse
  - docs/lens.md  # § The `put` fan-out (UPDATE bullet ends "A shared-key (identity) write stays rejected")
tradeoffs: Only a decomposition whose anchor surrogate default reads another column of the row needs this; the one known module (Lamina) stops reaching the fan-out once it names its whole-row relation (bug-decomposition-write-skips-whole-row-table-checks), which leaves no known caller, and the update can be refused with a clear message instead.
----
Filed from Lamina's board (`debt-lens-reparent-of-extension-row-must-re-key`). Measured on the published `@quereus/quereus` 5.9.0.

Update 2026-12-09: `bug-decomposition-write-skips-whole-row-table-checks` (implement) lets a module name the table that presents a decomposition's rows whole; a lens write to such a table is then ordinary DML on that table and never reaches the fan-out. Once Lamina sets the field, `update app.user_profile set user_id = 2 where user_id = 1` is a key update of `user_profile` itself, and re-keying the hidden id is Lamina's own business inside that update. The requested behaviour below then applies only to a decomposition that names no whole-row relation and whose anchor surrogate default reads another column of the row; no such module is known. The eager `buildNotNullDefaults` failure on a direct UPDATE of a table whose NOT NULL default reads `new.<col>` (§ What happens) is independent of this and stays reproducible.

## Setting

A decomposition's shared key can be a hidden surrogate whose value comes from the anchor key column's declared `default` (docs/lens.md § The Default Mapper, "A surrogate is supplied at insert by the declared default"). Lamina uses this for an **extension table**, one whose primary key is exactly a foreign key to one parent (`user_profile(user_id primary key references users(id))`). Its anchor member's surrogate default reads the parent's surrogate by the row's own foreign-key value:

```sql
-- anchor member user_profile__col_user_id ("rowId" not null default …, value)
default (select h0."rowId" from users__col_id as h0 where h0."value" = new."user_id")
```

so an extension row is stored under its parent's hidden id. Lamina relies on one invariant: a row at a parent's hidden id extends that parent.

## What happens

Lamina-backed, logical schema `app { table users { id integer primary key, name text not null } table user_profile { user_id integer primary key, bio text null } }` over the two basis tables above:

```sql
insert into app.users values (1, 'Alice'), (2, 'Bob');
insert into app.user_profile values (1, 'a-bio');
update app.user_profile set user_id = 2 where user_id = 1;
-- Error: new.user_id isn't a column
```

The same error refuses a direct UPDATE of the member relation (`update user_profile__col_user_id set value = 2 where value = 1`). A non-key UPDATE (`set bio = …`) plans and commits.

Cause: the UPDATE builder calls `buildNotNullDefaults` for every NOT NULL column of the target (`update.ts` ~line 300, for REPLACE substitution). For the anchor member that includes the surrogate column, whose default reads `new."user_id"`. That name resolves only through `defaultRowContextScope`, which only the decomposition INSERT fan-out supplies, so building it in UPDATE context throws.

## Requested behaviour

When an UPDATE through a decomposition assigns a logical column that the anchor key column's declared default reads as `new.<col>`:

- Re-evaluate that default for the post-update row, in the same scope the INSERT fan-out gives it (the produced logical row's columns as `new.<col>`; any subquery sees pre-statement state, as on insert).
- Equal to the row's current shared key: update in place, as today.
- Different: the row's identity changed. Delete the row's member rows at the old shared key and insert the post-update logical row at the new key through the INSERT fan-out (anchor first, optional members by presence). The module sees ordinary member deletes and inserts.
- NULL: refuse the row the way an INSERT's NULL surrogate is refused (the anchor's NOT NULL key).

This lifts the "UPDATE of a shared-key column stays rejected" boundary only for a key the default derives. A shared-key column the user assigns directly stays rejected.

### Why not in place

A fix that only stops building the default eagerly would plan this UPDATE in place: the anchor member rewrites `value` at the old surrogate. For Lamina the row then sits at the old parent's hidden id while naming the new parent. A later insert of the old parent's extension derives that id and is refused as occupied on this install, and merges with the moved row on an install that syncs it. Lamina would have to refuse such an update module-side. If in-place is preferred for other reasons, please say so on this ticket; Lamina will then refuse the key change itself.

## Edge cases

- **Swap within one statement:** `update app.user_profile set user_id = case user_id when 1 then 2 else 1 end`. Each row's new key is the other's old one. Per-row delete-then-insert collides with the other row's still-present member rows; all of the statement's deletes must run before its inserts (or the per-row order must otherwise tolerate it).
- **Target already taken:** moving onto a parent that already has an extension row derives an occupied key. That must fail as a duplicate-key insert does, not overwrite.
- **Parent-side `on update cascade`:** when lens foreign-key actions reach a decomposition parent, a parent key change cascades into exactly this kind of child UPDATE. The parent keeps its surrogate, so re-evaluation gives the same key and the child updates in place. Both cases take one path and land correctly.
- **Composite keys:** the shared key is single-column today, so the derived default yields one value. Nothing changes here.
- **RETURNING** through a decomposition is already rejected, so a moved row needs no re-query.

## How Lamina will check it

`packages/lamina-quereus-test/src/pk-is-fk-anchor-default-e2e.test.ts` (Lamina repo) pins the plan-time refusal in two arms (*reparent UPDATE (existing target parent) is rejected at plan time*, and the missing-parent twin). After the range bump they become: the moved row lives at the new parent's id, the old parent's id reads free, and a later insert of the old parent's extension co-locates there; a missing parent is refused.
