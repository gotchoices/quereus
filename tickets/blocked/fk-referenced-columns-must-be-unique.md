description: Quereus lets a foreign key point at parent columns that are not unique, which the SQL standard and SQLite both refuse; decide whether to refuse it too, since several cascade behaviours are only ill-defined because of it.
architecture: docs/sql-constraints.md#76-foreign-key-constraint
files:
  - docs/sql-constraints.md (§ 7.6 FOREIGN KEY, "Actions run after the statement's own rows")
  - packages/quereus/src/runtime/fk-statement-batch.ts (`chunkedMovesRematch`, the `NOTE:` in `flushCascadeUpdate`)
needs: decision
question: Should a foreign key be refused when its referenced columns are not the parent's primary key or covered by a UNIQUE constraint?
options:
  - A: Refuse such a key with a clear error, as the SQL standard and SQLite do; document the rule in § 7.6. → plan
  - B: Keep accepting it; document that each child follows the first parent row (in statement order) that held its old key. → implement
recommend: A — a child cannot identify one parent row otherwise, and refusing it removes the slow cascade fallback's main trigger.
if-nothing: Non-unique keys stay accepted with undocumented semantics; a large re-key of one takes the quadratic cascade path (about 53 s at 10,000 rows).
reversible: costly — schemas that declared such keys would need their parent column made unique before they load again.
confidence: low — turns on whether any user schema relies on non-unique references, which could not be checked.
checked: 2026-11-30
----
Blocked category: the specification is silent. § 7.6 of docs/sql-constraints.md never says whether the referenced columns must be unique, and the engine accepts `create table c (pc integer references p(code))` where `p.code` is an ordinary column.

## Why it matters now

The review of `fk-on-update-cascade-batch-mapping` measured what a non-unique referenced column does to ON UPDATE CASCADE:

- With `p(id integer primary key, code integer)`, a child `references p(code) on update cascade`, and `update p set code = code + 1` over every row, a later row's old `code` equals an earlier row's new `code`. The batched cascade detects this (`chunkedMovesRematch`) and sends the whole mapping as one statement whose CASE is tried branch by branch for every child: correct, but quadratic — 53 s for 10,000 rows and 242 s for 20,000 on the memory module.
- The row-by-row path (still used for some statement shapes) moves those children again and again; the implementer saw it pile the children onto the last key and overflow the stack at 2,000 rows.
- Two parent rows holding the same `code` give a child no single parent: on re-key, it follows whichever row the statement reached first.

The SQL standard requires the referenced columns of a foreign key to be a primary key or unique constraint. SQLite accepts the declaration but raises "foreign key mismatch" when the key is enforced.

## Option A — refuse

Refuse at declaration (or, like SQLite, at the enforcement seam for a parent declared later), with an error naming the key and the parent columns. Open design point for the plan stage: whether a UNIQUE constraint under a stricter collation than the foreign key's own comparison (a BINARY unique column referenced through a NOCASE key) counts as unique. That case is the other way to reach the overlap path, and is pinned by section 4 of `41-fk-cascade-conflict-and-self-ref.sqllogic`.

## Option B — keep accepting

Document the semantics in § 7.6: a child matches every parent row holding its key; on delete it goes with the first such row the statement removes; on re-key it follows the first such row, once. The tripwire `NOTE:` in `flushCascadeUpdate` already covers the performance side.
