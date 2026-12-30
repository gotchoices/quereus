# View and Materialized-View Persistence

> **Stability: Beta** — see [Stability Tiers](stability.md#tiers).

How `@quereus/store` durably persists engine-level views, materialized views and assertions: the
reserved-prefix catalog keys, the schema-change subscription that writes them, the pre-flight
veto that stops an unencodable definition from being created, and the phased rehydrate that
imports them on reopen. Schema management itself is [schema.md](schema.md); the table-side
catalog format is [Store catalog persistence](store-catalog-persistence.md).

Views, materialized views and assertions are engine-level catalog objects that never pass
through a vtab-module hook, so the store persists them by subscribing to their
engine schema-change events (the same `SchemaChangeNotifier` it already uses for
`table_modified`). Each object's DDL is written under a **reserved-prefix** catalog
key so it can never collide with a same-named table entry — essential for a
store-hosted materialized view, whose maintained table persists its own unprefixed
table bundle under the very same `{schema}.{name}`:

```
table key      =  encode(`{schema}.{table}`)             // unprefixed (unchanged)
view key       =  encode(`\x00view\x00{schema}.{view}`)
mv key         =  encode(`\x00mview\x00{schema}.{mv}`)
assertion key  =  encode(`\x00assertion\x00{schema}.{name}`)
```

A leading `0x00` byte is a valid KV key byte for the in-memory, LevelDB, and
IndexedDB stores; table identifier keys never contain it, so `classifyCatalogKey`
routes each loaded entry to the right phase. `buildCatalogScanBounds()` is a full
range scan, so it returns the prefixed entries alongside table entries —
intended; rehydrate classifies and routes them.

**Incremental writes (the listener).** `view_added`/`view_modified` and
`materialized_view_added`/`_modified`/`_refreshed` regenerate the object's DDL
(`generateViewDDL` / `generateMaterializedViewDDL`, which read live tags) and
compare-write (skip identical); `view_removed`/`materialized_view_removed` delete
the entry. `assertion_added`, `assertion_modified` (a rename rewrote the body) and
`assertion_removed` do the same through `generateAssertionDDL`. Unlike the table path there is no catalog-absent self-filter: one
`StoreModule` serves one `Database`, so its views, MVs and assertions belong in its catalog. A
`table_modified` for a maintained table (a constraint or index added or dropped, a tag
change) compare-writes its MV entry too, if it has one. It has none while the view is
still being created, and a create that fails must not leave one behind. All writes ride the
same serialized `persistQueue`.

**When the statement returns, its change is saved.** Listeners are synchronous, so the event
only queues the write. At the end of every statement that announced a schema change, the engine
calls the optional hook `VirtualTableModule.whenSchemaPersisted()` on each registered module:
after the statement's implicit transaction has finished, and before the execution mutex is
released. The store answers by waiting for `persistQueue`; the isolation wrapper forwards the
call. An app may therefore exit, or close only the `Database` or only the provider, right after
a schema change. A statement that changed no schema does not call the hook.

- **If a write fails**, the statement rejects with *A schema change is in effect for this session
  but was not saved*. The change is not undone, because its transaction has already committed.
  A statement that failed for a reason of its own reports that one, and the failed write is only
  logged. Each failure is reported once.
- **A call that changes the schema without a statement**, such as `setTableTags` or
  `markMaterializedViewBehind`, does not wait. The next statement does, and may then report that
  call's failure as its own. So does `Database.close()`, which finishes closing before it rejects.
- **`exec` with several statements, and `apply schema`,** wait once, at the end of the call. A
  crash in the middle can leave the earlier changes partly saved.
- **Inside an explicit transaction** catalog writes are still not part of the transaction: they
  are saved at the end of their own statement, and `rollback` does not take them back.

`StoreModule.closeAll()` remains the way to close a store. On a provider without an atomic commit
it alone writes the clean-shutdown record, without which the next open recomputes every
materialized view ([mv-backing-host.md](mv-backing-host.md#cross-module-atomicity)).

**What the MV entry contains.** The `create table … maintained as` statement, with the table's
declared constraints, module arguments and tags. Whether anything follows it depends on whether
the store owns the table's own entry (`ownsTableCatalogEntry`):

- A **store-hosted** maintained table also persists its ordinary (unprefixed) table bundle
  through the table channel. Its rows and shape reconnect as a plain table in rehydrate phase 1,
  for phase 3's MV entry to adopt or refill. The bundle holds the indexes; the MV entry does not.
- A maintained table **hosted by another module**, memory included, has no table bundle here, so
  the MV entry is the only record of it. One `create index` line per index the user created
  follows the statement, then an `alter index … set tags` line per tagged implicit index, as in
  a table bundle. The implicit index behind a UNIQUE constraint gets no `create index` line,
  because it comes back with the constraint. A memory-hosted table is always refilled on reopen.

Every reader of an MV entry therefore has to accept several statements.

**Which entry is the authority.** For a store-hosted maintained table, rehydrate takes
constraints, indexes and column defaults from the table bundle, and from the MV entry only the
query, the module arguments and the tags. The MV entry's own constraint text is not read back:
the two are written separately, and versions before 6.5 did not update it on
`alter table mt add constraint`.

For a table that is not loaded when its MV entry is imported, that entry is the authority for the
constraints and indexes as well, and the import
[builds the table from it](mv-backing-host.md#building-a-table-that-is-not-loaded). An entry
written by a version before 6.5 has no index lines and may lack constraints added after the table
was created. What it declares is restored; that something is missing cannot be detected.

**Subscription is established at `Database.registerModule`**, through the optional
`VirtualTableModule.onRegister` hook (the isolation wrapper forwards it). The store
subscribes there, before any statement can run, so view/MV DDL persists regardless of
where it falls in statement order — including as the very first statement of a brand-new
database that was never rehydrated. `rehydrateCatalog` still subscribes as well
(idempotent), since it is reachable with a `Database` the module was never registered on.

**A definition that can never be saved is refused before it takes effect.** A failed write is
reported too late to prevent the change: a definition the store cannot encode would be created,
answer queries for the session, and be absent after reopen, although its statement reported an
error. So there is a pre-flight veto: the optional module hook
`VirtualTableModule.assertCatalogObjectPersistable(db, kind, object)`, driven by
`assertCatalogObjectPersistable` in `src/schema/catalog-persistability.ts` over every
registered module. It is **synchronous, pure (no IO), and consulted before the object
is registered** — from `emitCreateView` (before `schema.addView`), from
`materializeView` (inside its existing rollback arm, since the MV's DDL text does not
exist until the derivation is attached), from `emitCreateAssertion` (before
`schema.addAssertion`), and from `SchemaManager.updateViewTags` /
`updateMaterializedViewTags` (tags ride the persisted DDL). A module that would not
persist the object no-ops; a throw propagates and leaves the statement a clean no-op.
The store implements it by running exactly the key + DDL derivation its write path
runs, so veto and write cannot drift. It rejects one thing: text carrying an
unpaired UTF-16 surrogate, which `TextEncoder` folds to U+FFFD (see
`packages/quereus-store/src/common/encoding.ts`). A wrapper module (e.g. the isolation
layer) must forward the hook or the wrapped module never gets its veto.

**The RENAME arms get the same veto, through a pre-flight dependent scan.**
`alter table … rename to` / `rename column` rewrites the new name into every dependent
view and materialized-view body and fires `view_modified` / `materialized_view_modified`;
it also rewrites every dependent **table** (an FK's `referencedTable` / referenced-column
list, a CHECK expression, a partial-index predicate, a column's `DEFAULT` / generated
expression) and fires `table_modified`; and
renaming a materialized view additionally moves its own catalog entry
(`materialized_view_removed` old → `materialized_view_added` new). Those re-persists
follow the change like the rest, so both arms run `assertRenameDependentsPersistable`
(same file) BEFORE their first side effect — `module.renameTable` for the table arm,
`module.alterTable` for the column arm:

- Every view and every maintained table in **every** schema (the scope the propagation's
  own loops use) has its body rewritten on a **spine clone** — with the rewrite bound to
  that body's own home schema, so the probe matches exactly what propagation will rewrite —
  `spineCloneAst` in `src/util/ast-spine-clone.ts`, a plain-object/array deep copy that
  passes every other value through by reference. The rewriters mutate in place, so a veto
  thrown after mutating the live AST would strand a body naming a table that was never
  renamed; `structuredClone` is not an option, because `LiteralExpr.value` may hold a
  Promise. A body the rewrite does not touch renders identically to what is persisted, so
  it is skipped.
- Every assertion in every schema has its condition rewritten and probed the same way.
- Every table in every schema is probed under kind `'table'`, on the same all-schema scope
  (`propagateTableRename` walks `_getAllSchemas()`, so a cross-schema FK reference is
  rewritten). Its rewritable state is spread over three fields
  and only the FK arm is copy-on-write, so the probe runs against a copy whose CHECK
  expressions and index predicates are spine clones (`cloneTableRewritableAsts`). The
  rewriters return the SAME reference when nothing changed, which is the skip test.
- Both DDL generators read the AST rather than a cached string, so the prospective object
  is just the record with the clone swapped in.
- The renamed table itself is left in the table scan rather than special-cased: it is probed
  under its OLD name with only new-name-carrying text rewritten in, so a veto there is
  always true, and its own catalog entry stays covered by the module's `renameTable` /
  `alterTable` guards.
- Renaming a maintained table additionally vets the prospective record
  `{ …, name: newName }` directly — checking the new catalog **key** as well as the new DDL
  text, long before the `materialized_view_removed` that would otherwise delete the old
  entry.
- The column arm threads the very `ResolveColumnInSource` the real propagation builds, so
  the probe computes the rewrite that later lands. Evaluating it pre-mutation is sound: the
  resolver is only ever asked about sources *other* than the renamed table, whose column
  sets the rename does not touch.

Because the `'table'` kind is offered over tables the asked module may not own, a module
answering it must **self-filter synchronously** — the hook is pure by contract, so it cannot
read its catalog the way the table write path's absent-entry filter does. The store mirrors
`StoreModule.resolveOwnedTable`: a table it already holds, or one whose `vtabModule` is the
store (or a wrapper exposing it as `underlying`, which is what isolation-wrapping produces).
Not owned ⇒ no entry ⇒ no check, which is what keeps a memory-backed dependent from being
refused in a database that also has store tables. Ownership is a slightly coarser test than
the write path's: a store-owned table whose catalog entry has not been written yet is refused
here where the write path would have skipped it — the safe side, since that table's own later
save would raise the same complaint when the rename can no longer be refused.

Ordering note: for a **store-backed** table with a dependent view or dependent store table
the pre-flight fires ahead of the store's physical store-name guard, so the reported message
is `cannot store persisted schema text …` rather than `cannot store the identifier …`. Both
name the unpaired surrogate and both leave a clean no-op.

One thing stays uncovered. A `select *` materialized view's persisted backing **column
list** shifts under a column rename with no AST change, so the scan cannot see it (and no
persist event fires) — harmless today because reopen re-derives an implicit MV's shape from
its body; see the `NOTE:` on `restoreUnaffectedMaterializedViews` in
`runtime/emit/materialized-view-helpers.ts`.

A plain `create table` IS gated the same way, at the same point in `SchemaManager.createTable`
that this file's table-rename scan vets a dependent's prospective record: the pre-flight runs
against the pre-`module.create` schema, before `module.create` is called, so a definition a
store module could not durably persist (a lone surrogate in a quoted column name, a `DEFAULT`
string literal, a `CHECK` constant) is refused at `CREATE TABLE` and never registered — rather
than existing for the session after a statement that reported an error.

**Rehydrate phasing.** `rehydrateCatalog` first takes the names of the materialized views the
last session left out of date, unless an earlier schema event already had the store take them
([which entry they come from](mv-backing-host.md#a-session-that-has-not-rehydrated)), then loads all entries once and classifies
them by key prefix (meta entries never reach DDL import; `loadAllDDL` filters them
too), then imports in dependency order — every phase through `importCatalog`:
(1) **tables** (connect to storage — a store-hosted maintained table reconnects here
as a plain table); (2) **views** (engine silent-register — body validation deferred
to query time, so view-over-view and view-over-MV are order-independent and no event
fires); (3) **materialized views** per entry (engine re-materialize via the shared
`materializeView` core: rebuild contents from current source data, re-register
row-time maintenance, re-run the eligibility gate — or adopt the phase-1 table
without a refill, or, when that table declares rules or indexes,
[refill it in place](mv-backing-host.md#refilling-a-stored-table); a table phase 1 did not
load gets its rules and indexes from the entry); (4) **assertions**, after everything their
bodies can read ([below](#assertions-at-a-reopen)). Between phases 2 and 3 each
live `StoreTable` gets its registered schema, indexes included, so that a refill in place
maintains them; the first rehydrate of a store that earlier versions opened also
[repairs its maintained tables](mv-backing-host.md#the-one-time-repair) there. Phase 3 threads `{ trustBackings, adoptedBackings,
pendingDerivations, beforeRefill, validateUnique }` into each `importCatalog` call; `trustBackings` is decided
**per entry** (this MV is not among those names), enabling the
store-hosted-backing **adopt fast path** (no refill) when every gate passes — see
[`docs/mv-backing-host.md` § Cross-module atomicity](mv-backing-host.md#cross-module-atomicity).
Import is silent — no `materialized_view_added` fires — so rehydration writes
nothing back to the catalog and a second consecutive reopen yields identical catalog
bytes (adopt included: an adopted MV record is byte-identical to a refilled one).

MV-over-MV ordering uses a **fixpoint retry** rather than a static topological sort:
the resolved `sourceTables` are not serialized in the DDL, so they are unavailable
before import, and a dependent's body *plans* against its upstream's phase-1 plain
table, so plan failure cannot order the rounds. Instead each round's `importCatalog`
call carries `pendingDerivations` (the names of every other still-pending MV entry),
and the engine defers — per-entry error, retried next round — any entry whose body
reads one. The one shared `adoptedBackings` set composes across rounds: an upstream
adopted in round 1 unlocks its dependent's adoption in round 2. A genuinely
unbuildable MV — a missing (e.g. memory) source, an ineligible body, or an
unresolvable cycle — makes no progress in a round and is recorded in the
`RehydrationResult.errors` array (the result also names what was loaded, in `tables`,
`indexes`, `views`, `materializedViews` and `assertions`). An MV over a non-persisted (memory) source is
therefore an inherent limitation: its source is absent on reopen, so it lands in
`errors` and is not registered. So does a memory-hosted maintained table with a foreign key
or CHECK that needs a non-persisted table: it is reported rather than loaded without the rule.

## Assertions at a reopen

**The body is compiled before the assertion is registered**, unlike a view's. Every commit that
changed a table plans every assertion, so one that cannot be planned would stop all writes, and one
that names an unknown collation would stop writes to the tables it reads. An assertion that does not
compile is reported in `RehydrationResult.errors` instead and is not enforced in that session. Its
entry stays, so the next open tries again. The usual causes:

- The body reads a memory table, or a table of a logical schema that is deployed after the
  reopen. Neither exists yet when the assertion is imported.
- The body needs a function or collation of the host, or a `schema_path`. Register or set it
  before `rehydrateCatalog`.
- The body reads a materialized view that could not be loaded. Its table is there with its old rows,
  but nothing maintains it, so no commit would ever check the assertion.
- The body writes. `create assertion` refuses that too, so only an edited catalog has one.

`drop assertion` cannot remove an entry whose assertion was not loaded. Create the missing table
and the assertion again, then drop it. A rename does not reach such an entry either, so an assertion
whose table was renamed in the meantime has to be created again.

**The stored rows are not checked.** An older version, which does not enforce the assertion, may
have written to the database since. The import therefore sets `IntegrityAssertionSchema.unverified`,
and the planner [takes no facts](optimizer-fd.md#assertion-derived-premises) from such an assertion.
Enforcement ignores the flag: a row that already breaks the rule is not reported at the reopen, but
fails the next commit that has the assertion read it.

**An application that creates its assertions at every open** uses
`create assertion if not exists`, or declares them: `apply schema` finds the loaded assertion equal
to its declaration and creates nothing.

**Other versions.** Versions before 6.5 never saved assertions, so those of an older database have
to be created once more. Such a version takes an assertion's entry for a table's: it reports one
error for each in `errors`, loads the rest and does not enforce the assertion.

**Logical schemas.** An assertion that `create assertion` put in a logical schema and that reads only
physical tables does load, and its import creates a physical schema of that name. The next
`apply schema` of the logical schema then fails, until the assertion is dropped and the database is
opened again. A view has the same problem.
