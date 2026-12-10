description: A stable id tag added to a table or column that already existed used to be silently discarded, so a later rename that relied on it destroyed the object and its data; the id is now written to the catalog, and a declaration that reuses one id twice is refused up front.
architecture: docs/schema-rename-detection.md#tag-drift-detection
files:
  - packages/quereus/src/schema/schema-differ.ts                            # all the code changes
  - packages/quereus/src/schema/catalog-rendering.ts                        # renderTags comment only
  - packages/quereus/src/schema/reserved-tags.ts                            # constant reference in a comment only
  - packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic   # five sections
  - packages/quereus/test/declarative-equivalence.spec.ts                   # two comments only; the test is unchanged and passes
  - docs/schema-rename-detection.md
  - docs/sql-alter.md
  - docs/sql-ddl.md
----

# A declared `quereus.id` is stored catalog state

## What shipped

`quereus.id` is a stable identity tag: when a declared object's id equals the id *stored on* a differently named catalog object, `apply schema` renames that object instead of dropping and recreating it. Rename detection reads the id from the **stored** catalog, but the tag-drift comparison used to exempt it along with `quereus.previous_name` — so declaring an id on an object that already existed produced no diff, stored nothing, and the next declaration that renamed the object by that id was planned as drop + create, losing the table's rows with no error.

Four changes in `packages/quereus/src/schema/schema-differ.ts`, from `ticket(implement): bug-id-tag-added-to-existing-table-never-stored`:

- **`RENAME_HINT_KEYS` became `DRIFT_EXEMPT_TAG_KEYS`**, holding only `quereus.previous_name` — the one key read from the declaration alone and spent once its rename has run. `quereus.id` is now compared like any other tag, so declaring, changing or removing one converges.
- **The named-constraint tag loop pairs through `constraintRenames.pairs`** instead of the declared name, so a constraint the same diff renames gets its tag change in the same plan (`RENAME CONSTRAINT` runs in stage 2 of `pushTableAlters`, every `SET TAGS` in stage 5).
- **`assertDeclaredIdsUnique`**, refusing a declaration that carries one id on two objects of a kind before anything is paired or planned — that state is otherwise unrecoverable by editing the declaration.
- **The stored-side duplicate throw in `resolveRenames`** now names both holders.

## Review findings

### What was checked

The implement diff was read before the handoff summary, and its load-bearing claims were verified against the code and by running it.

- **The exact-key `DRIFT_EXEMPT_TAG_KEYS` match** (the implementer's explicit question): correct. `readQuereusHint` indexes the exact key `quereus.id` / `quereus.previous_name`; `validateReservedTags` gates on `key.startsWith('quereus.')` and `matchSpec` compares exact keys; the parser stores tag keys verbatim. A mis-cased `"Quereus.Previous_Name"` is therefore genuinely a free-form tag at every other reader, so comparing it is the consistent behaviour — the old `.toLowerCase()` exemption was the inconsistency.
- **The constraint pairing change**, end to end. `resolveRenames` already documents `pairs` as "covers both name-matched and rename-matched"; `pushTableAlters` runs `pushConstraintRenames` in stage 2 and `pushTagChanges` in stage 5; `UndoRenderer.constraintNow` resolves the pre-rename name through `this.constraintRenames`, which `pushConstraintRenames` records via `constraintRenameLanded` at push time — i.e. before stage 5 renders the `SET TAGS` undo. The skip set `bodyChangedNames` lines up with `renamesSuppressedByBodyChange`, so a body-change recreate is not double-handled.
- **Whether the new pass can fail a declaration that previously worked.** `assertDeclaredIdsUnique` now runs `collectDeclaredConstraints` over tables the diff *creates*, which never reached that function before. It cannot throw: `collectDeclaredConstraints` only calls `constraintBodyToCanonicalString` and `tableConstraintsToString`, and `src/emit/ast-stringify.ts` contains no `throw` statements at all.
- **Check placement order**: reserved-tag diagnostics, then duplicate declared name (SCH-003), then materialized-view normalization, then duplicate id, then rename resolution. A tag typo still surfaces first, and the materialized views are folded into `declaredTables` before the table kind's sweep, as the comment claims.
- **The export property.** With ids now compared, an exporter that dropped them would make `export → declare → diff` non-empty. Ran it: `exportSchemaDeclaration` round-trips stored ids on table, column, named constraint, view, materialized view and index (tags ride in the catalog DDL through `ddl-generator`), and the diff after re-declaring from the export is `[]`.
- **Every claim the handoff listed as hand-verified only**, re-run here: all six tagged kinds store a declared id in one apply and then re-diff empty; a materialized view renames by its stored id (`ALTER TABLE km RENAME TO km2`); removing a stored id emits `SET TAGS` without it and re-diffs empty; each declared-duplicate arm (table against materialized view, two views, two indexes, two constraints, inline against table-level) throws with the right kind noun and owner.
- **The known gap, isolated arm by arm** — see *Carried forward* below.
- `yarn build` clean. `yarn workspace @quereus/quereus run lint` clean (eslint plus the `tsconfig.test.json` type pass). `yarn test` — see *Validation*.

### Minor, fixed in this pass

- **The declaration-wide duplicate-id sweep was twenty lines inline in `computeSchemaDiff`** (itself 654 lines), opened by a comment block that re-narrated the function it was calling. Extracted as `assertDeclarationIdsUnique`, which carries the "which kinds, and why they are separate namespaces" rationale; the call site is now one line plus the one thing a reader needs there — that it must follow the materialized-view normalization.
- **The stored-side duplicate-id error named no owning table for the per-table kinds.** `Duplicate quereus.id 'X' on columns 'a' and 'b' in actual catalog` left a user with a fifty-table schema guessing, in a state only a hand-written `alter … drop tags` can leave. Added `ownerTable` to the `resolveRenames` argument object, threaded from `resolveColumnRenames` and the constraint call site; it now reads `… on columns 'a' and 'b' of table 't' in actual catalog`. Both sides' wording moved into one typed builder, `duplicateQuereusIdError`, replacing two near-identical template strings. `docs/schema-rename-detection.md` updated to the new wording.
- **The performance tripwire carried no magnitude.** Measured, and the numbers are now in the `NOTE:` itself — see below.

### Major

None. No finding reached the filing bar, and no latent defect was found in the change itself: every arm of the new behaviour converges, and the one convergence hazard around it is a pre-existing defect already filed separately.

### Conditional — the tripwires that stand

Both of the implementer's two are still where a future reader meets them, unchanged except for the measurement:

- `schema-differ.ts`, the index `tagsDrifted` site: on a module that keeps its own index catalog, `alter index … set tags` is catalog-only until `feat-index-tag-verbs-reach-the-owning-module` lands, so an id declared on an existing index re-emits one `SET TAGS` on the first apply after each reopen. It converges within a session and loses nothing.
- `assertDeclarationIdsUnique`, the constraint arm: a second `collectDeclaredConstraints` pass per declared table, each pass canonicalizing every constraint body. **Measured at 14.4 ms against 13.8 ms per `diff schema` over 150 tables × 8 constraints — 4%**, the second figure with the call commented out. That answers the implementer's question: it should **not** become a names-and-tags-only collection. Duplicating the "user-named and liftable" filter to save 4% of a diff already under 20 ms on a 1,200-constraint schema would trade a shared collector for a second one to keep in sync. The `NOTE:` now carries those numbers so the next reader does not re-ask.

No new tripwires.

### Tests

Cut: none. Each of the four sections the implementer wrote pins a named piece of the specification on branching logic — §1 and §2 are the reproduction at table and column granularity (different drift functions, different emitters), §3 fails without the pairing change, and §4 pins the new refusal including its no-false-positive arm.

Added one: **§5, the class-level sweep.** Table, column, named constraint, view and materialized view share one `tagsDrifted` comparison, and the reference docs now promise that declaring an id on an existing object of any kind stores it — but view and materialized-view storage, and the materialized-view rename by stored id, were verified only by hand. §5 pins the class in one declaration: one statement per kind, then a re-diff of `[]`, then the materialized-view rename by id. The index kind is deliberately left out — covering it needs `standalone-index-ddl`, whose `-- requires-capability:` directive is whole-file, so including it would skip §§1–4 on any backend without standalone index DDL. `logic-corpus-hygiene`'s "declares exactly the capabilities each file uses" check caught the first draft that did include it.

### Evidence appended to an existing ticket

`tickets/backlog/debt-oversized-source-files.md` — `schema-differ.ts` measured at **4,685 lines** (`wc -l`, 2026-12-09), up from 4,481 on 2026-11-16. Appended to that file's growth log rather than filed fresh: the theme ticket already owns the class and names the guard that retires it.

### Checked and accepted, no action

- **A stored `quereus.previous_name` now outlives its removal from the declaration far more often**, because an id's drift emits a `SET TAGS` carrying the whole declared set and the rename idiom declares both keys together. Traced rather than taken on trust: nothing ever reads a *stored* `previous_name` (`resolveRenames` reads `getDeclaredTags` for both hints, and only the stored `id` for its index), and the export round-trip still diffs empty with the stale key present. The consequence is catalog noise, which the implementer documented in `docs/schema-rename-detection.md`. Left alone.
- **`quereus.id` on an unnamed table-level constraint is still silently inert** — the differ does not diff tags on auto-named constraints, so such an id is never stored. It is also never read: unnamed constraints are not rename candidates at all, so no data is at risk. Pre-existing, and already stated in `docs/sql-alter.md` ("name the constraint to manage its tags declaratively").
- **The duplicate-id refusal runs under `rename_policy = 'deny'` too**, which looks over-eager until you follow it through: `'deny'` ignores hints for pairing but still stores the tags, so the next apply under another policy hits the unrecoverable stored-side throw. The doc comment makes that argument and it holds.

## Carried forward — `bug-alter-table-reverts-tags-written-after-create`

Filed by the implementer into `tickets/fix/` (the top-priority stage), `repro: verified`, root cause named at one site: `carryOntoAlterResult` (`packages/quereus/src/runtime/emit/alter-table.ts:87`) is the existing seam for live catalog state a module does not know about, and it carries constraint-verification state but not tags. Read and confirmed here, not re-filed.

Which arms are affected was isolated, because the handoff's framing ("a later structural ALTER") is broader than what happens:

| Later diff on a table carrying a **post-create** stored id | Stored id after apply |
|---|---|
| `ALTER TABLE t RENAME TO t2` | kept |
| `ALTER TABLE t RENAME COLUMN v TO w` | **reverted** |
| `ALTER TABLE t RENAME CONSTRAINT ck TO ck2` | **reverted** |
| `ALTER TABLE t ADD COLUMN z …` | **reverted** |

Two things that pins down. A table `apply schema` *created* with its id inline in the CREATE is unaffected — the module's cached definition genuinely has the tag — so the hazard needs an id stored on an object that already existed. And `apply schema` never fails: it leaves a non-empty `diff schema` which the next apply closes with `ALTER TABLE t SET TAGS ("quereus.id" = 'T')`. The window is the hazard — a rename declared by that id before the next apply pairs nothing and plans a drop + create.

The implement ticket's edge-case table was therefore wrong in two places, as its own handoff said. "The rename keeps the stored tags for table, column, named constraint and materialized view" holds for a table rename or a materialized-view rename **alone** (§1 and §5 verify both), but not when the same diff also renames a column or a constraint; and "after renaming all six by id, `diff schema` → `[]`" fails for the same reason. Neither is this change's defect, and this change is still strictly better than the status quo — the id is stored at all, where before it never was.

## Validation

- `yarn build` — clean, full monorepo.
- `yarn workspace @quereus/quereus run lint` — clean, both before and after this pass's edits.
- `yarn test` — **15,495 passing across 14 workspace suites, 23 pending, 0 failing**, `Done in 18m 30s`, exit 0. The quereus suite alone was re-run after the last edit (an internal rename of the message builder's `side` parameter): 11,318 passing, 23 pending, 0 failing.
- `packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic` alone: passing under the memory backend and under `QUEREUS_TEST_STORE=true`.
- `logic-capabilities` and `logic-corpus-hygiene` pass — the corpus directive check is what caught §5's first draft.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` not written.

Logs: `tickets/.logs/bug-id-tag-added-to-existing-table-never-stored.review.test.log` (full suite) and `.review.quereus.log` (the re-run).

## Docs

The implementer's doc edits were checked against the code and against live runs rather than read: the duplicate-id error wording and its kind list, the "an id pairs a rename only once stored" rule and both authoring consequences, the recipe for moving an id to another object (verified — declaring it on a different *existing* object is refused as a rename conflict), the corrected claim that a materialized view renames by id like a table (observed `ALTER TABLE mv RENAME TO mv2`), and the `sql-ddl.md` worked example's trailing `SET TAGS`. All accurate. This pass changed one sentence, for the stored-side message now naming the owning table.
