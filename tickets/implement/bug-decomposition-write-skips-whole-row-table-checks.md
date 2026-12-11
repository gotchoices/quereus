description: When a storage module keeps a table both whole and as per-column pieces, a write through the logical schema skips every rule declared on the whole table and everything that depends on it; let the module name the whole table, and have the logical schema read and write that table directly.
files:
  - packages/quereus/src/vtab/mapping-advertisement.ts  # StorageShape (l.62-73): add the optional rowRelation field; its doc comment says what a module states by setting it
  - packages/quereus/src/schema/lens-compiler.ts  # compile loop of deployLogicalSchema (branches l.131 / l.147 / l.157, slot l.183): new branch for a named whole-row relation; compileDefaultBody (l.708): extract compileNameMatchedBody; validatePrimaryAdvertisement (l.1823): validate the field; resolveBasisRelation (l.2050): take a BasisRelationRef
  - packages/quereus/test/util/whole-row-module.ts  # new: the test double (one row store read and written both whole and per column)
  - packages/quereus/test/lens-whole-row-relation.spec.ts  # new: validation and acceptance tests
  - packages/quereus-isolation/test/lens-whole-row-relation.spec.ts  # new: one test behind the isolation wrapper
  - docs/lens-default-mapper.md  # § The module mapping advertisement (new subsection "The whole-row relation"); § The `put` fan-out (scope sentence)
  - docs/lens-constraints.md  # § Double-enforcement and redundancy elision ("fires too" — say on which path)
  - docs/lens.md  # § quereus_effective_lens(schema, table): when advertised_member / advertisement_anchor are NULL
difficulty: medium
repro: verified
----
<!-- resume-note -->
RESUME: A prior agent run on this ticket did not complete.
  Prior run: 2026-12-11T02:33:15.344Z (agent: claude)
  Log file: C:\Projects\quereus\tickets\.logs\bug-decomposition-write-skips-whole-row-table-checks.implement.2026-12-11T02-33-15-342Z.log
Read the log to see what was done. Resume where it left off.
If the prior run hit a timeout or repeated error, be cautious not to rush into the same situation.
<!-- /resume-note -->

# A logical table whose module names a whole-row relation is read and written through that relation

This ticket resolves two fix tickets with one root: `bug-decomposition-write-skips-whole-row-table-checks` (CHECK and NOT NULL of the whole table are skipped) and `bug-decomposition-write-skips-whole-row-table-maintenance` (materialized views, watches, global assertions and foreign-key actions that depend on the whole table are skipped). Land the second as resolved by this one.

## Terms

- **Advertisement** — the `MappingAdvertisement` a module returns from `getMappingAdvertisements(db, basisSchema)`. A `primary-storage` one describes how one logical table is stored: an anchor relation plus member relations joined on a shared key (`StorageShape`).
- **Member** — one basis relation of that decomposition. A columnar module's members are per-column relations such as `t__col_v (key…, value)`.
- **Whole-row relation** — a basis table that presents the same rows whole: one row per logical row, one column per logical column. Lamina keeps one per basis table (`store.t` beside `t__col_id`, `t__col_v`, …).
- **Default lens** — the lens body the compiler builds for a logical table that has no `view T as …` override.
- **Fan-out** — how a write through a default lens over a decomposition is executed: one insert / update / delete per member.
- **Slot** — the `LensSlot` the compiler registers per logical table: its compiled body plus what write planning reads.

## What is wrong (reproduced 2026-12-09 on current source)

Run against `packages/quereus/src` with the test double specified below. Basis `main`: `create table t (id integer primary key, v integer, w integer null, constraint v_pos check (v > 0), constraint vw check (w is null or w > v))` with members `t__col_id`, `t__col_v`, `t__col_w` over the same rows; `declare logical schema app { table t { id integer primary key, v integer, w integer null } }`, `declare lens for app over main { }`, `apply schema app`.

| statement | observed | a direct write to `main.t` |
| --- | --- | --- |
| `insert into app.t (id, v) values (1, -1)` | ok | `CHECK constraint failed: v_pos (v > 0)` |
| `insert into app.t (id, v, w) values (2, 5, 1)` | ok | `CHECK constraint failed: vw (…)` |
| `update app.t set v = -1 where id = 2` | ok; `main.t` then holds `(1, -1, null), (2, -1, 1)` | refused |
| logical `v integer null`: `insert into app.t (id) values (1)` | ok; `main.t` holds `(1, null, null)` | `NOT NULL constraint failed: t.v` |
| `create materialized view mv as select id, v from t`; `insert into main.t values (1, 10, null)`; `insert into app.t (id, v) values (3, 30)` | `app.t` ids `1, 3`; `mv` ids `1` | `mv` holds both |
| `create assertion no_bad check (not exists (select 1 from t where v = 666))`; `insert into app.t (id, v) values (3, 666)` | ok | `Integrity assertion failed: no_bad` |
| `pragma foreign_keys = true`; `create table c (id integer primary key, tid integer references t(id) on delete cascade)` holding `(10, 1), (20, 2)`; `delete from main.t where id = 1`; `delete from app.t where id = 2` | `c` still holds `(20, 2)`; `main.t` is empty | `(20, 2)` removed |

A third symptom has the same root. With a second logical table `c { id integer primary key, tid integer null, constraint fk_t foreign key (tid) references t(id) on delete <action> }` over a plain basis table, `delete from app.t where id = 1` ignores the logical foreign key whatever the action: after `cascade` and `set null` the row `(10, 1)` is unchanged, and under `restrict` the delete succeeds. (This is the general gap `tickets/blocked/bug-lens-parent-fk-actions-skip-multi-table-parent.md` describes for any parent stored across several tables.)

## Root cause

A default lens over a `primary-storage` advertisement compiles to the member join (`compileDecompositionBody`, `lens-compiler.ts` l.147-155), and `decompositionStorage` (`planner/mutation/propagate.ts` l.192-196) sends every write through such a slot to the member fan-out. The DML executor runs its checks and its post-write pipeline for the tables it writes — the members. Nothing runs for the whole-row relation because nothing writes it, and nothing in `StorageShape` (`vtab/mapping-advertisement.ts` l.62-73) tells the engine that relation exists.

## The decision

`StorageShape` gains an optional field naming the whole-row relation. When the resolved advertisement of a logical table names one and the table has no override, the default lens is the name-matched projection over that relation — `select <logical columns> from <relation>` — for reads and for writes. The slot is an ordinary single-source slot, exactly what a logical table over a memory table gets today. The members are not used by the default lens.

Everything in both fix tickets then follows from existing behaviour: the write is ordinary DML on the relation, so its CHECK and NOT NULL rules, its defaults, materialized-view maintenance, change capture, foreign-key checks and actions, conflict clauses and RETURNING are the DML executor's own.

A module whose whole-row table has the logical table's name gets this effect today by not advertising the table at all; the field makes it explicit, independent of the name and validated, and keeps the members advertised for overrides, auxiliary access and the follow-up below.

Consequences, stated plainly:

- A module that sets the field gives up per-column reads through the default lens for that table. Reads go to the relation, whose own access planning decides what is read.
- The logical table is proved exactly as a name-matched lens over a table is, including read-conformance errors the member join only warned about. Observed: logical `w integer` (not null) over a whole table whose `w` is nullable deploys today through the member join with a `lens.nullability-mismatch` advisory, and is refused over the relation with `lens.nullability-mismatch` as an error. That is parity with the memory module.

Rejected:

- **Read through the members, write through the relation** (the first design of this ticket). The engine would rely on a write to the relation being visible through the members inside the same transaction. That cannot hold behind `IsolationModule`, which stages each table's uncommitted writes in its own per-connection overlay until commit, and the wrapper is the production composition of the one module known to need this (Lamina). It is kept as an opt-in for modules that can promise it: backlog `feat-lens-reads-members-while-writing-the-whole-row-relation`.
- **Keep the fan-out and replicate the direct write beside it** — evaluate the relation's rules at the logical-row seams, read the relation before and after each logical row in `emitViewMutation`, feed the images to `_maintainRowTimeCoveringStructures`, `_record*` and `executeForeignKeyActionsAndLens`, flag member writes for the module. A second copy of the executor's per-row pipeline, two extra reads per row, and its read of the relation after the member writes also fails behind the wrapper.
- **Teach the wrapper to keep the relation and the members in step.** It would have to synthesize member rows for pending relation rows without the module's surrogate key.
- **Find the whole-row relation by name.** A generic module can hold an unrelated table of that name beside tag-declared members (the tag-builder test in `packages/quereus/test/lens-advertisement.spec.ts` has `T` beside `T_core` / `T_ext`).

## Design

### The field

```ts
/** … what a module states by setting it, below … */
readonly rowRelation?: BasisRelationRef;
```

on `StorageShape`. An empty `schema` means the basis schema, as for a member's `relation`.

### What a module states by setting it

Write this on the field's doc comment and in the docs subsection.

1. **The relation is an ordinary table that accepts `insert`, `update` and `delete`.** The engine checks the catalog side of this (see Validation) and relies on it: every write through the default lens is DML on this table.
2. **Every logical column the advertisement maps is a column of the relation, by name.** The relation may have more columns. Validated; the engine relies on it to compile the body.
3. **The relation presents the decomposition's rows.** Once a transaction has committed, the relation and the member join return the same rows, and a write to the relation is reflected in the members. The default lens does not depend on this — it never reads the members of such a table. It is what the field means, and it matters to whatever does read the members: a hand-written override that names them, an auxiliary structure over the same rows, a direct query. Keeping it is the module's own business.

Not stated: that the two sides agree inside an open transaction or statement. The default lens touches one table, so nothing here needs it.

### No `quereus.lens.decomp.*` tag

Decision: only a module's own `getMappingAdvertisements` can set the field; `buildAdvertisementsFromTags` (`schema/mapping-advertisement-tags.ts`) is unchanged. A tag-declared decomposition's members are separately stored tables of a generic module; no second table presents their rows, so statement 3 would be false. Rejected: a tag for symmetry.

### Validation at advertisement resolution

In `validatePrimaryAdvertisement` (`lens-compiler.ts` l.1823), after the member tables are resolved, call a new `validateRowRelation(storage, memberTables, logicalTable, basis, db, hasOverride, errors)`. It returns at once when the field is unset. Each failure pushes one message to `errors`, so it surfaces through the existing aggregated error `lens: advertisement for logical table '<schema>.<table>' is invalid: …`, thrown by `resolveAdvertisement` (l.1776) before body compilation and before any catalog change. Checks in this order; stop after the first failure among the first three:

| condition | message pushed |
| --- | --- |
| the reference resolves to no table | `storage.rowRelation references basis relation '<schema>.<table>', which does not exist` |
| the table is a maintained table (`TableSchema.derivation` set — a materialized view's stored rows) or read-only (`isReadOnly`); a plain view's name resolves to no table and gets the first message | `storage.rowRelation '<schema>.<table>' must be an ordinary writable table` |
| the table is the resolved table of a member | `storage.rowRelation '<schema>.<table>' is also member '<relationId>'; the whole-row relation must not be a member` |
| a `logicalColumn` mapped by some member is not a column of it | `storage.rowRelation '<schema>.<table>' has no column '<logicalColumn>' (mapped by member '<relationId>')` |
| the logical table has no override and one of its columns is not a column of it | `storage.rowRelation '<schema>.<table>' has no column '<column>' for logical column '<column>'` |

Column names compare case-insensitively (`columnIndexMap`). The last row covers logical columns an EAV pivot member or a name-match backs, which the advertisement does not enumerate; it is skipped under an override, whose logical columns need not exist in the basis. Report a column once.

Change `resolveBasisRelation(db, member, basis)` (l.2050) to take the `BasisRelationRef` (`member.relation` at its existing call sites) rather than adding a second resolver.

Decisions:

- **The existing aggregated error, not a coded `lens.*` diagnostic.** Every other advertisement fault uses it; coded diagnostics come from the prover, which runs on a compiled body.
- **No rule relating the relation's primary key to the logical key.** The prover classifies each logical key against the relation's declared keys as for any name-matched lens (`classifyKeyConstraint`, `lens-prover.ts` l.1751): a logical key that is a key of the relation is proved and governed by it; one the relation does not declare is enforced at commit with the usual advisory.

### Compiling the lens

In `deployLogicalSchema`'s compile loop, between the override branch (l.131) and the decomposition branch (l.147), add a branch taken when there is no override and `advertisement.storage.rowRelation` is set:

- body: `compileNameMatchedBody(logicalTable, logicalSchemaName, rowTable, rowTable.schemaName)`, where `rowTable = resolveBasisRelation(db, storage.rowRelation, basis)` (validation guarantees it resolves and has every logical column);
- provenance: `{ logicalColumn, source: 'default' }` per column; `effectiveColumns`: the logical column names; `fromDecomposition` stays false.

```ts
/** `select <logical columns> from <basisTable>` — each logical column matched to the same-named column, in declaration order. */
function compileNameMatchedBody(logicalTable: TableSchema, logicalSchemaName: string, basisTable: TableSchema, basisSchemaName: string): AST.SelectStmt
```

is extracted from `compileDefaultBody` (l.708), which keeps its signature, resolves the table by the logical name as now, and delegates.

### What the slot carries

The slot (l.183) of such a table stores **no** `advertisement`, keeps `auxiliaryAccess`, and has no `injectedInds` (already gated on `fromDecomposition`, l.179). Everything else is as for the name-match branch.

Decision: drop the primary advertisement from the slot. Every reader of `slot.advertisement` takes it to mean "this slot's body is the member join":

| reader | what it does with it |
| --- | --- |
| `decompositionStorage` (`propagate.ts` l.192-196) | routes the write to the member fan-out |
| `makeOwningRelationResolver` (`planner/mutation/lens-enforcement.ts` l.106-127) | attributes each logical column to its member, so a lens constraint rides only that member's op |
| `collectLensRowLocalConstraints` (same file, l.453-454) | relation-qualifies the rewritten rule when there is more than one member |
| `memberSharedKeyColumnResolver` (same file, l.685-700) | builds the deferred re-read's hop through a member |
| `deriveSurrogateMemberKeys` (`lens-compiler.ts` l.562-575) | records surrogate members in the deployment snapshot |
| `readsNotNullColumnOfOptionalMember` (`lens-prover.ts` l.646-658) | demotes a nullability error for an optional member's column |
| `quereus_effective_lens` (`func/builtins/explain.ts` l.827) | reports the anchor |

A slot whose body is the relation but which still carried the advertisement would have its logical rules attributed to members and silently dropped by the per-op gate (`constraintsForOp`, `view-mutation-builder.ts` l.1631). This is not hypothetical: it is what a hand-written override over the whole table does today when the module advertises (see Overrides below). Rejected: keeping the advertisement and teaching each reader about the field — seven sites instead of one.

`auxiliaryAccess` is kept because `buildLensAuxiliaryAccessMarker` (`planner/building/lens-auxiliary-access.ts` l.45-70) joins an auxiliary structure to the body's output attributes by logical primary-key name and does not care what the body reads.

### What introspection and the deployment record report

No code changes; all of these read the slot or its body, and they report an ordinary single-table lens:

- `quereus_effective_lens`: `source = 'default'`, `inverse = 'inferred'`, `advertised_member` and `advertisement_anchor` NULL, `effective_sql` the projection over the relation.
- `view_info`: `effective_targets` names the relation.
- The deployment snapshot (`buildDeploymentSnapshot`, l.337) and therefore `notifyLensDeployment` and `quereus_basis_backfill`: `getBody` is the projection, `relationBacking` has the one relation, `surrogateMemberKeys` is absent.

Decision: nothing says "stored as a decomposition, addressed whole". These surfaces describe what the lens addresses, and the only party that knows about the unused members is the module that advertised them. The docs for the two `quereus_effective_lens` columns gain the sentence that they are NULL when the lens addresses the advertisement's whole-row relation.

### Overrides

Unchanged. The override branch still receives the advertisement, still conflict-checks a sparse override against the members, and its slot still stores the advertisement. A sparse override whose FROM is the whole-row relation is still refused as a re-anchor; lifting that is `tickets/plan/feat-sparse-override-may-read-the-whole-row-relation.md`, which reuses this field and its validation.

Found while checking this (observed on current source, not fixed here): a full override `view t as select id, v, w from main.t` on a table whose module advertises a decomposition deploys, and then no logical rule of that table is enforced on a write — a logical `check (v < 1000)`, a logical `unique (w)` and a logical foreign key all accept violating rows, while the same override over a module that advertises nothing refuses each. Cause: the readers in the table above ignore that the slot has an override. Filed separately as `bug-override-on-advertised-table-drops-logical-rules`.

### The isolation wrapper

No change. `IsolationModule.getMappingAdvertisements` (`packages/quereus-isolation/src/isolation-module.ts` l.761) forwards the advertisement, field included, and that is sound: the default lens then addresses one table, the wrapper keeps one overlay per table per connection, so a read through the lens sees the transaction's own writes and they commit or roll back together. The members' overlays are never involved.

### The test double: `packages/quereus/test/util/whole-row-module.ts`

A plain helper file (the mocha glob collects only `*.spec.ts`). It exports `WholeRowMemberModule implements VirtualTableModule<ColumnMemberTable, BaseModuleConfig>` and `ColumnMemberTable extends VirtualTable`. There is ONE row store: an ordinary memory table. The module owns only member tables.

- **Naming.** A member table is named `<whole>__col_<column>` (split on the last `__col_`), created `using <the module's registered name>` in the same schema as the whole table, which is created first with the default (memory) module. `bind(db, schemaName, memberName)` resolves `{ whole: TableSchema, columnIndex, keyIndices, isAnchor, keyOnly }` from the live catalog on every call; it throws for a name without the infix, a missing whole table, or a missing column.
- **Anchor.** The member of the whole table's first primary-key column; for an empty primary key, the member of the column named in `anchorColumns: Map<lower(whole name), column>`, else of the first column. The anchor of a keyed table is **key-only**: its columns are exactly the whole table's key columns in key order (a logical-tuple shared key threads the supplied key, so the anchor's key column must be the column the logical key maps to). Every other member has the key columns followed by one `value` column. For an empty key every member is `(value)`, declared `primary key ()`.
- **Storage access.** Through the memory module's backing host for the whole table (`whole.vtabModule.getBackingHost(db, schema, name)`), on the connection a direct statement on the whole table uses: the first of `db.getConnectionsForTable('<schema>.<whole>')` that `host.ownsConnection`, else `host.connect()` registered with `db.registerConnection`.
- **`query`.** Record the member table's name in `memberScans: string[]`. Read `host.scanEffective(conn, {})` fully into an array, then yield per row: the key for the key-only anchor, else `[...key, cell]`; a non-anchor member skips rows whose cell is null.
- **`update`.** Record `<member table>:<operation>` in `memberWrites: string[]`. `insert` on the anchor: if a whole row with that key exists return `{ status: 'constraint', constraint: 'unique', existingRow }`, else `applyMaintenance(conn, [{ kind: 'upsert', row }])` with every other cell null. `insert` on a non-anchor member: throw if no whole row has the key; return the same constraint result if the cell is already non-null; else upsert the row with the cell set. `update`: upsert the row with the cell replaced (throw on the key-only anchor). `delete` on the anchor: `{ kind: 'delete-key', key }` (a scalar for a one-column key, an array otherwise); on a non-anchor member: upsert the row with the cell set to null.
- **`getBestAccessPlan`.** `{ cost: 1000, rows: 100, handledFilters: request.filters.map(() => false) }`.
- **`getMappingAdvertisements(db, basis)`.** Group this module's tables in `basis` by whole table; for each group with an anchor return one `primary-storage` advertisement: `id` and `storage.anchorRelationId` = the anchor table's name; `logicalTable` = the whole table's name; one member per table (`relationId` = table name; `presence` `'mandatory'` for the anchor, `'optional'` otherwise; `columns` = each key column mapped to itself for the key-only anchor, else `[{ logicalColumn: <column>, basisExpr: { type: 'column', name: 'value' } }]`); `sharedKey: { kind: 'logical-tuple', keyColumnsByRelation }` naming each member's leading key columns; and `rowRelation: { schema, table }` of the whole table when the public flag `advertiseRowRelation` (default `true`) is set.

Decision: back the double by the memory module's backing host rather than a private map, so the whole table is a real memory table with the engine's own constraints, transactions, materialized views and foreign keys, and so that with `advertiseRowRelation = false` the double reproduces the bug (a member write lands in the whole table without its rules). The follow-up ticket needs the same double.

## Evidence (current source)

The slot this ticket compiles is the one a module gets today by advertising nothing. With the double made to return no advertisement (members still present beside `main.t`):

- `insert into app.t (id, v) values (1, -1)` → `CHECK constraint failed: v_pos (v > 0)`; `(2, 5, 1)` → `CHECK constraint failed: vw (w is null or w > v)`; an insert omitting `v` → `NOT NULL constraint failed: t.v`; `update … set v = -1` → `CHECK constraint failed: v_pos (v > 0)`. Member writes and member scans issued: 0 and 0.
- In one transaction with a savepoint: an update and a delete are read back, and `rollback to savepoint` restores the earlier rows.
- Materialized view `[(2, 21)]` after insert / update / delete; `Integrity assertion failed: no_bad [(1)]`; the basis cascade leaves `c = [(20, 2)]`.
- `insert or ignore`, `insert or replace`, `insert … on conflict (id) do update`, `insert … returning id, v, w` → `[(5, 8, null)]`, and a key update behave as on `main.t`.
- A prepared `insert into app.t (id, v) values (?, ?)` run again after `alter table main.t add constraint v_small check (v < 100)` fails with `CHECK constraint failed: v_small (v < 100)`.
- A logical `constraint lv check (v < 1000)` refuses `(1, 5000)` with `CHECK constraint failed: lens:lv (NEW.v < 1000)`.
- All eight statements of the singleton table in `bug-decomposition-conflict-clause-orphans-member-rows` § Second arm give the "direct basis result" through a name-matched lens over a `primary key ()` table.
- The logical foreign key of "What is wrong": `cascade` → `c = [(20, 2)]`; `restrict` → `FOREIGN KEY constraint failed: DELETE on 't' violates RESTRICT …`, nothing changed; `set null` → `c = [(10, null), (20, 2)]`.
- Behind the wrapper (engine from the built `dist` of 2026-12-09, wrapper from source; a memory module subclass advertising `t` as `t_id` + `t_v` with `rowRelation` `main.t`, wrapped in `IsolationModule`; a full override over `main.t` standing in for the new branch): inside a transaction a lens insert `(1, 10)` is read back through the lens; `(2, -1)` fails with `CHECK constraint failed: v_pos (v > 0)`; `rollback` leaves nothing; a committed `(3, 30)` is in `main.t` and `t_v` stays empty. The same setup without the override (today's fan-out) accepts `(2, -1)` and leaves `main.t` empty.

## Edge cases & interactions

- **An advertisement without the field** (every tag-derived one): the new branch is not taken; reads, writes and validation are exactly as today. Test 1.
- **A logical NOT NULL column over a nullable column of the relation** is refused at deploy. Intended (see The decision). Test 10.
- **Columns the statement does not supply and columns the lens does not expose** take the relation's declared default on insert and keep their stored value on update. Test 4.
- **Fan-out limits no longer apply to such a table**: a shared-key update, an UPDATE or DELETE predicate over a non-anchor column, RETURNING, conflict clauses and upserts are ordinary DML on one table. This removes the need for `feat-decomposition-key-update-rederives-the-anchor-surrogate` and `feat-decomposition-insert-resolves-conflicts-at-the-logical-row` for a module that sets the field. Tests 8 and 9.
- **Surrogate shared key**: the anchor key column's declared default is not evaluated by the engine for such a table; the module allocates as it does for a direct insert. By inspection (no member op is planned).
- **Logical foreign keys**, both sides, work as for any single-table lens, because `resolveSlotBasisSource` resolves the slot to the relation. Test 11. The blocked parent-side ticket still describes join-backed parents and decompositions that name no whole-row relation.
- **Auxiliary-access advertisements** for the table keep routing; they join to the body by logical key. By inspection of `buildLensAuxiliaryAccessMarker`. Behind the wrapper an auxiliary relation has its own overlay, as today.
- **Override present** (full or sparse): the new branch is not taken. By inspection of the branch order.
- **`quereus_basis_backfill`** diffs the previous and current deployment snapshots of one `Database`. If a module changed its advertisement between two applies in one process from "members" to "members plus whole-row relation", the differ would list the relation as a new basis relation to backfill from the prior member join, which is wrong (the rows are already there). A module sets the field from the start, so this is not reached; no handling.
- **The relation in another schema than the basis**: allowed, resolved like a member's relation; the body's FROM names the relation's own schema. By inspection.
- **Behind the isolation wrapper**: coherent by construction (one table). Wrapper test.
- **A failed deploy leaves the prior lens state**: the aggregated error is thrown before the clear-and-rebuild block. Asserted once in test 2.
- **Plan invalidation**: the write plan depends on the relation like any direct statement, so `alter table … add constraint` reaches the next run of a prepared statement. Test 12.
- **Direct DML on a member relation** stays outside this ticket: what a statement on `t__col_v` does is the module's business.
- **The in-flight ticket `bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes`** turns the wrapper's `getMappingAdvertisements` into a constructor-wired forward. It stays a pure forward; no conflict.

## Tests

`packages/quereus/test/lens-whole-row-relation.spec.ts` (a spec, not sqllogic: the logic runner in `test/logic.spec.ts` registers only the default module and has no per-file module hook). Setup as in "What is wrong" unless stated; statements go through `app.t`.

1. **without the field the lens still reads and writes the members** — `advertiseRowRelation = false`. In a transaction: after `insert into main.t values (1, 10, 20)`, `select id, v, w from app.t` → `[(1, 10, 20)]` and `memberScans` is non-empty; `insert into app.t (id, v) values (2, -1)` succeeds with `memberWrites` = `['t__col_id:insert', 't__col_v:insert']`, and `select id, v, w from main.t order by id` → `[(1, 10, 20), (2, -1, null)]`; after `rollback`, `main.t` is empty. (Guards the double and the unchanged branch, and shows the bug is still there without the field.)
2. **a malformed whole-row relation aborts the deploy** — table-driven, a subclass of the double replacing `storage.rowRelation`: a missing table → `/rowRelation references basis relation 'main\.nope', which does not exist/`; member `t__col_v` → `/is also member 't__col_v'/`; a materialized view over `t` → `/must be an ordinary writable table/`; `create table other (id integer primary key)` → `/has no column 'v'/`. Each: `apply schema app` rejects with `/advertisement for logical table 'app\.t' is invalid/`; for the first also assert `db.schemaManager.getSchema('app')?.getLensSlot('t')` is undefined.
3. **the lens addresses the whole table** — after one insert and `select id, v, w from app.t`: `memberScans` and `memberWrites` are both empty, and `quereus_effective_lens('app', 't')` has `effective_sql = 'select id, v, w from main.t'` and `advertisement_anchor` null.
4. **CHECK and NOT NULL of the whole table refuse a lens write** — the three statements of the first three table rows reject with `/CHECK constraint failed: v_pos/`, `/CHECK constraint failed: vw/`, `/CHECK constraint failed: v_pos/` (the update after a valid `(2, 5, 9)` insert); with logical `v integer null`, `insert into app.t (id) values (1)` → `/NOT NULL constraint failed: t\.v/`.
5. **a materialized view over the whole table follows lens writes** — insert `(1, 10)`, `(2, 20)`; `update … set v = 21 where id = 2`; `delete … where id = 1` → `select id, v from mv` = `[(2, 21)]`.
6. **a global assertion over the whole table is checked** — `insert into app.t (id, v) values (3, 666)` → `/Integrity assertion failed: no_bad/`.
7. **`on delete cascade` from the whole table runs** — `c` holding `(10, 1), (20, 2)`; `delete from app.t where id = 1` → `c` = `[(20, 2)]`.
8. **conflict clauses, upsert and RETURNING act on the row** — after `(1, 10, 20)`: `insert or ignore into app.t (id, v) values (1, 99), (2, 5)` → `[(1, 10, 20), (2, 5, null)]`; `insert or replace into app.t (id, v) values (1, 11)` → `[(1, 11, null), (2, 5, null)]`; `insert into app.t (id, v) values (2, 7) on conflict (id) do update set v = excluded.v` → `(2, 7, null)`; `insert into app.t (id, v) values (3, 8) returning id, v, w` → `[(3, 8, null)]`.
9. **a singleton resolves conflict clauses as the direct write does** — whole table `s (a integer, b text null, primary key ())`, members `s__col_a (value integer, primary key ())` (anchor) and `s__col_b (value text, primary key ())`, logical `s { a integer, b text null, primary key () }`. Eight cases, each on a fresh database, the seed inserted into `main.s` directly and the result read back from `main.s` (the oracle table of `bug-decomposition-conflict-clause-orphans-member-rows` § Second arm): seed `(1, 'a')`, `insert or replace into app.s values (2, 'b')` → `(2, 'b')`; seed `(1, 'a')`, `insert or replace into app.s values (2, null)` → `(2, null)`; seed `(1, 'a')`, `insert or replace into app.s (a) values (3)` → `(3, null)`; empty, `insert or replace into app.s values (1, 'a'), (2, null)` → `(2, null)`; seed `(1, 'a')`, `insert or ignore into app.s values (2, 'b')` → `(1, 'a')`; empty, `insert or ignore into app.s values (1, null), (2, 'b')` → `(1, null)`; seed `(1, 'a')`, `insert into app.s values (3, 'c') on conflict do nothing` → `(1, 'a')`; seed `(1, 'a')`, `insert into app.s values (3, 'c') on conflict do update set b = excluded.b` → `(1, 'c')`.
10. **deploy parity with a table stored whole** — logical `w integer` over a nullable `w`: `apply schema app` rejects with `/lens\.nullability-mismatch/`; the same schema with `advertiseRowRelation = false` deploys.
11. **logical rules and logical foreign keys apply** — logical `constraint lv check (v < 1000)`: `insert into app.t (id, v) values (1, 5000)` → `/CHECK constraint failed: lens:lv/`. Then, table-driven over the three actions with the logical child `c` of "What is wrong": `cascade` → `c` = `[(20, 2)]`; `restrict` → `/FOREIGN KEY constraint failed: DELETE on 't' violates RESTRICT/` and `main.t` keeps ids `1, 2`; `set null` → `c` = `[(10, null), (20, 2)]`.
12. **a constraint added to the whole table reaches a prepared lens write** — prepare `insert into app.t (id, v) values (?, ?)`; run `(1, 50)`; `alter table main.t add constraint v_small check (v < 100)`; run `(2, 500)` → `/CHECK constraint failed: v_small/`.

`packages/quereus-isolation/test/lens-whole-row-relation.spec.ts`:

- **behind the wrapper a lens write is read back, checked and rolled back** — a `MemoryTableModule` subclass whose `getMappingAdvertisements` returns one `primary-storage` advertisement for `t` (anchor `t_id (id)`, optional member `t_v (id, value)`, logical-tuple key, `rowRelation` `main.t`), wrapped in `IsolationModule` and registered; `create table t (id integer primary key, v integer, constraint v_pos check (v > 0))`, `t_id`, `t_v`, all `using` it; logical `t { id integer primary key, v integer }`, no override. In a transaction: `insert into app.t (id, v) values (1, 10)`; `select id, v from app.t` → `[(1, 10)]`; `insert into app.t (id, v) values (2, -1)` → `/CHECK constraint failed: v_pos/`; `rollback`; `select id, v from app.t` → `[]`. Then a committed `insert into app.t (id, v) values (3, 30)`: `main.t` = `[(3, 30)]`, `main.t_v` is empty. (The engine is reached through the built package here, so build before running it.)

## Docs

- `docs/lens-default-mapper.md` § The module mapping advertisement: a new subsection "The whole-row relation" after "Stitch-key uniqueness" — the field; the three statements and which of them the engine relies on; that the default lens for such a table is the projection over the relation for reads and writes, with the two consequences; the five validation checks; no tag form and why; overrides unchanged; the isolation wrapper forwards the field and why that is sound. Add the field to the validation sentence of the third paragraph. § The `put` fan-out: open by saying it applies to a default lens whose advertisement names no whole-row relation.
- `docs/lens-constraints.md` § Double-enforcement and redundancy elision: "the re-planned basis write's own check fires too" holds where the basis write is the write of the table that declares the rule — a single-table lens, including one that addresses a whole-row relation; on a fan-out the basis writes are the member writes, so only the members' own rules fire.
- `docs/lens.md` § `quereus_effective_lens(schema, table)`: `advertised_member` and `advertisement_anchor` are also NULL when the default lens addresses the advertisement's whole-row relation.
- Doc comments: `StorageShape.rowRelation`; `decompositionStorage` (a table addressed through its whole-row relation has no advertisement on its slot and never reaches it).
- `docs/mv-ingestion.md` needs no change: nothing new is ingested.

## TODO

1. Field and validation
   - Add `rowRelation?: BasisRelationRef` to `StorageShape` with its doc comment.
   - Change `resolveBasisRelation` to take a `BasisRelationRef`; update its callers.
   - Add `validateRowRelation`; call it from `validatePrimaryAdvertisement`.
2. Compile
   - Extract `compileNameMatchedBody` from `compileDefaultBody`.
   - Add the whole-row branch to the compile loop; store no `advertisement` on that slot.
3. Tests
   - Add `packages/quereus/test/util/whole-row-module.ts` as specified.
   - Add tests 1-12 and the isolation-package test.
4. Docs as listed.
5. Run `yarn build`, `yarn lint`, `yarn typecheck`, `yarn docs:check`, `yarn workspace @quereus/quereus test`, `yarn workspace @quereus/isolation test`.
