description: When a row of a split table moves to a recomputed hidden row number, a column the logical table does not expose is re-created empty at the new number, so its stored value is silently lost; the move should carry that value across.
architecture: docs/lens-default-mapper.md#re-deriving-a-surrogate-shared-key
files:
  - packages/quereus/src/planner/mutation/decomposition-rekey.ts  # assertMoveCoversMemberColumns (~504) admits a nullable no-default uncovered column; registerRekeyCapture (~167) builds the capture the move inserts read; buildRekeyMoveInsertOps (~405)
  - docs/lens-default-mapper.md  # § Current limitations, "A re-key move over a member column the logical row cannot reach" (~179)
tradeoffs: Carrying the values means the up-front capture also reads every member row that holds a basis-only column, keyed by the old key, which costs one extra join per such member on every re-keying UPDATE; a maintainer could instead refuse the move whenever any member column is uncovered, which is cheaper but makes a re-keying UPDATE through an older, narrower logical schema fail outright.
----
Filed from the lamina board (lamina ticket `debt-lens-reparent-of-extension-row-must-re-key`, implement stage, 2026-12-15). Lamina now declares `SharedKey.derivation: 'row-derived'` on its one-to-one extension tables and records this as a known gap on its side.

## What goes wrong

A `row-derived` re-key moves a row by deleting its member rows at the old key and inserting the post-update **logical** row at the new key (`buildRekeyMoveInsertOps`). A member column no logical column backs (a "basis-only" column) cannot be carried that way. `assertMoveCoversMemberColumns` refuses the move when such a column is NOT NULL or declares a default, because the insert would replace its stored value with a base default. It admits the column when it is nullable with no default, and the moved row then reads NULL there. § Current limitations states this: "a basis-only column does not survive a move."

That admission loses data whenever the column held a value. The docblock of `assertMoveCoversMemberColumns` gives the reason the NOT NULL case is refused ("wrong for a move, where the row already had a value there: the move would silently replace it"), and the same reason applies to a nullable column holding a value: NULL replaces it.

The shape is ordinary in a module whose basis outlives its logical schemas. Lamina registers one `(rowId, value)` member per basis column, every value column nullable unless the basis column is NOT NULL, none with a default. A logical schema deployed before a basis column was added does not declare it, and an older client still writes through it.

## Reproduction (verified 2026-12-15, `@quereus/quereus` 6.3.0, through Lamina with lens writes on)

```sql
create table users (id integer primary key, name text not null);
create table user_profile (user_id integer primary key, bio text null, extra text null,
  constraint fk_user foreign key (user_id) references users(id));
declare logical schema app {
  table users { id integer primary key, name text not null }
  table user_profile { user_id integer primary key, bio text null }   -- no `extra`
}
declare lens for app over main { }
apply schema app;
insert into app.users values (1, 'a'), (2, 'b');
insert into app.user_profile values (1, 'bio');
update main.user_profile set extra = 'kept' where user_id = 1;
update app.user_profile set user_id = 2 where user_id = 1;   -- re-keys: the row moves to users(2)'s id
select user_id, bio, extra from main.user_profile;           -- (2, 'bio', null): 'kept' is gone
```

The same update with `extra` declared `not null` is refused at plan time ("member 'user_profile__col_extra' column 'value' is not reachable from the logical row …"), as the limitation describes.

## Expected

A re-key move leaves every basis-only member column holding the value it held before the move. Two acceptable shapes:

- **Carry it (preferred).** The capture also reads each basis-only column's current value, by the old key, before any write, and the move insert writes it at the new key. An optional member whose only values are basis-only columns is materialized exactly when one of them is non-null, as the presence gate does for covered columns.
- **Refuse it.** Treat a nullable no-default uncovered column like a NOT NULL one: refuse the move at plan time. Simpler, but a re-keying UPDATE through a narrower logical schema then always fails, even for rows whose basis-only column is NULL.

Either way, § Current limitations loses or rewrites the "does not survive a move" sentence.
