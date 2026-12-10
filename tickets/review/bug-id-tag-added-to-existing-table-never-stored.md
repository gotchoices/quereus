description: A stable id tag added to a table or column that already existed used to be silently discarded, so a later rename that relied on it destroyed the object and its data; the id is now written to the catalog, and a declaration that reuses one id twice is refused up front.
architecture: docs/schema-rename-detection.md#tag-drift-detection
files:
  - packages/quereus/src/schema/schema-differ.ts                            # all four code changes
  - packages/quereus/src/schema/catalog-rendering.ts                        # renderTags comment only
  - packages/quereus/src/schema/reserved-tags.ts                            # constant reference in a comment only
  - packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic   # new, four tests
  - packages/quereus/test/declarative-equivalence.spec.ts                   # two comments only; the test is unchanged and passes
  - docs/schema-rename-detection.md
  - docs/sql-alter.md
  - docs/sql-ddl.md
----

# Review: a declared `quereus.id` is stored catalog state

## What changed and why

`quereus.id` is a stable identity tag: when a declared object's id equals the id *stored on* a differently named catalog object, `apply schema` renames that object instead of dropping and recreating it. Rename detection reads that id from the **stored** catalog, but the tag-drift comparison used to exempt it along with `quereus.previous_name` — so declaring an id on an object that already existed produced no diff, stored nothing, and the next declaration that renamed the object by that id was planned as drop + create. The reproduction in the implement ticket loses a table's rows with no error (and, with a foreign-key child in the picture, fails mid-apply with `The schema is partially migrated and could not be restored`).

Four changes, all in `packages/quereus/src/schema/schema-differ.ts`:

- **`RENAME_HINT_KEYS` → `DRIFT_EXEMPT_TAG_KEYS`**, holding only `quereus.previous_name` (the key that genuinely is declaration-only and spent once its rename has run). Exact-key match, no `.toLowerCase()`: a differently cased `"Quereus.Previous_Name"` is an ordinary free-form tag, not a hint, so it must be compared. `quereus.id` is now compared like any other tag, which also makes a *changed* or *removed* id converge.
- **The named-constraint tag loop pairs through `constraintRenames.pairs`** instead of the declared name, so a constraint the same diff renames gets its tag change in the same plan (`RENAME CONSTRAINT` runs in the alter phase before every `SET TAGS`). Without this the tags were left to the *next* apply and `diff schema` straight after `apply schema` was not empty.
- **`assertDeclaredIdsUnique`** (new, beside `findDuplicateDeclaredName`), called from `computeSchemaDiff` for five namespaces right after the materialized-view normalization loop. Refuses a declaration carrying one id on two objects of a kind, *before* anything is paired or planned.
- **The stored-side duplicate throw in `resolveRenames`** now names both holders and pluralizes correctly (it used to render `indexs` and name neither object), and carries a `NOTE:` saying only imperative DDL can reach that state.

## Where to focus the review

- **`assertDeclaredIdsUnique` placement and the kinds it covers.** It is deliberately *not* inside `resolveRenames` — that function is never called for the columns or constraints of a table the diff *creates*, and it returns early under `rename_policy = 'deny'`, which are exactly the cases that could otherwise store a duplicate. Check the five call sites cover the namespaces the differ actually pairs against, and that tables and materialized views sharing one pass is right (the MV normalization loop above folds MVs into `declaredTables`).
- **The `collectDeclaredConstraints` second pass.** The constraint arm calls it with `() => false` ("no column is new") to get every user-named constraint, table-level and inline. `computeTableAlterDiff` runs its own pass with a different `isAddedColumn` predicate that depends on column-rename resolution, so the two cannot share a result. That is a second body-canonicalization pass per declared table on every diff; recorded as a tripwire `NOTE:` at the site rather than optimized, since I measured no magnitude for it. If you think it should be a names-and-tags-only collection instead, say so.
- **Whether the exact-key match is the right call** for `DRIFT_EXEMPT_TAG_KEYS` (it changes behaviour for a mis-cased `previous_name`, which previously was exempt and is now compared). The reasoning is in the constant's doc comment.
- **`desiredTagSet` is unchanged**, so a `SET TAGS` emitted for an id drift also writes a declared `quereus.previous_name`. Accepted consequence, documented: a stored `previous_name` can outlive its removal from the declaration, because its absence is not drift. Nothing ever reads a stored `previous_name`.

## Known gap — found during implementation, filed separately

**The ticket's edge-case claim "renamed by id → `diff schema` is empty" does not hold, and that is not this change's fault.** I measured it and found a pre-existing defect well outside this ticket's scope:

> Every `ALTER TABLE` arm that reaches the owning module reverts **every** tag written after the table was created — table tags, every column's tags, named-constraint tags. `alter table t set tags (owner='tbl'); alter table t add column z integer null` leaves `tags` null.

Root cause named and filed as **`tickets/fix/bug-alter-table-reverts-tags-written-after-create.md`**: tag writes are catalog-only by design, so a module's cached `tableSchema` never learns about them; each `alterTable` arm returns a schema spread from that stale copy, and `carryOntoAlterResult` (`packages/quereus/src/runtime/emit/alter-table.ts:87`) — the existing seam for live catalog state the module does not know about — carries constraint-verification state but not tags. It affects free-form tags identically, so it predates this ticket entirely.

What it means here: a `quereus.id` this change stores is reverted by a later structural ALTER on the same table. Measured concretely — a declaration renaming a table **and** one of its columns by id emits `ALTER TABLE t RENAME TO t2` + `ALTER TABLE t2 RENAME COLUMN v TO w`, and the `RENAME COLUMN` drops the table's stored id, so the re-diff emits `ALTER TABLE t2 SET TAGS ("quereus.id" = 'T')`. `apply schema` self-heals on the following apply and no data is lost; the hazard is the window before it, where a rename declared by that id pairs nothing. **This change is still strictly better than the status quo** (the id is stored at all, where before it never was), but the convergence promise is not durable until that ticket lands. I did not paper over it in the reference docs — they describe the design; the defect lives in its ticket.

Two things in the implement ticket's edge-case table are therefore wrong as written, and the review should not treat them as verified: "the rename keeps the stored tags for table, column, named constraint and materialized view", and "after renaming all six by id, `diff schema` → `[]`". The *first* apply after declaring the ids does converge (verified, below); the rename apply is where it breaks.

## Tests

New file `packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic`, four sections. Each pins a named piece of the specification on branching logic; nothing tests wiring.

| Test | Verifies |
|---|---|
| § 1 Table | The ticket's reproduction. Declaring an id on an existing table emits `ALTER TABLE t1 SET TAGS (…)`; it is readable through `schema()`; the later rename by that id is `RENAME TO` (not drop+create) and `select * from t5` still has the row; re-diff empty. |
| § 2 Column | Same one level down: `ALTER TABLE t ALTER COLUMN v SET TAGS (…)`, then `RENAME COLUMN v TO w` keeps the `10`. |
| § 3 Constraint | D3 — a constraint renamed by `previous_name` while newly carrying an id emits `RENAME CONSTRAINT` **and** `ALTER CONSTRAINT ck2 SET TAGS` in one diff, and re-diffs empty. This is the behaviour the pairing change adds; it fails without it (one apply short). |
| § 4 Declared duplicates | D5 — two existing tables with one id → `Duplicate quereus.id 'X' on declared tables`; two columns of a *not-yet-existing* table → `… on declared columns` (the fresh-create case `resolveRenames` never reaches); a table and its own column sharing an id applies and re-diffs empty (separate namespaces). |

**Before/after confirmed, not assumed.** With `DRIFT_EXEMPT_TAG_KEYS` temporarily flipped back to both keys, § 1 fails at the `diff schema` line (`Row count mismatch. Expected 1, got 0` — the empty diff that is the bug) and § 2 fails the same way when run in isolation. Both pass with the fix. The toggle was reverted; `grep TEMP-PRE-FIX-CHECK` is clean.

Deliberately untested, matching the ticket: the changed-id and removed-id edits (same inequality § 1 exercises — both verified by hand: `SET TAGS ("quereus.id" = 'T9')` and `SET TAGS ()`, each re-diffing empty), the index / view / materialized-view kinds (the same shared `tagsDrifted` comparison — verified by hand, all six kinds in one declaration emit six statements and then re-diff empty), the stored-side message wording, and the refusing module.

## Validation run

- `yarn build` — clean (full monorepo).
- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` type pass).
- `yarn test` — **11318 + 7 workspace suites passing, 23 pending, 0 failing**, `Done in 18m 42s`, exit 0. No pre-existing failures surfaced; `tickets/.pre-existing-error.md` not written.
- `yarn test:store` — **11311 passing, 30 pending, 0 failing** (same 11341 total as the memory run; the delta is the usual store skip set).
- The new file alone under the store backend: passing.
- `test/declarative-equivalence.spec.ts` "a SET TAGS carrying only a rename hint does not churn after the rename completes" passes unchanged — only its two comments were reworded to say `quereus.previous_name` rather than "hints".

Log: `tickets/.logs/bug-id-tag-added-to-existing-table-never-stored.test.log` and `.test-store.log`.

## Docs updated

- `docs/schema-rename-detection.md` — § Tag-drift detection rewritten for the one-key exemption, the whole-declared-set `SET TAGS`, and the same-plan constraint tag change. The intro gained the declared duplicate-id error and its kinds, the "an id pairs a rename only once stored" rule with its two authoring consequences (including the one-time apply after upgrading from a version that stored no ids), and the recipe for moving an id to another object. § Reserved-tag validation's claim that an MV's `quereus.id` "validates but is ignored (the differ supports no materialized-view rename)" was false before this ticket and is corrected — an MV renames by id like a table (observed `ALTER TABLE mv RENAME TO mv2`).
- `docs/sql-alter.md` — the same exemption sentence, plus a note beside the `alterTags` bullet that a module refusing tag edits can now fail an apply that newly declares an id.
- `docs/sql-ddl.md` — § 2.6.3's `quereus.id` row says it is stored on the object and unique per kind within a declaration. The worked example's closing sentence was incomplete; it now names the trailing `SET TAGS` the diff actually emits (verified against a live run) and notes that `previous_name`, not the id, drove that rename.
- Code comments falsified by the change were fixed in `schema-differ.ts` (five sites), `catalog-rendering.ts` (`renderTags`), and `reserved-tags.ts` (the constant's old name).

## Tripwires recorded

- `schema-differ.ts`, the index `tagsDrifted` site: on a module that keeps its own index catalog, `alter index … set tags` is catalog-only until `feat-index-tag-verbs-reach-the-owning-module` lands, so an id declared on an existing index re-emits one `SET TAGS` on the first apply after each reopen. Converges within a session, loses nothing.
- `schema-differ.ts`, the D5 constraint arm: the second `collectDeclaredConstraints` pass per declared table, with what to do instead if large-schema diffing ever shows up as slow.
