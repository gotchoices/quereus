description: Adding a stable id tag to a table or column that already exists, by re-applying the declared schema, stores nothing, so a later rename that relies on that id drops the object and creates an empty one, losing its data without an error.
architecture: docs/schema-rename-detection.md#tag-drift-detection
files:
  - packages/quereus/src/schema/schema-differ.ts                        # the drift-exempt key set and its two helpers (~l.3251-3281); the named-constraint tag loop in computeTableAlterDiff (~l.2592-2612); a new declared-id uniqueness pass called from computeSchemaDiff after the materialized-view normalization loop (~l.603-608); the stored-duplicate throw in resolveRenames (~l.1156-1168); stale comments (~l.214-219, ~l.281-285, ~l.2614, ~l.3353)
  - packages/quereus/src/schema/catalog-rendering.ts                    # renderTags comment (~l.261-264) says both hint keys are excluded from drift
  - packages/quereus/src/schema/reserved-tags.ts                        # comment (~l.219) cites the constant by its old name
  - packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic  # new file: the four tests below
  - packages/quereus/test/declarative-equivalence.spec.ts               # comment wording only (~l.958-960, ~l.976-977); the test itself stays and must still pass
  - docs/schema-rename-detection.md                                     # § Tag-drift detection, the intro's conflict list, § Reserved-tag validation
  - docs/sql-alter.md                                                   # the paragraph after the tag-verb bullet list (~l.216)
  - docs/sql-ddl.md                                                     # § 2.6.3 Metadata Tags: the quereus.id row and the worked example's stated diff
difficulty: medium
repro: verified
----

# An id tag added by re-declaring is never stored

Line numbers are from the tree as of 2026-12-09 and drift; locate each site by the symbol named.

## Terms

- **Declared schema / declaration**: the `declare schema main { … }` text. `apply schema main` computes a diff between it and the live catalog and runs the resulting DDL; `diff schema main` prints that DDL without running it.
- **Differ**: `computeSchemaDiff` in `packages/quereus/src/schema/schema-differ.ts`.
- **Rename hints**: two reserved tags a declared object may carry. `quereus.previous_name` names the object's former name(s). `quereus.id` is a stable identity: when a declared object's id equals the id *stored on* a differently named catalog object, the differ renames that object instead of dropping it and creating a new one.
- **Tag drift**: the declared tag set of a matched object differs from its stored tag set. The differ converges it with one whole-set `SET TAGS` statement.
- **Kind**: one namespace in which the differ pairs objects — tables together with materialized views (a materialized view is a table whose rows the engine maintains), views, indexes, the columns of one table, the user-named constraints of one table.

## What is wrong

Tag-drift comparison ignores both rename hints. For `quereus.previous_name` that is right: it is read only from the declaration and is spent once the rename has run. For `quereus.id` it is wrong: rename detection reads the id from the *stored* catalog (`resolveRenames` builds `actualById` from each catalog object's tags), so an id that was never stored can never pair a rename. When the only change to an existing object is a newly declared id, the differ reports no drift, nothing is stored, and the next declaration that renames the object by that id is planned as drop + create.

The same comparison ignores a *changed* or *removed* id, so a stored id can never be corrected or cleared by re-declaring.

## Reproduction (run against current source)

Memory backend, default options.

Table:

```sql
declare schema main { table t1 { id integer primary key, v integer null } }
apply schema main;
insert into t1 values (1, 10);
declare schema main { table t1 { id integer primary key, v integer null } with tags ("quereus.id" = 'T1') }
diff schema main;   -- observed: []
apply schema main;  -- select name, tags from schema() where name = 't1'  →  tags: null
declare schema main { table t5 { id integer primary key, v integer null } with tags ("quereus.id" = 'T1') }
diff schema main;   -- observed: DROP TABLE IF EXISTS t1; create table t5 (…) with tags ("quereus.id" = 'T1')
apply schema main;  -- succeeds; select * from t5 → no rows
```

Column (same shape, one level down):

```sql
declare schema main { table t { id integer primary key, v integer null } }
apply schema main;
insert into t values (1, 10);
declare schema main { table t { id integer primary key, v integer null with tags ("quereus.id" = 'C-V') } }
apply schema main;  -- table_info('t') shows tags: null on v
declare schema main { table t { id integer primary key, w integer null with tags ("quereus.id" = 'C-V') } }
diff schema main;   -- observed: ALTER TABLE t ADD COLUMN w …; ALTER TABLE t DROP COLUMN v
apply schema main;  -- select * from t → [{"id":1,"w":null}]   (the 10 is gone)
```

Other kinds, same sequence: a named constraint is dropped and re-added (no rows lost; its existing rows are re-validated); a materialized view is dropped and re-materialized; an index or a view is dropped and recreated, which is what a hinted rename of those kinds does anyway.

Foreign-key variants of the table case: with a child table that still declares `references t1(id)` and holds rows, the apply fails at `DROP TABLE IF EXISTS t1` (`FOREIGN KEY constraint failed: cannot drop table 't1' because table 'c' still has rows referencing it`) and `t1` keeps its rows. With a child whose declaration follows the rename (`references t5(id)`) and holds rows, the plan drops the constraint, drops `t1`, creates `t5`, then fails re-adding the constraint (`c (p) has rows referencing a missing 't5'`) and reports `The schema is partially migrated and could not be restored` — `t1` and its rows are gone and the apply also failed.

On the store backend (`packages/quereus-store`, in-memory key-value provider, close and reopen between steps) the table case loses the row the same way.

## Root cause

`schema-differ.ts`, the three helpers near l.3251-3281:

```ts
const RENAME_HINT_KEYS = new Set([QUEREUS_TAG_PREFIX + 'id', QUEREUS_TAG_PREFIX + 'previous_name']);
function tagsForDriftCompare(tags) { … if (!RENAME_HINT_KEYS.has(k.toLowerCase())) out[k] = v; … }
function tagsDrifted(declared, actual) { return stableStringify(tagsForDriftCompare(declared)) !== stableStringify(tagsForDriftCompare(actual)); }
```

`tagsDrifted` is the one comparison every tagged kind uses: tables (two call sites in `computeTableAlterDiff`, ~l.2423 for the column-less materialized-view form and ~l.2615), columns (`computeColumnAttributeChange`, ~l.3354), named constraints (~l.2603), indexes (~l.953), views (~l.865).

The exclusion came in with the commit `ticket(implement): alter-table-tag-mutation`, whose ticket text reads: "Exclude the rename-hint keys `quereus.id` and `quereus.previous_name` from the drift comparison — they drive rename detection, not data state, and must not generate churn-y `SET TAGS` after a rename completes." The churn it prevents is one `SET TAGS` whose only purpose is to write a spent hint into the catalog (and another when the hint is later deleted from the declaration). It is pinned by `test/declarative-equivalence.spec.ts`, "a SET TAGS carrying only a rename hint does not churn after the rename completes", which uses `quereus.previous_name` only. That reasoning holds for `previous_name` and never held for `quereus.id`, which is unchanged by a rename and therefore produces no statement once stored.

## Settled design

Every decision below was checked by patching `schema-differ.ts` in memory (a module-loader hook; nothing was written to the tree) and running the scenarios listed. With all four code changes in place, the existing `schema-differ`, `declarative-equivalence`, `declarative-upgrade-equivalence`, `schema/differ-*`, `apply-schema-*`, `maintained-table-differ-coverage`, `schema/schema-export`, `index-ddl-roundtrip`, `schema/catalog` spec files (600 tests) and the `5x`, `41.3`, `06.3` sqllogic files (42 files) all still pass. No existing test encodes "a declared id emits nothing".

### D1 — `quereus.id` is compared; only `quereus.previous_name` is exempt

Replace the constant with a set holding the one exempt key, and name it for what it does:

```ts
/** Tag keys left out of tag-drift comparison. `quereus.previous_name` is read only from the declaration and is spent once its rename has run, so storing or clearing it must not cost a statement. `quereus.id` is NOT here: rename detection reads it from the stored catalog. */
const DRIFT_EXEMPT_TAG_KEYS: ReadonlySet<string> = new Set([QUEREUS_TAG_PREFIX + 'previous_name']);
```

`tagsForDriftCompare` tests `DRIFT_EXEMPT_TAG_KEYS.has(k)` — the exact key, without the current `.toLowerCase()`. Tag keys are stored exactly as written, and both the hint reader (`readQuereusHint`) and the reserved-tag registry match the exact lowercase key; a differently cased key such as `"Quereus.Previous_Name"` is an ordinary free-form tag, not a hint (a declaration tagged `"Quereus.Id"` passes reserved-tag validation, observed; `readQuereusHint` indexes the exact key, by inspection), so it is ordinary state and must be compared. `readQuereusHint` is unchanged: both keys are still hints for pairing.

Rejected: keeping both keys exempt and special-casing "declared id present, stored id absent". It leaves a changed or removed id unconverged, and removal has to converge for an id to be moved to another object (see D4). Rejected: comparing `previous_name` as well. That brings back the statement the existing test forbids.

### D2 — the emitted `SET TAGS` still carries the whole declared set

`desiredTagSet` is unchanged. A `SET TAGS` emitted because the id drifted also writes a declared `quereus.previous_name`. Rejected: stripping `previous_name` from the emitted set — the create path already stores declared tags verbatim, and nothing ever reads a stored `previous_name`. Consequence, accepted: a stored `previous_name` can outlive its removal from the declaration, because its absence is not drift.

### D3 — tag drift on a renamed named constraint is emitted in the same diff

The constraint tag loop (~l.2599-2609) looks the stored constraint up by the declared name and skips a constraint the same diff renames:

```ts
const actualConstraint = actualNamedConstraints.get(name);
if (!actualConstraint) continue; // a rename/create — not a same-name tag change
```

Change the lookup to `constraintRenames.pairs.get(name)` (the name-matched or rename-matched stored constraint; undefined only for a constraint being created). The `bodyChangedNames` skip above it stays: a constraint whose body changed is recreated with its declared tags.

Why this belongs in this ticket: without it, a constraint renamed by `previous_name` whose declaration also newly carries an id gets its id stored only by the *following* apply, and `diff schema` straight after `apply schema` is not empty. Measured with D1 alone: the first apply emits only `RENAME CONSTRAINT ck TO ck2`; the re-diff shows `ALTER TABLE t2 ALTER CONSTRAINT ck2 SET TAGS (…)`. Tables and columns do not have this lag. The lag exists today for ordinary tags too (rename a constraint and change `msg = 'a'` to `msg = 'b'` in one declaration: two applies to converge); this change closes both.

The loop's comment says a renamed constraint "is not addressable by ALTER CONSTRAINT". That is no longer true of the plan: `pushTableAlters` runs `RENAME CONSTRAINT` in stage 2 and every `SET TAGS` in stage 5, and `UndoRenderer.restoreConstraintTags` already resolves the pre-rename constraint through `constraintNow`. Verified: the plan is `RENAME CONSTRAINT ck TO ck2` then `ALTER CONSTRAINT ck2 SET TAGS`, the re-diff is empty, and when a later step of the same apply fails the constraint is back under its old name with its old tags.

Rejected: leaving the lag and documenting it. A second apply is not guaranteed to happen before the next rename.

### D4 — a changed or removed id on a name-matched object is an ordinary tag edit

The declaration is the source of truth and the object is matched by name, which already outranks hints in `resolveRenames`. Verified after D1: changing `'T'` to `'T9'` emits `ALTER TABLE t SET TAGS ("quereus.id" = 'T9')`; removing the id emits `ALTER TABLE t SET TAGS ()`; both then re-diff empty.

No new error is needed for collisions; the two existing `Rename conflict` errors refuse every ambiguous case at diff time, before any DDL runs. Their messages stay as they are.

| Case (stored state → declaration) | Today | After this ticket |
|---|---|---|
| (a) `u` stores id X. `t` (exists, no id) is declared with X; `u` declared without X, or not declared at all | `Rename conflict for table 't': declared name and quereus.previous_name/id resolve to different existing objects ('t' vs 'u')` | same error |
| (a′) as (a) but `u` is still declared with X | same `Rename conflict` | `Duplicate quereus.id 'X' on declared tables 't' and 'u'` (D5 runs first) |
| (b) `t` stores X. A new name `u` is declared with X while `t` is still declared (without an id, or with another) | `Rename conflict for table 'u': its rename source 't' is also declared as a new table; …` | same error |
| swap: `t` stores X, `u` stores Y; declared `t` with Y, `u` with X | `Rename conflict` (first form) | same error |
| move an id in two applies: first declare `t` without X and apply, then declare new `u` with X | stuck: step 1 emits nothing, the stored X stays on `t`, step 2 throws (b) forever | step 1 emits `ALTER TABLE t SET TAGS ()`; step 2 creates `u` with X |

The same holds one level down (verified for columns: "column `a` gains the id column `b` stores" → first form; "new column `c` declared with the id `b` stores while `b` stays" → second form).

No plan writes an id onto an object while a different live object of the kind holds it: a declared id that equals a stored id on another object is either a rename of that object or one of the two errors above.

### D5 — a declaration may not carry one id on two objects of a kind

Today the differ refuses duplicates only on the stored side (`Duplicate quereus.id '…' on <kind>s in actual catalog`, thrown from `resolveRenames`), after the damage: once two stored objects of a kind share an id, every later `diff schema` and `apply schema` throws. Measured today: a declaration that *creates* two tables with one id applies cleanly and the very next diff throws; likewise two columns of a new table, two named constraints of a new table, two indexes, two views, a table and a materialized view. After D1 the same state is also reached for objects that already exist (two `SET TAGS`), and then cannot be left by fixing the declaration, because the stored-side check throws first.

Add a declared-side check that runs before anything is paired or planned:

```ts
/** Throws when two declared objects of one kind carry the same `quereus.id` (read through `readQuereusHint`, so trimmed and case-sensitive, as rename pairing reads it). */
function assertDeclaredIdsUnique(
	noun: string,                                                               // 'table' | 'view' | 'index' | 'column' | 'constraint'
	entries: Iterable<{ name: string; tags?: Readonly<Record<string, SqlValue>> }>,
	ownerTable?: string,                                                        // columns and constraints only
): void
```

It is called from `computeSchemaDiff` once per namespace, immediately after the loop that folds declared materialized views into `declaredTables` and before the `actualTables` map is built:

- `'table'` over `declaredTables` (tables and materialized views together — they pair against one stored map);
- `'view'` over `declaredViews`; `'index'` over `declaredIndexes`;
- per declared table: `'column'` over `tableStmt.columns`, and `'constraint'` over `collectDeclaredConstraints(table, targetSchemaName, () => false).named.values()` (passing "no column is new" makes that function return every user-named constraint, table-level and inline), each with the table's name as `ownerTable`.

Message: `Duplicate quereus.id '<id>' on declared <plural> '<first>' and '<second>'`, followed by ` of table '<owner>'` for columns and constraints. `StatusCode.ERROR`, like the neighbouring rename errors. `<plural>` comes from one small helper that returns `indexes` for `index` and `<noun>s` otherwise.

The check runs under every rename policy, `'deny'` included: `'deny'` ignores hints for pairing but the tags are still stored, and a later apply under another policy would hit the stored-side throw.

This deliberately departs from "put the declared-side check in `resolveRenames`": `resolveRenames` is never called for the columns or constraints of a table the diff creates, and it returns early under `'deny'`, so a check there misses exactly the fresh-create cases measured above.

Not duplicates (verified to apply and re-diff clean): the same id on a table and on a view; on a table and on one of its own columns; on columns of two different tables. Constraints that are unnamed or carry an engine-generated `_`-prefixed name are outside rename pairing and outside this check.

With D1, D3 and D5 together, a successful apply leaves every stored id equal to its declared id, so declared-unique implies stored-unique.

### D6 — the stored-side duplicate throw stays, names both objects, and gets a tripwire

Imperative DDL (`create table … with tags`, `alter … set tags`) can still store one id on two objects of a kind; verified for both verbs, and the differ then throws on every diff. Validating uniqueness inside those verbs is out of scope: the statement is the user's explicit act, and the check would have to be added to every create and tag verb of every tagged kind.

At the throw in `resolveRenames`, `actualById` already maps the id to its first holder, so the message names both: `Duplicate quereus.id '<id>' on <plural> '<first>' and '<second>' in actual catalog` (same plural helper; today's text names neither object and renders `indexs`). Add above it:

```ts
// NOTE: only imperative DDL can store one id on two objects of a kind — the declarative path refuses it up front (assertDeclaredIdsUnique). Every diff fails here until one tag is removed by hand (alter … drop tags ("quereus.id")); if hosts reach this, validate uniqueness in the tag verbs.
```

### D7 — no transition code

A database whose declaration has carried an unstored id emits one `SET TAGS` per such object on the first apply after this change, then is quiescent. Verified with all six kinds in one declaration: six statements, re-diff empty. Nothing else changes for such a database.

An id pairs a rename only once it is stored. A declaration that adds an id *and* renames the object in the same apply is still drop + create unless it also carries `quereus.previous_name`; that is inherent (there is nothing stored to match) and goes into the docs, not the code.

## Edge cases & interactions

- **Object created with its id, re-applied unchanged** — no DDL. Verified for table, column, named constraint, index, view, materialized view (create, then `diff schema` → `[]`).
- **Renamed by id** — the rename keeps the stored tags for table, column, named constraint and materialized view; index and view are recreated from the declared statement, which carries the id. Verified: after renaming all six by id, `diff schema` → `[]`, on memory and on store after a reopen.
- **Renamed by `previous_name` while newly carrying an id** — one `SET TAGS` on the new name, after the rename: `ALTER TABLE t RENAME TO t2` (rename phase) … `ALTER TABLE t2 RENAME COLUMN v TO w` (stage 1) … `ALTER TABLE t2 RENAME CONSTRAINT ck TO ck2` (stage 2) … `ALTER TABLE t2 SET TAGS`, `ALTER TABLE t2 ALTER COLUMN w SET TAGS`, `ALTER TABLE t2 ALTER CONSTRAINT ck2 SET TAGS`, `ALTER MATERIALIZED VIEW mv2 SET TAGS` (stage 5). Then `diff schema` → `[]`. Verified by the test for D3 (constraint) and by inspection of `pushTableAlters` for the rest.
- **A later step fails after the tag steps ran** — the undo journal restores names and tags. Verified once by hand (a failing `create index` after table, column and constraint renames with tag sets: table, column and constraint were back under their old names with their old tags, rows intact). Existing machinery; no test.
- **Constraint renamed and body changed** — still one drop + add carrying the declared tags, no `SET TAGS`. Verified; covered by the unchanged `bodyChangedNames` skip.
- **Rename policies** — `'require-hint'` and `'deny'` both store a newly declared id on a name-matched table (verified). `'deny'` skips the stored-side duplicate check as before.
- **Unchanged-declaration fast path** (`runtime/emit/schema-declarative.ts`: an apply skips the differ when the declaration and the catalog both render exactly as they did at the last apply that found nothing to do) — both renderings include every tag, hints included (`DeclaredSchemaManager.getDeclaredRendering`, `catalog-rendering.ts` `renderTags`), so an id edit on either side reaches the differ. Verified by hand: after a recorded no-op apply, an id-only re-declaration stored the id, and an imperative `alter table … set tags` that changed the stored id behind the snapshot was put back by the next apply. No test; `test/apply-schema-unchanged-fast-path.spec.ts` passes unchanged.
- **Store backend** (`packages/quereus-store`) — `SET TAGS` on a table, column, named constraint, index, view and materialized view is written to the store's catalog through its `table_modified` / `view_modified` / `materialized_view_modified` subscription. Verified end to end with the patch: ids added by re-declaring survive close and reopen for all six kinds, the unchanged declaration re-diffs empty after reopen, and the rename by id keeps the row — both when a row was inserted before the id was declared and when none had been.
- **A module that owns tag edits** (implements the optional `alterTags` hook; none in this repo does — memory and store use the catalog-only path, the isolation wrapper forwards only when its underlying module has the hook) — table, column and named-constraint tag edits go through it and it may refuse. Verified with a memory-module subclass whose `alterTags` throws: the apply fails with `Failed to execute DDL: ALTER TABLE t SET TAGS ("quereus.id" = 'T')` followed by the module's message; tags and rows are unchanged; every later apply fails the same way until the id leaves the declaration. Loud, not silent. An apply that succeeded before this change (because it emitted nothing) can therefore start failing on such a module; say so in the docs.
- **Index tags on a module that keeps its own index catalog** — `alter index … set tags` is catalog-only there until the backlog ticket `feat-index-tag-verbs-reach-the-owning-module` lands, so an id declared on an existing index is re-emitted as one `ALTER INDEX … SET TAGS` on the first apply after each reopen. It converges within a session and loses nothing: a hinted index rename is drop + recreate with or without a stored id. Record it as a `NOTE:` at the index `tagsDrifted` site (~l.953) naming that ticket; no code.
- **Stored `previous_name` left behind** (D2) — never read from the catalog; by inspection of `resolveRenames`, which reads `previous_name` from declared tags only.
- **Ids that differ only in surrounding whitespace** — pairing trims, drift comparison does not, so `'X'` stored against `' X '` declared pairs and then converges with one `SET TAGS`. By inspection.
- **Logical (lens) schemas** — `quereus.id` is rejected at the logical-table site by the reserved-tag registry, so the logical differ is unaffected. By inspection.
- **`schema-differ.ts` size** — 4,532 lines (`wc -l`, 2026-12-09), already tracked by the backlog ticket `debt-oversized-source-files`. This adds about 40 lines; put `assertDeclaredIdsUnique` and the plural helper beside `findDuplicateDeclaredName`, which is the same kind of up-front declaration check.

## Tests

All in a new file `packages/quereus/test/logic/50.2.2-declare-schema-stored-ids.sqllogic` (`50.2-declare-schema-renames.sqllogic` is already 1,033 lines; follow its conventions — `diff schema main;` with `→ [{"ddl": "…"}]`, `-- error: <substring>`, `-- run` separators, drop what each section creates). No capability directive is needed: no index DDL.

- **Table (the ticket's reproduction).** Declare and apply `t1 (id integer primary key, v integer null)`, insert `(1, 10)`, re-declare with `with tags ("quereus.id" = 'T1')`. Expect `diff schema main` → `[{"ddl": "ALTER TABLE t1 SET TAGS (\"quereus.id\" = 'T1')"}]`; after apply, `select json_extract(tags, '$."quereus.id"') as qid from schema() where type = 'table' and name = 't1'` → `[{"qid": "T1"}]`. Re-declare as `t5` with the same id. Expect `diff schema main` → `[{"ddl": "ALTER TABLE t1 RENAME TO t5"}]`; after apply, `select * from t5` → `[{"id": 1, "v": 10}]` and `diff schema main` → `[]`.
- **Column.** Same shape with `v integer null with tags ("quereus.id" = 'C-V')`. Expect `[{"ddl": "ALTER TABLE t ALTER COLUMN v SET TAGS (\"quereus.id\" = 'C-V')"}]`, then on renaming the column to `w` with the same id `[{"ddl": "ALTER TABLE t RENAME COLUMN v TO w"}]`; after apply `select * from t` → `[{"id": 1, "w": 10}]` and `diff schema main` → `[]`.
- **Named constraint renamed by `previous_name` while newly carrying an id (D3).** Existing `constraint ck check (v > 0)`; declare `constraint ck2 check (v > 0) with tags ("quereus.id" = 'K', "quereus.previous_name" = 'ck')`. Expect `diff schema main` → the two statements `ALTER TABLE t RENAME CONSTRAINT ck TO ck2` then `ALTER TABLE t ALTER CONSTRAINT ck2 SET TAGS ("quereus.id" = 'K', "quereus.previous_name" = 'ck')`; after apply `diff schema main` → `[]`.
- **Declared duplicate ids (D5).** (1) Two existing tables both re-declared with `"quereus.id" = 'X'`: `diff schema main` → `-- error: Duplicate quereus.id 'X' on declared tables`. (2) A not-yet-existing table declared with two columns both tagged `'X'`: `-- error: Duplicate quereus.id 'X' on declared columns`. (3) One declaration in which a table and one of its columns both carry `'X'`: `apply schema main` succeeds and `diff schema main` → `[]`.

Not tested, deliberately: the changed-id and removed-id edits (the same inequality the table test exercises), the index / view / materialized-view kinds (the same shared comparison; verified by hand above), the stored-side message wording, the refusing module.

`test/declarative-equivalence.spec.ts`, "a SET TAGS carrying only a rename hint does not churn after the rename completes" must keep passing unchanged; only its two comments that say "hints are excluded" should say `quereus.previous_name` is.

## Docs to update

- `docs/schema-rename-detection.md`
  - § Tag-drift detection, the sentence "The rename-hint keys `quereus.id` and `quereus.previous_name` are excluded (…)": only `quereus.previous_name` is excluded, and why; `quereus.id` is stored state, so declaring, changing or removing it on an existing object emits a `SET TAGS`. Add: a `SET TAGS` carries the whole declared set, so a declared `previous_name` is written with it and may outlive its removal from the declaration; a named constraint renamed in the same diff gets its tag change under the new name in the same plan.
  - The intro's list of errors (after "Two rename conflicts always throw"): add the declared duplicate-id error and its kinds; state that an id pairs a rename only once stored (adding an id and renaming in one apply needs `previous_name` too, and after upgrading from a version that did not store ids, apply the unchanged declaration once before renaming by id); state how to move an id to another object (remove it, apply, declare it on the other object).
  - § Reserved-tag validation, "an MV's `quereus.id` validates but is ignored (the differ supports no materialized-view rename)": false today — a materialized view is renamed by id like a table (observed `ALTER TABLE mv RENAME TO mv2`), as the same document's view section already describes. Correct it.
- `docs/sql-alter.md`, the paragraph beginning "The declarative schema differ detects tag drift at all three sites": the same exclusion sentence. Also note there, beside the `alterTags` bullet, that a module refusing tag edits now fails an apply that newly declares an id.
- `docs/sql-ddl.md` § 2.6.3 Metadata Tags: the `"quereus.id"` row gains "stored on the object; declaring it on an existing object stores it with `SET TAGS`; unique per kind within a declaration". The worked example's closing sentence ("this diffs to `ALTER TABLE client RENAME TO customer` plus two `RENAME COLUMN`") is no longer complete: the table declares an id the existing `client` does not store, so the diff also ends with `ALTER TABLE customer SET TAGS ("quereus.id" = 'tbl-customer', "quereus.previous_name" = 'client')`.
- Code comments falsified by the change, all in `packages/quereus/src/schema/`: `schema-differ.ts` — `ColumnAttributeChange.tags` ("Rename hints (`quereus.id` / `quereus.previous_name`) are excluded from the drift comparison"), `TableAlterDiff.constraintTagsChanges` ("Name-matched constraints only"), the constraint tag loop's header comment, "rename hints excluded" at the table-tag site and in `computeColumnAttributeChange`, and the doc comments on the constant, `tagsForDriftCompare` and `tagsDrifted`; `catalog-rendering.ts` `renderTags` ("The rename-hint keys (`quereus.id` / `quereus.previous_name`) that the differ excludes"); `reserved-tags.ts` ("`schema-differ.ts` § RENAME_HINT_KEYS").

## TODO

- Replace `RENAME_HINT_KEYS` with `DRIFT_EXEMPT_TAG_KEYS` (one key, exact-key match) and update `tagsForDriftCompare` / `tagsDrifted` and their comments (D1)
- Change the named-constraint tag loop to pair through `constraintRenames.pairs` and rewrite its comment (D3)
- Add `assertDeclaredIdsUnique` and the plural helper beside `findDuplicateDeclaredName`; call it for the five namespaces from `computeSchemaDiff` after the materialized-view normalization loop (D5)
- Make the stored-side duplicate throw in `resolveRenames` name both objects, use the plural helper, and carry the `NOTE:` (D6)
- Add the `NOTE:` at the index tag-drift site naming `feat-index-tag-verbs-reach-the-owning-module`
- Fix the stale comments listed under Docs (three source files) and the two comments in `declarative-equivalence.spec.ts`
- Write `test/logic/50.2.2-declare-schema-stored-ids.sqllogic` with the four tests; confirm the table and column tests fail before the code change and pass after
- Update `docs/schema-rename-detection.md`, `docs/sql-alter.md`, `docs/sql-ddl.md` as listed
- Run `yarn build`, `yarn lint`, `yarn test`; then `yarn test:store` (this change alters what the store path persists, and the new sqllogic file runs there too)
