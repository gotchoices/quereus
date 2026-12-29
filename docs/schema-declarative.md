# Declarative Schema

> **Stability: Beta** — see [Stability Tiers](stability.md#tiers).

The `declare schema` / `apply schema` pipeline: how a declared schema is diffed against the catalog, the order a migration runs in, how a failed apply is restored, and the seed, hashing and declared-schema APIs around it. The rest of the schema subsystem is in [schema.md](schema.md).


The `declare schema` / `diff schema` / `apply schema` workflow provides order-independent, end-state schema declarations: the engine diffs against the current catalog (`computeSchemaDiff`) and builds an ordered migration plan (`generateMigrationPlan`). Key diff types:

- `SchemaDiff` — tables/views/indexes/assertions to create, drop, alter, or rename
- `MigrationCreate` — one entry of a create bucket: the rendered DDL text (`sql`) paired with the exact statement AST it was rendered from (`ast`). A view create also carries `viewReach`, the names its body names plus the views reached from them through declared view bodies, which the planner orders creates by and does not copy onto the plan step
- `MigrationStep` — one statement of the plan: `sql` always, plus `ast` when the step came from a statement rather than a template string, plus `undo` / `irreversible` when the plan was built with the pre-apply catalog (see [Undo Plan](schema-undo-plan.md)), plus `destroys` (a `DestroyedData`: the table, column or retyped column whose stored data the step discards) on exactly the three data-destroying steps
- `TableAlterDiff` — columns to rename, add, alter, or drop within an existing table; named-constraint rename / drop / add (`constraintsToRename` / `constraintsToDrop` / `constraintsToAdd`)
- `ColumnAttributeChange` — per-column attribute drift within `columnsToAlter`: nullability, data type, default, **collation**, and tags. Each surfaces as the matching `ALTER COLUMN … SET …` statement. Column collation is projected into the diff catalog (`CatalogTable.columns[].collation`, default `'BINARY'`) so the differ detects a `COLLATE` change as it does a type or default change; an absent `COLLATE` matches either default a live column can have got it from (see [Omitted collations](#omitted-collations)). Unlike tags, collation is **behavioral** and participates in the schema hash.

- `SchemaDiff.moduleMigrations` — tables whose declared module differs from the module they live in (`maintained` says which kind). The live module is `CatalogTable.module`; what a declaration pins is in [SQL Reference § Semantics and Features](sql-ddl.md#semantics-and-features) ("What a declaration pins"). Each is realized as a **destructive drop+recreate** (the DROP rides `tablesToDrop`; the recreate rides `tablesToCreate`): a plain table's rows are lost, a maintained table is re-materialized as a new incarnation. Only same-kind pairs are compared — an attach / detach is never a move. The `DROP TABLE` takes the table's indexes with it, so every declared index matched to one of them is planned as a recreate too (`DROP INDEX IF EXISTS`, a no-op behind the table drop, plus `CREATE INDEX` carrying the declared tags), and the `require-hint` policy does not count the pair as an unhinted rename. Surfaced unconditionally by `diff schema`; **gated** at `apply schema` on `allow_destructive` under either `destructive_apply_policy`, and under `'strict'` together with the plan's other data-destroying steps (see below). See also [Materialized Views § Declarative-schema integration](materialized-views.md#declarative-schema-integration).

Destructive changes can require explicit acknowledgement, governed by the `destructive_apply_policy` database option (settable by `pragma`, read when the apply runs). Under the default `'permissive'`, `apply schema` refuses, before any DDL runs, only a plan that moves a table to another module; table drops, column drops and retypes run unacknowledged. Under `'strict'` it also refuses a plan that drops a table, drops a column or changes a column's type (the steps the plan marks with `MigrationStep.destroys`). Either refusal is lifted by re-running with `options (allow_destructive = true)`, and one error lists everything at risk. The default exists because embedders evolve a schema by editing its declaration and re-applying it at start-up; a database that wants every destructive step acknowledged opts in with `pragma destructive_apply_policy = 'strict'`. The decision is made from the plan, never from row counts: under `'strict'` a drop of an empty table is refused too, so an apply that passes against an empty development database cannot start failing against a populated one. A module move is described as such: a plain table loses its rows, and a maintained table's new incarnation changes row identity for a replicated/synced table. When the drop was really a rename, a rename hint (the `quereus.previous_name` tag) keeps the data instead, and the error says so. Once acknowledged, the apply also aborts up front when another table still has rows referencing a table being moved through a foreign key that survives to the `DROP TABLE`, which would refuse it. See the [SQL Reference](sql-ddl.md#20-declarative-schema-optional-order-independent) for the full gating contract and syntax.

Direct `create table` / `create view` DDL and the corresponding `declare schema` + `apply schema` body are guaranteed to produce indistinguishable catalogs and runtime behaviour.

**Unknown type names are refused at `declare schema`** (under `strict_type_names`, see [types.md § Design Decisions](types.md#design-decisions)), before anything is stored. The CREATE / ALTER an apply generates would refuse them too, but the differ compares column types by their lenient resolution, so an unregistered name declared over an existing BLOB column produces no DDL and would otherwise pass unchecked — and the [applied-state snapshot](#applied-state-snapshot-the-unchanged-schema-fast-path) may skip the diff entirely.

## Omitted collations

A declared column without a `COLLATE` can stand in the live table under either of two defaults:

- the session's `default_collation`, which `create table` and `alter table … add column` give; or
- the one the table's module fills in at create. The store gives a text key column its table's key collation, `NOCASE` unless the table says `using store (collation = 'BINARY')` ([store-catalog-persistence.md § Per-column PK key collation](store-catalog-persistence.md#per-column-pk-key-collation)).

The catalog does not record whether a collation was declared, so the differ takes a live column holding **either** as unchanged. A live column holding neither is moved to the module's default, as a fresh create would give. `computeSchemaDiff` learns the module's default by asking it: its `normalizeColumns` argument is `normalizeColumnsForCreate` (`schema/create-normalization.ts`) bound to the database, which runs the declared columns through the module's own [`normalizeCreateSchema`](module-authoring.md#normalizecreateschema--what-would-this-schema-become). Without the argument, and for a module without that hook (memory), only the session's default counts.

The answer is worked out once per table and serves the column comparison and the index comparison alike, since an index column that names no collation has its table column's. A `materialized view` item declares no columns, so an index on one is compared under the live columns' collations.

What follows for a store key declared without a collation:

- Taking a `collate nocase` out of the declaration plans nothing. To get `BINARY`, declare it.
- Taking a `collate rtrim` out moves the key to `NOCASE`. The apply fails, and keeps the rows, when two keys then collide.
- A column added after the create keeps the session's default, also when it joins the key.
- A key that is `BINARY` in the live table stays `BINARY`. Versions up to 6.4.0 did not ask the module, so their second apply re-keyed such a table from `NOCASE` to `BINARY`, and nothing tells that key from one declared `collate binary`. Declaring `collate nocase` switches it back, and is refused when two keys differ only in letter case. A 6.4.0 or older engine that opens a newer database still makes the switch at its next apply.

## Applied-state snapshot (the unchanged-schema fast path)

Re-applying an unchanged declaration used to pay for a full comparison to be told nothing changed, and `computeSchemaDiff` is two thirds to three quarters of a no-op apply's cost. `apply schema` therefore keeps, per `Database` and per (lowercased) schema name, an **applied-state snapshot**: what the declaration rendered to, what the live catalog rendered to, and the effective `default_collation`, as of the end of the last successful apply whose migration plan came out **empty**.

On the next apply the physical branch collects the catalog as before, re-renders both sides, and compares. On a three-way match it skips `computeSchemaDiff` and `generateMigrationPlan` entirely; everything else — schema creation, the seed loop, the empty-plan hook behaviour — is unchanged.

| | rendered by | includes |
|---|---|---|
| declared side | `renderDeclaredSchemaCanonical` (`schema/schema-hasher.ts`) | the `isLogical` kind prefix + the schema's `using (default_vtab_module …)` defaults (they pin the module of tables declared without `using`) + `generateDeclaredDDL`, **tags included** |
| catalog side | `renderCatalogForComparison` (`schema/catalog-rendering.ts`) | every field of every `Catalog*` interface, each category sorted so live `Map` insertion order cannot matter, encoded as one JSON text so no value can imitate the separators |

**Why skipping is sound.** `computeSchemaDiff(declared, catalog, renamePolicy, defaultCollation, normalizeColumns)` reads nothing but its five arguments. On a hit, two of them render identically to the recorded strings and `defaultCollation` is compared directly. `renamePolicy` is inert when there are no differences — there are no name-change pairs for a policy to police. `normalizeColumns` answers from the declaration, the catalog's module arguments and `defaultCollation` alone, because the module hook behind it must be a pure function of the schema it is handed. (`allow_destructive` and `destructive_apply_policy` likewise only gate a plan that destroys data, and an unchanged schema's plan is empty.) So the diff would again be empty.

**Duplicate-name checks are among the skipped work.** `computeSchemaDiff` is also where the
`table`/`view`/`materialized view` and `assertion` duplicate-declared-name rejection
([SCH-003](invariants.md#sch-003--a-declared-schema-names-each-object-once)) and the declared-index-name
arm of the per-schema index-name-uniqueness check ([SCH-001](invariants.md#sch-001--index-names-are-unique-per-schema))
live, so the fast path skips them too. That is safe rather than a hole for the same reason as above:
a snapshot is recorded only after a diff that *succeeded*, so it can never describe a
duplicate-bearing declaration, and adding a duplicate changes the declared rendering — which makes
the fast path miss and the diff run. Any future declaration-shape guard added to the differ
inherits the same requirement: it must be defeated by a change the declared rendering shows.

**Why it is recorded only after a verified-empty plan.** At write time this process has *observed*, via a real diff, that the catalog matches the declaration. Two consequences are features rather than accidents:

- The very first apply on a fresh database migrates, so it records nothing; the *second* apply diffs, finds the plan empty, and records; the third and later are fast. This preserves `apply schema`'s self-healing property — if DDL generation were ever imperfect, a repeat apply still re-diffs rather than being told by a cache that everything is fine.
- A failed apply (a mid-migration DDL failure, a module refusing the final commit, a seed failure) records nothing, so the next apply reconciles in full. A snapshot an *earlier* apply recorded stays valid across a later restored failure, precisely because the restore returns the catalog to the state that snapshot describes (see [Failure and restoration](#failure-and-restoration)).

A snapshot is a claim about a *pair* of renderings — "these two were once verified equal" — not about a moment in time, so it survives a later re-`declare schema` (a byte-identical redeclaration still renders the same and still hits) and survives an intervening migrating apply (drift makes the compare miss; repairing the drift makes it match again). `removeDeclaredSchema` clears it, since nothing is left to compare against.

**Not covered, deliberately:**

- **`diff schema`** — a preview; no cache read, no cache write, ever.
- **`explain schema`** — keeps returning the tag-stripped version hash (see [Schema Hashing](#schema-hashing)).
- **Logical schemas / lenses** — the `isLogical` branch returns before catalog collection and has real side effects on every apply (lens compile, snapshot rotation, module notification). No fast path there.
- **Reserved-tag warning advisories** — `computeSchemaDiff` raises tag diagnostics. The `severity:'error'` ones throw, so an apply that recorded a snapshot never had one; the `severity:'warning'` ones go to a debug logger and are not re-logged on a fast-pathed apply. This is the one observable difference, and it is debug-log-only.
- **A second `Database` over the same store, or a store reopen** — each connection has its own `DeclaredSchemaManager` and starts with an empty snapshot map, so it always reconciles first. In particular this does **not** help the declare-and-apply-once-per-process-start case; serving that needs the snapshot persisted alongside the catalog.

Measured on the synthetic 54-table / 14-view declaration of `bench/apply-schema-unchanged.mjs` (median of 9, one Windows box — treat the ratios as the finding):

| declaration | full-diff no-op | fast-pathed no-op | |
|---|---|---|---|
| 20.4 KB | 1.73 ms | 0.75 ms | 57% off |
| 62.9 KB | 3.48 ms | 1.20 ms | 65% off |
| 112.7 KB | 5.79 ms | 1.69 ms | 71% off |

The fast path removes `computeSchemaDiff` (1.01 / 2.44 / 4.03 ms) and adds a catalog render plus a string compare (0.21 / 0.51 / 0.77 ms and 0.004 / 0.010 / 0.017 ms); `collectSchemaCatalog` (0.39 / 0.48 / 0.62 ms) is still paid on both paths. The smallest declaration varies most between runs: 52–61% off across three. Storing the rendered strings rather than hashing them is what removes hash-collision risk from the comparison — the cost is memory proportional to the schema's DDL (275 KB catalog + 109 KB declaration at the top size measured).

The catalog rendering is a single JSON text in which every object is a fixed-arity positional tuple and an absent value is `null`. `JSON.stringify` escapes every name, DDL text, `DEFAULT` and tag value, so none can imitate the punctuation between fields or items, and a JSON text parses back to exactly one value: two catalogs render alike only if they agree field for field, apart from the orderings, the absent-vs-empty tag distinction and an index's absent-vs-`false` `implicit` flag, all of which the differ ignores anyway. The rendering is built with a single `join` rather than wrapped as `'[' + … + ']'`, because the wrapped form leaves a V8 rope that the compare has to copy flat on every apply (0.057 ms vs 0.009 ms at 234 KB). Compared with the earlier space- and newline-joined text, the JSON framing costs about 0.15 ms of render time at the top size (0.60 → 0.77 ms on the same machine) and shrinks the rendering from 310 KB to 275 KB.

## Logical schemas and lenses

`declare logical schema X { ... }` declares a design-only schema (`kind: 'logical'`) — columns and *logical* constraints, no module / index / storage. At `apply schema X` the lens compiler aligns each logical table against a basis schema and registers an inlined effective view body, so reads ride the standard view path and writes ride [view updateability](view-updateability.md).

`declare lens for X over Y { view T as <select> ... }` is a **sibling statement** (parsed to `DeclareLensStmt`, stored on `DeclaredSchemaManager` keyed by the logical schema name) that binds logical schema `X` to an **explicit basis** `Y` and supplies per-table sparse overrides:

```sql
declare logical schema X { table Car (id int primary key, maxSpeed int, color text); }
declare lens for X over Y {
  view Car as select id, speed as maxSpeed from Y.CarCore;   -- rename; color gap-filled
}
apply schema X;
```

The override projection covers some columns (by output name); the default mapper gap-fills the rest from the override's `FROM`, and every logical column must end up mapped (an uncovered column the basis cannot back is a compile error). `over Y` is the explicit basis, resolving the auto-inference ambiguity with multiple physical bases. Inspect the composed result with `quereus_effective_lens(schema, table)`. See [Lenses and Layered Schemas](lens.md) for the full model — the name-based / re-read-from-source merge and the gap-fill fidelity boundary.

### Acknowledging lens advisories (`quereus.lens.ack.*` / `quereus.lens.policy.*`)

At `apply schema X` the lens prover emits **coded, sited advisories** (`lens.no-backing-index`, `lens.no-answering-structure`, `lens.partial-override`, `lens.getput-lossy`, `lens.unenforced-constraint`) onto the deploy report. A developer accepts one in source with a reserved tag on the logical table (or a constraint), so the suppression is version-controlled and reviewable rather than an out-of-band suppress-list:

```sql
declare logical schema X {
  table Car (id int primary key, vin text, unique (vin))
    with tags (
      -- acknowledge the no-backing-index advisory for the vin constraint:
      "quereus.lens.ack.no-backing-index:vin" = 'low-write table; commit-time scan accepted',
      -- (optional) force a conscious decision on that code for this table:
      "quereus.lens.policy.require-ack" = 'lens.no-backing-index'
    );
}
```

- **`quereus.lens.ack.<code>[:<target>]`** — acknowledges the advisory whose `<code>` (the `lens.`-stripped advisory code) it names; the optional `:<target>` narrows to a column/constraint. The value is a **required rationale**; an empty rationale still suppresses but surfaces an empty-rationale meta-warning on the report. A trailing `#fp=<digest>` token records the advisory's fingerprint (it round-trips through DDL export) so the advisory **re-surfaces** when the underlying facts change; a bare rationale, with no `#fp=`, is honored unconditionally.
- **`quereus.lens.policy.error-on` / `quereus.lens.policy.require-ack`** — a per-logical-table escalation policy (CSV of advisory codes, **default-empty**). `error-on` codes are always hard errors an ack cannot suppress; `require-ack` codes are hard errors only when *un*-acknowledged (a valid ack clears them). Escalation errors abort the deploy atomically alongside the prover's blocking errors.

The deploy summary tallies `acknowledged: N` (`LensDeployReport.acknowledged.length`); `select * from quereus_lens_advisories('x')` expands the full list — one row per advisory with its `status` (`active` / `re-surfaced` / `acknowledged` / `acknowledged-unconditional`), rationale, and current/recorded fingerprints. All `quereus.lens.*` tag shape/site validation lives in the typed registry `src/schema/reserved-tags.ts`. For the governance model — which facts each fingerprint covers, the cardinality bands, and the full status semantics — see [Lenses and Layered Schemas](lens.md).

## Migration Order

`generateMigrationPlan` is the single ordering authority; `generateMigrationDDL` is a thin wrapper over it (`plan.map(s => s.sql)`). `diff schema` shows the wrapper's strings; `apply schema` walks the plan. Because the preview text and the executed statement are two fields of one object, the two can never disagree.

A create step (and the `set maintained as` re-attach) carries the statement AST its DDL was rendered from, so `apply schema` executes a **spine clone** of it instead of re-lexing text the differ just produced. The clone is required, not defensive polish: a step's AST is (a subtree of) the statement `DeclaredSchemaManager` holds — the schema qualifiers spread only the outermost node, so a view's `select`, an assertion's body and a `set maintained as` body are the declaration's own subtrees on **every** target schema — while the create emitters retain what they execute (`ViewSchema.selectAst` and its assertion / maintained-table counterparts) and rename propagation rewrites those catalog bodies *in place*. Handing over the original node would let a later `ALTER TABLE … RENAME` silently rewrite the declaration, at which point `diff schema` stops reporting the drift it exists to report. Because `spineCloneAst` copies the whole statement while the catalog retains only a few subtrees of it, the clone costs roughly what the parse it replaces costs (measured over 68 creates: 0.91 ms clone vs 1.07 ms parse on a 20.4 KB declaration; 3.57 ms vs 3.13 ms on a 112.7 KB one) — so a create-heavy `apply schema` nets a few percent off the migration loop, not the large win the uncloned form appeared to offer. Reclaiming it means moving ownership into the create emitters so each copies only what it stores. Template-built steps (renames, drops, column/constraint alters, `SET TAGS`) carry no AST and are parsed as before. Either way the log line and the `Failed to execute DDL: …` wrapper name `step.sql`, so error text is identical on both branches. One consequence: an error raised while executing a create now carries the source location of the **declaration**, not of the generated DDL string — on the *cause*, since the `Failed to execute DDL: …` wrapper supplies no line/column of its own.

Pairing the two guarantees they name the same statement, but it does not by itself guarantee they *mean* the same statement — a renderer that dropped a field would make `apply schema` do more than `diff schema` previewed. `schema-differ.spec.ts` § "the paired AST and its rendered DDL mean the same statement" pins that property over every create form: re-parsing a create's own `sql` must reproduce its `ast`, modulo source positions and exactly two normalizations the schema builder applies anyway — collation-name case (`validateCollationForType` upper-cases) and `moduleArgs: {}` vs absent (`resolveModuleInfo` does `stmt.moduleArgs || {}`). Adding a field to a create's AST node without teaching `ast-stringify` to render it fails there.

The plan produces DDL in a fixed order:

1. **Renames first** — `ALTER TABLE ... RENAME TO` for **tables** with a stable identity hint (`quereus.id` / `quereus.previous_name`). This frees the old name before any create reuses it and lets the engine's rename rewriter propagate references through dependents. Hinted **view / index** renames emit no DDL here (no rename primitive exists) — they are realized as drop(old) + recreate(declared) in the phases below; the non-table `RenameOp`s on `SchemaDiff.renames` are metadata only. The one exception is a table renamed onto the name of a view the plan drops: tables and views share one set of names, so the plan then starts with every `DROP ASSERTION`, every `DROP MAINTAINED` and every `DROP VIEW`, in that order and under the old table names, and the renames follow. All of them move, not only the ones that involve that view, because a body that reads the view has to come back after the rename is undone; otherwise undoing the rename would rewrite it to read the table. A view that stays and reads the name reads the table afterwards, and a maintained table that stays and reads it is stale until it is refreshed. A rename onto the name of a table or maintained table that the same declaration removes is refused.
2. **Drops second** — first `ALTER TABLE … DROP CONSTRAINT` for every constraint the declaration removes or changes, on every table, then `DROP TABLE`, `DROP VIEW`, `DROP INDEX` for objects neither declared nor consumed by a rename. The constraint drops go first so a rule the declaration removes or changes cannot refuse a later step: a foreign key would refuse its parent's `DROP TABLE` while rows reference it, and a CHECK reading a column bare would refuse that column's `RENAME COLUMN` onto a context variable's name. `DROP CONSTRAINT` resolves by name only, so it needs nothing before it, and it still precedes every `ADD CONSTRAINT`, every `RENAME CONSTRAINT` (which may take over a dropped name) and the `ALTER PRIMARY KEY` a dropped UNIQUE could otherwise strand. A foreign key the declaration keeps is not dropped, so it still refuses its parent's `DROP TABLE` while rows reference it, before any rows are lost. The one exception is a declaration that may still refer to an object it removes: a rule of the declared schema reaches the object, or reaches into another schema where the differ cannot follow it, so the differ releases no drop (see [Redefining what a rule reads](#redefining-what-a-rule-reads)), or a declared foreign key names the removed table (`SchemaDiff.removalsStillReferenced`). Such a plan usually cannot finish, so its constraint drops wait for stage 2 of step 4. A rule the declaration changes then keeps its old body until the object is dropped, and if that body reads the object the drop is refused before any rows are lost, instead of the re-add failing after a `DROP TABLE` has run. Views are dropped in one order whatever they read: declared views first, in declaration order, then removed ones in catalog order. The restore can recreate them in reverse regardless (see [Restoring a failed apply](schema-undo-plan.md#restoring-a-failed-apply)).
3. **Creates third** — `CREATE TABLE` for new plain tables. A table a foreign key names is created before the table naming it, so a module that checks or resolves a foreign key as the child is created sees the parent first. The sort is stable on declaration order (`orderDependenciesFirst`), and tables in a cycle keep declaration order. `CREATE VIEW` is *not* here, and neither is a new maintained table (`CREATE MATERIALIZED VIEW`, `CREATE TABLE … MAINTAINED AS`, or the recreate of a backing-module move): each plans its body as it runs, so they are sorted into stage 2 of step 4. A plain table whose foreign key names a new maintained table is therefore always created before its parent. The memory and store modules do not check a foreign key's parent at create, so this applies on both; a module that resolves the parent at create time gets no help in this case. `CREATE INDEX` and `CREATE ASSERTION` are not here either: they run after step 4 (see below).
4. **Alters, view creates and maintained creates** — in stages that span every altered table, because an `ALTER` validates what it refers to and one table's statement can refer to what another table's statement changes. A table's own steps keep the relative order the stages give them.
   1. `RENAME COLUMN`, all tables, so every later statement in any table sees post-rename names.
   2. Per table: `ADD COLUMN`, `ALTER COLUMN`, `RENAME CONSTRAINT` (free a name before any re-add), then `ALTER PRIMARY KEY`. In the exception step 2 describes, the table's `DROP CONSTRAINT` steps run here too, after `RENAME CONSTRAINT`. A table comes after the tables, new views and new maintained tables its added columns name in an inline foreign key or a DEFAULT, CHECK or generated expression, because those arrive inside `ADD COLUMN`, and after any new view or maintained table those views reach. These steps stay together per table because `ADD COLUMN … references t` checks `t`'s primary key as it stands, so it has to run after `t`'s own `ALTER PRIMARY KEY`. An inline foreign key that lists only columns its parent already has (by name, or by a rename hint, since `RENAME COLUMN` has run) only prefers to follow the parent: it still validates the child's existing rows under the parent's collation and type as they stand, so it follows the parent's `SET COLLATE` when it can, but gives way when the parent's own added columns need the child first, directly or through a new view or maintained table whose body names the child. So `t.d … references u(z)` needing the new `u.z` beside `u.z … references t(id)` runs `u` first in either written order. A foreign key with no column list, or one naming a table this plan drops and recreates, has to follow.

      `CREATE VIEW`, `CREATE MATERIALIZED VIEW` and `CREATE TABLE … MAINTAINED AS` run in this stage too, because each plans its body as it runs. Such a create runs after every table's stage 2 steps, unless a table's added column reads it, directly or through other declared views, including an existing view over a view this plan recreates. Then it goes ahead of that table. A new view or maintained table also follows the new views and maintained tables it reaches, whether its body names them or it reads them through other declared views, including one this plan leaves alone; so a plain view follows the new maintained table it reads. A chain that passes through another schema's view gives no order, so write the view it reaches first. The create is ordered after every altered table, not only the ones it names, because a table it reaches through an existing view is not in its statement, and `diff schema` plans without a catalog. Where those preferences conflict, following a table the body names wins. The statement executes as declared, since `RENAME COLUMN` has already run. A new maintained table therefore fills after the stage 2 alters, so its rows reflect added columns' DEFAULTs and retyped values.
   3. `ADD CONSTRAINT`, all tables, after every table's columns and key are in place. Named foreign keys in two tables can therefore point at each other's new columns.
   4. `DROP COLUMN`, all tables, after every table's `DROP CONSTRAINT` has cleared the guards that refuse dropping a column still referred to. A DEFAULT or generated expression has no constraint to drop first, so a table's drops come before those of the tables its dropped columns' expressions read.
   5. `SET TAGS`, all tables, last, because a constraint's tags can name a constraint from stage 3.

   Tables with no such reference between them keep declaration order in every stage, using one stable sort (`orderDependenciesFirst`, `schema/dependency-order.ts`): the earliest declared table whose dependencies are met goes next, and tables in a cycle keep declaration order, unless a new view or maintained table that one of them reads has to run after another of them. A plan that alters one table is simply that table's steps in stage order.
5. **Index and assertion creates last** — `CREATE INDEX` and `CREATE ASSERTION`, after every table alter and maintained re-attach. Both resolve their columns/body against the live catalog, so one that references a column the same plan adds (`ADD COLUMN`) or renames (`RENAME COLUMN`) must run after it. Nothing in the alter block depends on a new index existing, and `DROP INDEX` stays in step 2 so a version that removes an index together with its column still works.

This ordering frees dropped tables' names before creates run. It also means the order tables are written in does not decide whether a declaration applies, when some order of the plan's steps can reach the end state. A constraint `ADD` lands after all `CREATE TABLE`s and every table's column and key changes, so a declared FK added to an existing table can reference a freshly-declared parent, or a column another existing table gains in the same plan.

**Known limit of a rename onto a dropped view's name.** A body that reads the view can still be there when the rename runs: a view or maintained table that stays, or a CHECK or DEFAULT the plan changes later. If a step after the rename then fails, undoing the rename rewrites that body to read the table, and the apply reports the schema as partially migrated. The rows are kept. Correct the declaration and re-apply, or, to keep the old schema, redefine that body by hand.

**Known limits of the alter stages.** The stage 2 and stage 4 ordering works per table. It finds tables from names written directly in a column definition. These cases are not covered:

- **Inline references that form a cycle.** `t.d … references u(z)` beside `u.z … references t(d)` fails in every order, because each needs the other inside `ADD COLUMN`. Declare at least one as a named table-level foreign key, which moves it to stage 3.
- **References through a view.** A DEFAULT reading an existing view over `t` gives no ordering edge to `t`, so declaration order holds. Adding: `u.z … default ((select max(d) from v))` with `v` as `select * from t` fails when `u` is written first and `t` gains `d`. Dropping: the same `u.z` and `t.d` both removed fail when `t` is written first.
- **A table that gains a column and a reader of a new view over it.** `t` gaining `d` and also `z … default ((select m from w))`, with `w` a new view or materialized view reading `t.d`, fails: stage 2 keeps one table's steps together, so `w` runs first and does not find `d`. The same holds for a CHECK or generated column. Splitting the added columns would change the order columns are declared in. Add `d` in an earlier apply.
- **Dropped columns whose expressions read each other.** Neither `DROP COLUMN` can go first. Remove the DEFAULTs in an earlier apply.

A failure while adding a column reports the step's error and restores the catalog. A refused `DROP COLUMN` instead reports the schema as **partially migrated**: the step is marked irreversible before it runs, so the plan's earlier steps stay applied even though the refused drop itself changed nothing (see [Failure and restoration](#failure-and-restoration)). A `CREATE VIEW` or a maintained create that fails after a `SET DATA TYPE` in the same plan reports the same, because the retype has already run and cannot be undone. Correct the declaration and re-apply.

## Undo plan

Moved to [Undo Plan](schema-undo-plan.md).

## Failure and restoration

A migrating `apply schema` is **all-or-nothing**, with one stated residual. The loop executes the plan under an undo journal; when a step fails, the journal runs in reverse, the catalog is checked against its pre-apply state, and the step's own error is rethrown — the apply either happened or it did not. The residual is a data-destroying step: `DROP TABLE`, `DROP COLUMN` and `ALTER COLUMN … SET DATA TYPE` are the three the planner marks `irreversible`, and once one has run (or is the step that failed) the apply is no longer restorable. A later failure then reports the schema as **partially migrated**, naming the step that cannot be undone, with the original failure as `cause`; the same wrapped error is raised when an undo statement itself fails or the post-unwind catalog does not match. Under `destructive_apply_policy = 'strict'` those three steps are exactly the ones the `allow_destructive` gate refuses, so a plan containing one runs only after the user acknowledged it, and an unacknowledged apply never carries this residual. Under the default `'permissive'` they run unacknowledged, so an unacknowledged apply can carry it.

The guarantee also covers a **refused commit**: a module that throws from `endSchemaBatch` after every step ran fails the apply just as a failing step does. The apply is unwound and the module's own error is rethrown, so a retry re-plans and re-sends the DDL. The same residual applies: if a data-destroying step ran, nothing is unwound and the error reports the schema as partially migrated, with the module's error as `cause`. The catalog is then ahead of a store that refused, so a retry diffs clean and can succeed with nothing written; retrying does not repair it.

The undo cannot take back a commit, so a **primary-key change that needs a rebuild is refused** unless it is everything the apply does. A module that cannot re-key in place changes a key through the engine's shadow-table rebuild, which commits its row copy before dropping the original. An apply runs in one transaction, so that commit would commit the earlier steps, and a later failure could not take the rebuild back. A rebuild therefore runs only when the plan has exactly one step, no seed rows will be applied, and no registered module defines `endSchemaBatch` (any of them could refuse the commit). Otherwise the apply fails with `ERROR`, naming the table and module; run `alter table … alter primary key (…)` on its own in autocommit, then re-apply. A module that re-keys in place, as both built-in backends do, never reaches this. Detail: [Undo Plan § A primary-key rebuild](schema-undo-plan.md#a-primary-key-rebuild).

The undo is ordinary DDL, so the restore is **tier-independent** (every `ddlTransactionality` tier, nothing new for module authors). After a failed step it runs inside the module batch, before `endSchemaBatch(error)` fires; after a refused commit that batch is closed, so it runs in a second one. Inside an explicit transaction a failed apply restores to the pre-apply point and leaves the transaction open — savepoint-like. Under `ddl_transaction_policy = 'strict'` a refused forward step is unwound like any other failure, with no new exposure. A restored failure announces no schema events; an unrestorable one keeps the events of the steps that landed. Outside the guarantee: **seeding** (`with seed` runs after the loop, so a malformed seed row aborts with the migration already applied) and a table's **constraint storage order** (a restored constraint is re-appended; the differ keys constraints by name and is unaffected). Executor detail: [Undo Plan § Restoring a failed apply](schema-undo-plan.md#restoring-a-failed-apply).

## Redefining what a rule reads

No statement replaces a view in place, so a changed view is planned as `DROP VIEW` plus `CREATE VIEW`, and a maintained table moving to another backing module as `DROP TABLE` plus a recreate. A table's CHECK, DEFAULT or generated expression may read such an object, directly or through further views, and the guard on the drop (`assertNoExpressionDependsOn`) refuses to break it. Inside `apply schema` that refusal has two exceptions:

**A drop passes the guard when this plan creates the same object again under the same name**: the name is in both `viewsToDrop` and `viewsToCreate`, or both `tablesToDrop` and `tablesToCreate` (`objectsRecreatedByDiff`, held on `Database._setSchemaRecreatedObjects` around the migration loop). Nothing writes rows while the object is absent, because seeds run after the plan.

**A drop also passes when the declaration removes the object together with every rule that reads it**: the rule is gone from the declared table, or rewritten off the object, and the plan's `DROP CONSTRAINT`, `ADD CONSTRAINT` or `SET DEFAULT` carries that out. A CHECK the declaration removes or rewrites is dropped before any object (see [Migration Order](#migration-order)), so it no longer reads the object when the drop is judged. The exception is what lets the drop past a DEFAULT, which the plan changes later with `SET DEFAULT`, and past a CHECK the plan keeps, when the CHECK reaches the object through a view the plan redefines. The differ records these drops as `SchemaDiff.releasedDrops`, held on `Database._setSchemaReleasedObjects` beside the recreated set. This covers a view removed with its DEFAULT, and a table removed while the view a CHECK reads moves off it (table drops run before view drops, so the old view body still reaches the table at its drop). What counts:

- Each table and view the plan drops without recreating is released only when no rule of the schema after the plan reaches it. Those rules are the declared tables' CHECKs, DEFAULTs and generated expressions, followed through the declared view and maintained-table bodies, plus the catalog's generated expressions on every kept table, since no plan step changes a generated expression.
- It is all or nothing. If any removed object is still reached, nothing is released and every drop is judged as before. The plan would fail at that object's drop anyway, and a released `DROP TABLE` ahead of it would already have destroyed rows. So removing a table and the view over it while a CHECK keeps reading the view is still refused at the `DROP TABLE`, with the rows intact. Such a plan also keeps its `DROP CONSTRAINT` steps until after the object drops, so a CHECK it rewrites still holds its old body when each drop is judged. Moving a CHECK off a removed table onto another schema's view that still reads the table is refused that way: the differ cannot follow that view, so it releases nothing, and the old CHECK refuses the `DROP TABLE`.
- Nothing is released when a walk from a declared rule names an object in another schema, because the differ cannot follow that object's body.
- The release covers only rules on tables in the schema being applied. A rule on another schema's table is outside the declaration and still refuses the drop.
- After the last step, the apply fails if any rule still reaches a released object (`apply schema 'main': CHECK constraint 'pc' on table 'P' still reads removed 'main.v1' after the migration`). This is a backstop for a rule the plan failed to drop or rewrite; no known declaration reaches it. A removed view whose name a table holds now is skipped, because a rule that reaches the name reads that table; another schema's CHECK that followed the renamed table is such a rule. No rows are judged for a released object, since it no longer exists.

Otherwise the guard stays on. A declaration that removes a view while a CHECK still reaches it, directly or mid-chain, is refused. So is a hinted view rename whose CHECK stays on the old name, and a view a CHECK reads that is replaced by a table of the same name, created or renamed: that name spans the two buckets, so it is neither recreated nor released.

**After the last step, the existing rows are judged.** Every row-invariant CHECK reaching a recreated object, on any table in any schema, is scanned by `rejectCheckViolatedByExistingRows`, the check `ADD CONSTRAINT` makes, so its row-invariant filter and its `delegatesAddCheckValidation` opt-out apply the same way; a CHECK the opt-out skips is marked unverified, since nothing re-checked it. This matches what a user has to write by hand (`drop constraint`, `drop view`, `create view`, `add constraint`):

| what reads the object | a new view the rows violate | a new view that lost the column |
|---|---|---|
| row-invariant CHECK | fails: `CHECK constraint failed` | fails, even with no rows: `Column not found` |
| `check on insert` / `check on update` | applies | applies; surfaces on the next write that uses it |
| DEFAULT or generated column | applies | applies; surfaces on the next write that uses it |

A failure takes the failed-step path: the plan is unwound, or the schema is reported as partially migrated if a `DROP TABLE` already ran. The message names the CHECK and what it reads, since its body may not mention the object: `apply schema 'main': CHECK constraint 'pc' on table 'P' reads recreated 'main.v1' through view 'v2' and fails: …`, with the scan's error as `cause`. The rows are judged against the new view alone, so rows that already broke the CHECK before the apply fail it too, as they would fail `ADD CONSTRAINT`.

**Assertions keep their guard.** An unchanged assertion that reaches a recreated object through views or maintained tables is dropped first and recreated last, as one that names the object directly already was, and `CREATE ASSERTION` plans its body, so a new view that lost a column it reads fails there. The walk follows both the declared bodies and the catalog's. The catalog's are what the guard follows when the drop runs, which matters for a maintained table the plan re-attaches off the object later; only the declared ones spell a table's new name when the plan also renames it.

An assertion that reaches an object going away for good is not dropped first and stays refused at the object's drop. Letting it go first would fail at its recreate instead, and by then a `DROP TABLE` would have destroyed the rows.

**Known limits.**

- `diff schema` output run by hand is refused at a drop that a DEFAULT, or a kept CHECK through a redefined view, still reaches, because the exception exists only inside `apply schema`. The refusal names the rule, which is the way forward: drop it around the object. A removed or rewritten CHECK does not refuse, because the plan drops it first.
- An assertion in another schema is not in the catalog the differ sees, so it is not dropped first and refuses the drop.
- Between a released drop and the later `SET DEFAULT`, or the `CREATE VIEW` that redefines the view a kept CHECK reads through, the rule names a missing object. No plan step judges an existing table's CHECKs or DEFAULTs in that stretch (an `ADD COLUMN` backfill judges only the new column's own inline CHECKs).
- A view removed together with a generated column that reads it, from a table the plan keeps, is refused, because the catalog's generated expressions count on every kept table, including columns the plan drops.
- A stored generated column that reads the view keeps the values it already computed from the old body; the apply does not recompute them.
- A view whose rule also reads a NOT NULL mutation-context variable cannot be redefined. The scan has no context to supply, so it refuses as `ADD CONSTRAINT` does, with that command's wording. The same is true by hand.

## Yielding during an apply

A long `apply schema` gives up the thread between migration steps, between undo statements and between seed rows, once it has held the thread for about one 60 Hz frame (16 ms). Timers, I/O callbacks and interface events can then run, including on a module whose hooks do no real waiting, where every `await` would otherwise settle without returning to the event loop. A short apply never yields.

**This does not cancel anything.** After a `Promise.race` loses to a timeout, the apply keeps running and finishes or fails on its own, and statements issued meanwhile queue behind it. An `AbortSignal` passed to `exec` does not reach the apply's own statements, so it does not stop an apply either. There is no way to cancel an apply today.

What other work sees during a yield:

- **Ordinary statements** queue behind the execution mutex and run after the apply, against its final catalog. This has always been so.
- **`readConcurrency: 'committed'` reads** also wait while the migration runs, because the catalog at that point may hold a table or column that a later failing step takes back. While seed rows run they do not wait: the catalog is final by then and the rows are uncommitted, so they are invisible. See [SQL Transactions § Concurrent committed reads](sql-txn.md#86-concurrent-committed-reads).
- **`db.close()`** stops the apply at its next statement and waits for it to finish before tearing anything down; `endSchemaBatch` runs before `close()` resolves. The apply's next statement is refused with `Database is closed` and the apply rejects. Undo statements are refused the same way, so once a migration step has landed the apply also reports the schema as not restored. Do not treat that as a clean rollback: a module that folds the apply into a batch discards it when `endSchemaBatch` receives the error, and a module with no batch hooks keeps the steps that ran. The outcome differs when no migration statement is left to refuse. If `close()` lands after the plan's last step and there is no seeding, the apply resolves, because every step ran and the batch ends with no error. If it lands after the last step but before or during seeding, the apply rejects with the seed error (`Database is closed`) and no not-restored line, since the migration had already finished.
- **Synchronous catalog APIs** (`db.defineTable`, `db.registerModule`, direct `db.schemaManager` access) and option setters take no mutex, so a timer can call them mid-apply and they are not protected. If such a call changes the catalog, the restore check notices it, on the failure path only. Synchronous reads, including `db.prepare(sql).getColumnNames()`, see the catalog as it stands mid-apply.

Some work cannot yield, because yields only fall between statements. One slow step cannot be split (an `ALTER` backfilling 50 000 rows was measured holding the thread for 77 ms), and neither can a single module hook. Planning is synchronous (53 ms at 8000 tables), and logical (lens) deployment is synchronous and is not paced.

## Rename Detection

Moved to [Rename Detection](schema-rename-detection.md#rename-detection).

## Module Batch Hooks

Virtual table modules may opt into a per-`apply schema` batch via the optional `beginSchemaBatch` / `endSchemaBatch` callbacks on `VirtualTableModule`. When the migration loop has at least one DDL statement, the engine calls `beginSchemaBatch(db, schemaName)` on every registered module defining it (in registration order), runs the loop, then calls `endSchemaBatch(db, schemaName, error?)` on those modules in reverse order — passing the loop error on failure, `undefined` on success.

This lets a storage-backed module fold the whole migration into one substrate commit: open an in-memory overlay in begin, have subsequent `create` / `destroy` / `alterTable` calls join it, then commit (or discard) in end. Modules without the hooks are skipped. The idempotent fast-path (no DDL to run) skips both hooks. A batch can span several event-loop turns even if the module's hooks never wait, because the apply [yields between steps](#yielding-during-an-apply).

If `beginSchemaBatch` itself throws, already-started modules receive `endSchemaBatch(error)` with the begin failure and the error propagates out of `apply schema`.

A throw from `endSchemaBatch` depends on what came before it. After a failed step it is logged, so the original cause survives. After a clean loop it is a refused commit, which fails the apply: the engine opens a second begin/end pair and runs the undo DDL inside it, so "exactly once" holds per begin rather than per apply. A refusal must mean nothing from that batch reached the store, and a module that refused may receive undo DDL for changes its store never received, which it must accept. See [Undo Plan § A refused commit](schema-undo-plan.md#a-refused-commit).

## Seed Data

Declared schemas can include seed data (`seed <tableName> values ...`). Under `apply schema ... with seed`:

1. Each declared seed row is written as `INSERT INTO <tbl> VALUES (…) ON CONFLICT (<pk-cols>) DO NOTHING` — **idempotent**: a re-apply skips seed PKs already present rather than colliding. User-edited and non-seed rows stay in place, so a reopen never destroys user data and fires no `ON DELETE CASCADE`. (A table whose PK is empty — a `primary key ()` singleton — falls back to the untargeted `ON CONFLICT DO NOTHING`.)
2. Per-table, after all structural migrations complete (and after `endSchemaBatch` fires).
3. On **both** apply paths. The [applied-state snapshot](#applied-state-snapshot-the-unchanged-schema-fast-path) elides the diff and the migration plan, nothing else — so a table emptied since the last apply gets its seed rows back, which is the behaviour a user relies on and the only reading consistent with "observably indistinguishable from a full apply whose diff came out empty". Seeding is idempotent, so the repeat costs no correctness.

**One block per table** (SCH-003): `setSeedData` overwrites by key, so a repeat drops the first block's rows. `declare schema` rejects it before storing anything; the differ never sees `seed` items, so the guard cannot live at diff time.

### Rejected alternatives

- **Wipe-then-reseed** (`DELETE FROM <tbl>` unless freshly created). Freshness comes from diffing the in-memory catalog, which a reopen does not rehydrate for host-backed row data, so an already-seeded table reads as fresh, the wipe is skipped, and the bare `INSERT`s collide with persisted rows.
- **`OR REPLACE`.** Delete-then-insert, so re-seeding a parent with `ON DELETE CASCADE` children fires that cascade on every reopen — even when the values are byte-for-byte identical.
- **`OR IGNORE`.** Skips a row on **any** constraint failure (SQLite semantics), so a malformed seed row — a `CHECK` violation, a missing `NOT NULL`, a dangling child FK — vanishes without a diagnostic.

Targeting the PK keeps errors visible: `DO NOTHING` suppresses a row only when the conflict is at the PK columns. Every other violation aborts the apply, including a duplicate on a **secondary** `UNIQUE` index (whose conflicting row carries a *different* PK).

## Schema Hashing

`explain schema [<name>]` returns a short hash of the declared schema, for versioning:

```sql
explain schema main;
-- Returns: hash:a1b2c3d4
explain schema main version '2.0';
-- Returns: version:2.0,hash:a1b2c3d4
```

**The version hash and the reconciliation rendering are different strings, deliberately.** Both go through `renderDeclaredSchemaCanonical` (`schema/schema-hasher.ts`), but `computeSchemaHash` calls it on a **tag-stripped** copy first, because tags are non-behavioral metadata and must not move a schema's version. The differ, by contrast, *does* diff tags and emits `ALTER … SET TAGS` steps for them — so the [applied-state snapshot](#applied-state-snapshot-the-unchanged-schema-fast-path) uses the tags-**inclusive** rendering. Reusing the version hash there would silently skip a tag-only edit. Do not conflate the two. The schema's `using (default_vtab_module …, default_vtab_args …)` defaults are in both: they decide which module a table declared without `using` belongs in, so editing them is a behavioural change.

## Exporting a declaration

`exportSchemaDeclaration(db, schemaName = 'main')` (`schema/schema-export.ts`, exported from the package root) returns a live physical schema as a `DeclareSchemaStmt`. Render it with `astToString` (`@quereus/quereus/emit`); running that text and then `apply schema` recreates the schema.

```ts
const text = astToString(exportSchemaDeclaration(db, 'main'));
// declare schema main { table orders (…); view v (…) as …; index ix on orders (…); assertion a check (…); }
```

**What it contains.** Every object `collectSchemaCatalog` lists: tables (plain and maintained), views, indexes and assertions, each parsed from its catalog DDL and wrapped as a declaration item. A materialized view comes out as `table … maintained as …`, the form the catalog renders it in. The objects' own names are written without a schema qualifier; references inside bodies (view selects, CHECK expressions, a foreign key into another schema) are left as rendered, so a schema they name must exist before the apply.

**What it leaves out.** Engine-managed tables and hidden implicit covering indexes, as the catalog does. Also an *exposed* implicit index (`quereus.expose_implicit_index`): the UNIQUE constraint in the table's DDL carries the tag and recreates it, so a separate `unique index` item would duplicate the constraint. No `version`, no `using (default_vtab_module …)` clause, and no `seed` items: data is not part of a schema export.

**Order.** Tables, views, indexes, assertions, sorted by name within each group. Creation order is not used: `apply schema` creates in its own order (parents before children, maintained tables after plain ones), so a schema rebuilt from an export would otherwise export differently.

**Refusals.**

- A schema that does not exist: `no such schema: x`. The catalog of a missing schema is empty, and an empty declaration applied later would drop everything.
- A logical schema: `logical schemas cannot be exported`. Lens declarations are out of scope.
- An assertion whose CHECK expression is unavailable (its catalog entry fell back to the violation query; see the `NOTE:` in `assertionSchemaToCatalog`). That text never matches the live assertion.

**Session settings.** A table's `using` clause is omitted when it matches the exporting session's `default_vtab_module` / `default_vtab_args`, so the table lands on the importer's default module. Nothing else depends on the session: the catalog's with-`db` DDL (see [schema.md](schema.md)) leaves out a column's `null` / `not null` when it matches `default_column_nullability` and a `BINARY` collation always, so the export writes both back from the live column — nullability on every column, collation on every column whose type can take a non-`BINARY` default (text). An importer's `default_column_nullability` / `default_collation` therefore cannot change a column. One consequence: an exported `BINARY` text primary-key column is explicitly `collate binary`, so a store module's implicit key-collation override ([store-catalog-persistence.md § Per-column PK key collation](store-catalog-persistence.md#per-column-pk-key-collation)) does not apply to it on import.

Two properties are pinned by `test/schema/schema-export.spec.ts`: declaring the export on the database it came from leaves `diff schema` empty, and applying it to a fresh database — one running under different nullability and collation defaults — and exporting again reproduces the text byte for byte.

## DeclaredSchemaManager API

The `DeclaredSchemaManager` (via `db.declaredSchemaManager`) stores declared schema ASTs and seed data between `declare schema` and `apply schema` calls.

| Method | Description |
|--------|-------------|
| `setDeclaredSchema(schemaName, declaration)` | Stores a `DeclareSchemaStmt` AST |
| `getDeclaredSchema(schemaName)` | Retrieves stored declaration, or `undefined` |
| `hasDeclaredSchema(schemaName)` | Returns `true` if a declaration exists |
| `removeDeclaredSchema(schemaName)` | Removes declaration and its seed data |
| `setSeedData(schemaName, tableName, rows)` | Stores seed data rows (`SqlValue[][]`) for a table |
| `getSeedData(schemaName, tableName)` | Retrieves seed data for a specific table |
| `getAllSeedData(schemaName)` | Returns all seed data for a schema (`Map<string, SqlValue[][]>`) |
| `clearSeedData(schemaName)` | Clears all seed data for a schema |
| `getDeclaredRendering(schemaName)` | Canonical **tags-inclusive** rendering of the stored declaration (memoized), or `undefined` |
| `getAppliedSnapshot(schemaName)` | The [applied-state snapshot](#applied-state-snapshot-the-unchanged-schema-fast-path), or `undefined` |
| `setAppliedSnapshot(schemaName, snapshot)` | Records one — only valid after an apply that succeeded **and** produced an empty plan |

The manager holds declarations; it does not produce them from a live schema. For that, see [Exporting a declaration](#exporting-a-declaration) (`exportSchemaDeclaration`).

All name lookups are case-insensitive. The manager is stateful: re-declaring a schema clears its seed data and replaces earlier state. Re-declaring also drops the memoized rendering (it described the previous declaration) but **keeps** the applied snapshot, so a byte-identical redeclaration still takes the fast path; `removeDeclaredSchema` drops both.
