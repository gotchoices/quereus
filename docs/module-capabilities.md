# Module Capability Negotiation

> **Stability: Stable** — see [Stability Tiers](stability.md#tiers).

The single inventory of every capability-negotiation surface on the `VirtualTableModule`
contract: how each one is signaled, what the engine substitutes when a module omits it, and
which built-in modules implement it. Module authors and reviewers should treat it as the
reference for "what happens if my module doesn't do X"; the surrounding implementation guide
is [module-authoring.md](module-authoring.md).

The contract signals capability three different ways, and the behavior when a module does
*not* implement a surface ranges from a clean negotiated rejection to **silent divergence**.

## Signaling styles

| Signaling | Members | Engine consults it? |
| --- | --- | --- |
| **Method presence** | `supports` / `executePlan`, `getBestAccessPlan`, `getMappingAdvertisements`, `getBackingHost`, `getContentStore`, `normalizeCreateSchema`, `createIndex` / `dropIndex`, `alterTable`, `alterTags`, `renameTable`, `finalizeRename`, `beginSchemaBatch` / `endSchemaBatch`, `notifyLensDeployment`, `onRegister`, `assertCatalogObjectPersistable`, `whenSchemaPersisted` | yes, per call site (varies) |
| **Static field** | `concurrencyMode`, `costProfile` | yes, before dispatch (the clean model) |
| **`getCapabilities()` flag** | `delegatesNotNullBackfill`, `delegatesAddCheckValidation`, `ddlTransactionality` (live); `isolation`, `savepoints`, `persistent`, `secondaryIndexes`, `rangeScans` (informational) | only the first three |

A retired flag — one the engine no longer reads, listed with its replacement in `vtab/capabilities.ts` (`findRetiredCapability`) — set to `true` makes `registerModule` refuse the module with `MISUSE`, naming the flag and what replaced it; `false` or absent registers. Retired so far: `permitsGrandfatheredCheckViolators`, replaced by marking each CHECK unverified ([Constraint verification state](#constraint-verification-state)) and, for the existing-row judgement of `ADD CONSTRAINT … CHECK`, by `delegatesAddCheckValidation`; `permitsOrphanedForeignKeyRows`, replaced by marking each foreign key unverified on its child table, where a module that removes parent rows out of the engine's sight marks the foreign keys that reference them ([Constraint verification state](#constraint-verification-state), *Reporting it*); and `permitsGrandfatheredNotNullViolators`, replaced by marking each NOT NULL column unverified. The refusal reads `getCapabilities()` once, at registration; a retired flag turned on later is ignored, since nothing reads it.

The static-field model (`concurrencyMode`, see [Concurrency Mode](module-authoring.md#3-concurrency-mode-parallel-runtime)) is the clean exemplar: a defaulted, queryable value the engine reads *before* it dispatches, to choose its path. The [recommended pattern](#recommended-capability-negotiation-pattern) generalizes toward it.

## Classification legend

Each surface below is tagged by how its **unsupported path** behaves:

- **Negotiated rejection** — the engine consults presence (or catches a thrown `UNSUPPORTED`) and turns the unsupported case into a clean, sited error before / at dispatch.
- **Engine-side fallback** — absence has a defined behavior the engine substitutes.
- **Silent divergence** — the module no-ops a mandate it cannot meet, and the engine never learns. This is the bug class this inventory exists to surface.
- **Data-dependent throw** — the module throws `CONSTRAINT` / `MISMATCH` per the arm's contract (correct — not a gap).

## Surface inventory

| Surface | Signaling | Unsupported-path | memory | store | isolation | leveldb / indexeddb |
| --- | --- | --- | --- | --- | --- | --- |
| `create` / `connect` / `destroy` | required | n/a | ✓ | ✓ | wraps underlying | via store |
| `getBestAccessPlan` | presence | engine-side fallback (default full-scan; isolation returns a default plan when the underlying lacks it) | ✓ | ✓ | forwards | via store |
| `getRowCount` | presence | engine-side fallback (the overlay's observed count, then `ANALYZE`'s, then each consumer's default — `plannedRowCount`). Contract: answer from memory in constant time or decline (`undefined`), never start I/O; `rows` is what a read issued now by this database would see, the module's own buffered transaction writes included; `exact: true` only for a count maintained on every write path. A throw or malformed answer is logged and treated as a decline. An exact count outranks the overlay and `ANALYZE`; an approximate one outranks only `ANALYZE` | — (`feat-memory-backend-sizes-itself`) | ✓ exact — the running count (`StoreTable.getKnownRowCount`, buffered delta included); declines when nothing has primed it | conditional forward (constructor-assigned **only when the underlying implements it**); the connection's overlay rows are not netted in | via store |
| `supports` / `executePlan` | presence (pair) | engine-side fallback (index path) — isolation **deliberately suppresses** it so the overlay sees every row | — | — | suppressed | — |
| `getMappingAdvertisements` | presence | engine-side fallback (name-match only) | ✓ tags | ✓ tags | mirrors the underlying | via store |
| `getBackingHost` | presence | negotiated rejection (`create materialized view … using <module>` and catalog import both reject a capability-less module with a sited `UNSUPPORTED`; resolving a host on an already-created backing without the capability is a sited `INTERNAL` — engine bug) | ✓ | ✓ (`StoreBackingHost` — coordinator-pending) | conditional forward (constructor-assigned **only when the underlying implements it**, so method presence mirrors the underlying — a wrapper around a capability-less module must not advertise) | via store |
| `getContentStore` | presence | engine-side fallback (`Table.getContentStore()` returns `undefined`, so a host finds no store and keeps the content inline). Presence says the module keeps the content its reference columns name OUTSIDE the rows of that table, and a table of a module WITHOUT it may not declare a reference column at all: `create table`, `add column`, `alter column … set data type` and `drop maintained` each refuse one with a sited `UNSUPPORTED` — see [module-content-store.md](module-content-store.md) | ✓ one store per module instance, shared by every table the instance holds; content in JavaScript memory, so no integrity check and nothing survives the process — see [module-content-store.md § The memory module's store](module-content-store.md#the-memory-modules-store) | — | mirrors the underlying (constructor-assigned **only when the underlying implements it**; content is stored and read outside transactions, so no overlay participates) | — |
| `normalizeCreateSchema` | presence | engine-side fallback (identity — the module is taken to create schemas verbatim) | n/a | ✓ supplies the table-level key collation `K` to an implicit-collation text primary-key column (`reconcilePkCollations`; `create` routes through the hook so the rewrite has one owner) | conditional forward (constructor-assigned **only when the underlying implements it** — a wrapper that delegates `create` but hides the hook makes the engine's probe disagree with the actual create) | via store |
| `createIndex` / `dropIndex` | presence | negotiated rejection (`SchemaManager.createIndex` — "does not support CREATE INDEX") | ✓ | ✓ | mirrors the underlying (constructor-assigned **only when the underlying module implements it**, so the engine's refusal reaches a backend with no index support instead of a phantom index); the forward itself prefers the connected table's instance-level hook | via store |
| `alterTable` (method present) | presence | negotiated rejection (each data-affecting `run*` in `runtime/emit/alter-table.ts` throws a sited `UNSUPPORTED` if absent — except `renameColumn`, which degrades to an engine-side schema-only rename) | ✓ | ✓ | mirrors the underlying (constructor-assigned **only when the underlying module implements it**, so a backend without it keeps the engine's whole contract: catalog-only `rename column`, engine-side `add constraint … check`, a sited `UNSUPPORTED` elsewhere, and the presence-only reads no throw could answer) | via store |
| `alterTags` | presence | engine-side fallback (`alter table … set / add / drop tags` stays catalog-only and silent; see [`alterTags`](module-authoring-schema-changes.md#altertags-metadata-tag-edits)) | n/a | n/a — keeps its `table_modified` listener | conditional forward (constructor-assigned **only when the underlying implements it**; touches no overlay) | via store |
| `renameTable` | presence | engine-side fallback (schema-only rename; also refuses `alter primary key`, whose fallback rebuild ends by renaming a shadow table over the original — `assertModuleCanRebuild`) | ✓ | ✓ physical move | mirrors the underlying; re-keys its maps (constructor-assigned **only when the underlying module implements it**, so a backend that cannot rename keeps the engine's refusal of a primary-key rebuild instead of an unreadable table) | via store |
| `finalizeRename` | presence | engine-side fallback (no-op — `renameTable` did all the work) | n/a | ✓ deletes old catalog entry after dependents persist (two-phase, see [schema.md](schema.md)) | always present: forwards, and re-keys its maps when the underlying has no `renameTable` (the engine's catalog-only rename calls no other hook) | via store |
| `beginSchemaBatch` / `endSchemaBatch` | presence | engine-side fallback (per-DDL commits). Also read by presence ALONE, without being called: `apply schema` refuses a one-step primary-key rebuild when any registered module defines `endSchemaBatch` | n/a | n/a — the store defines neither hook | mirrors the underlying (constructor-assigned **only when the underlying module implements it**, so merely registering the wrapper no longer disables that rebuild database-wide) | via store |
| `notifyLensDeployment` | presence | engine-side fallback (no-op) | n/a | n/a | mirrors the underlying | n/a |
| `onRegister` | presence | engine-side fallback (no-op — the module first sees its `Database` in a table hook) | n/a | ✓ subscribes to the schema-change notifier at `registerModule`, so a view created before the first store table is still persisted (and still vetoed); also registers the connection that drops a caching provider's read caches as each transaction begins | mirrors the underlying | via store |
| `assertCatalogObjectPersistable` | presence | engine-side fallback (no-op — the object is registered, and a failure to save it is reported only afterwards, through `whenSchemaPersisted`) | n/a | ✓ refuses a view / MV / assertion / rename-rewritten table whose key or generated DDL it could not encode (tables self-filtered on ownership) | mirrors the underlying | via store |
| `whenSchemaPersisted` | presence | engine-side fallback (the statement does not wait for the module to save its schema change, nor learn that saving failed; see [`whenSchemaPersisted`](module-authoring-schema-changes.md#whenschemapersisted-saving-a-schema-change-before-the-statement-returns)) | n/a | ✓ waits for its queue of catalog writes, and rejects with the first that failed | mirrors the underlying | via store |
| `beforeEarlyCommit` | set by a wrapper on the module it wraps; the engine never reads it | n/a — with no wrapper there are no staged rows to hand over | — | ✓ awaited before every early commit of the module's coordinator ([store.md § DDL that implicitly commits](store.md#ddl-that-implicitly-commits)) | sets it on the underlying; hidden on the wrapper itself | via store |
| `concurrencyMode` | static field | engine-side fallback (`'serial'`) | `reentrant-reads` | `serial` (default) | computed: `weaker(underlying, overlay)`, capped at `reentrant-reads` | via store |
| `costProfile` | static field | engine-side fallback (zeros — first and further rows arrive at in-process speed; resolved by `resolveModuleCostProfile`, a negative or non-finite field reads as `0`) | none | provider-declared (`KVStoreProvider.costProfile`, resolved once at construction — latencies by the engine rule, the store's seek ratios by its own; zeros and parity ratios when the provider declares nothing, as the in-memory test provider does) | forwards underlying (live getter; empty profile when the underlying declares none) | `localDisk` (leveldb) / `browserIdb` with measured `pointRead` / `seekPositioning` overrides (indexeddb) — see the `NOTE:` at each plugin's `costProfile` site |
| `readCommittedSnapshot` | static field | engine-side fallback (`false` — the read keeps the serialized path) | `true` (immutable layers; single-pointer commit publish; pinned unregistered read connection) | `false` (shared cached table per key drops the option; `query` merges pending ops over the committed store) | mirrors underlying — a `_readCommitted` connect opens its OWN underlying handle (never the memoized writer handle) and the read bypasses the overlay, so the wrapper adds no tearing window; it still cannot promise more than the underlying delivers | via store (`false`) |
| `getCapabilities().delegatesNotNullBackfill` | flag (live) | engine-side gate (ADD COLUMN skips `validateNotNullBackfill`). Only hands the decision to the module — a module whose `alterTable` then leaves existing rows NULL in the new NOT NULL column must **also** return that column marked unverified ([Constraint verification state](#constraint-verification-state)), or the planner announces and reasons about that column as never-null | off | off | inherits underlying | off |
| `getCapabilities().delegatesAddCheckValidation` | flag (live) | engine-side gate (`ALTER … ADD CONSTRAINT … CHECK` skips its existing-row scan, `rejectCheckViolatedByExistingRows`, and the module decides: refuse the add, or accept it over rows that violate the CHECK). Only hands the decision over — the sibling of `delegatesNotNullBackfill`: a module whose `alterTable` accepts the CHECK without establishing that every stored row satisfies it must **also** return it unverified ([Constraint verification state](#constraint-verification-state)), or the planner lifts it and a violating row vanishes from queries the CHECK contradicts (the module's bug; the engine does not check). On a module with no `alterTable` the engine registers the CHECK unverified, and `apply schema`'s re-check of CHECKs over recreated objects marks each CHECK it skips unverified. A CHECK declared inline on `ADD COLUMN` is still validated by the engine | off | off | inherits underlying | off |
| `getCapabilities().ddlTransactionality` | flag (live) | engine-side gate (`ddl_transaction_policy = strict` refuses module-dispatching DDL inside an explicit transaction unless the tier is `transactional`; default `permissive` never consults it — see [DDL transactionality tiers](#ddl-transactionality-tiers)) | `non-transactional` | `auto-commit` | **forwards underlying verbatim, never upgrades** | via store |
| `getCapabilities().{isolation,savepoints,persistent,secondaryIndexes,rangeScans}` | flag (informational) | **never consulted by engine** — asserted only in tests; isolation augments `isolation` / `savepoints` but nothing reads them | varies | varies | augments | varies |

> **Isolation wrapper asymmetry is intentional, and its per-hook policy is declared in code.** `WRAPPER_HOOK_POLICY` in [`packages/quereus-isolation/src/hook-policy.ts`](../packages/quereus-isolation/src/hook-policy.ts) classifies **every** optional member of `VirtualTableModule` as one of three:
>
> - **mirrors** — present on the wrapper exactly when the wrapped module has it, assigned in the constructor. The isolation-transparent forwards: `getMappingAdvertisements`, `beginSchemaBatch` / `endSchemaBatch`, `notifyLensDeployment`, `onRegister`, `assertCatalogObjectPersistable`, `whenSchemaPersisted`, `createIndex`, `dropIndex`, `alterTable`, `renameTable`, `getBackingHost`, `getContentStore`, `normalizeCreateSchema`, `getRowCount`, `alterTags`, `createBacking`, and the three attach-backing seams.
> - **own** — always present, because the wrapper does work of its own there: `getCapabilities` (augmented with `isolation` / `savepoints`), `getBestAccessPlan` (fabricates a full-scan plan when the underlying has none), `restorableRowStates` (the overlay's rollback states), `finalizeRename` (which the engine calls for every rename and reads as no capability — so it can host the wrapper's name-keyed rename bookkeeping for the mirrored-away case, where the underlying has no `renameTable` and the engine calls no other rename hook), and the derived `concurrencyMode` / `costProfile` / `readCommittedSnapshot` values.
> - **hidden** — never present: `supports` (so the overlay always sees every row to merge), `scanSnapshotIsolation`, and `beforeEarlyCommit` (the wrapper sets it on the module it wraps, and nothing would call the wrapper's own).
>
> The record's key type is computed from the engine interface, so adding an optional hook upstream stops the isolation package compiling until someone classifies it, and `packages/quereus-isolation/test/hook-parity.spec.ts` iterates the record so a `mirrors` entry that is not actually mirrored fails there. See the **Transparent hook forwarding** paragraph in [`packages/quereus-isolation/README.md`](../packages/quereus-isolation/README.md) for the per-hook rationale — do not restate it divergently here.

## Constraint verification state

A declared constraint is an obligation: forward writes are held to it. Whether the rows already stored satisfy it is a separate fact, about one install's data, and the engine records it apart from the declaration, on the registered table, for three kinds of constraint:

| Kind | Field (absent means verified) |
| --- | --- |
| NOT NULL | `ColumnSchema.notNullUnverified: true`, per column; meaningful only on a column declared `notNull` |
| CHECK | `RowConstraintSchema.unverified: true`, per CHECK |
| FOREIGN KEY | `ForeignKeyConstraintSchema.unverified: true`, per foreign key, on the **child's** constraint whichever side made the orphan |

Each says the rows stored now are not known to satisfy that constraint.

**The rule: losing verification drops every plan that relied on it.** This section is the rule's home until the invariant register has room for it (`tickets/blocked/invariant-register-outgrows-word-cap.md` holds the drafted entry).

**What it changes.** Each kind is read through one predicate, which every read-side consumer goes through. There is no module-wide form: a module that may hold violating rows for every constraint marks each one:

| Kind | Predicate | When unverified |
| --- | --- | --- |
| NOT NULL | `columnNeverNullOnRead` (`vtab/capabilities.ts`) | the column reads as "declared, unverified" ([types-inference.md § Declared and verified nullability](types-inference.md#declared-and-verified-nullability)): scans and stored-row `OLD` / upsert-existing images type it nullable while keeping `declaredNotNull: true`; a NOT NULL UNIQUE over it is not promoted to a relation key; FK child nullability, equality facts from a CHECK or an assertion, partial-UNIQUE / coverage / MV-rewrite reasoning, the `IS NOT NULL` access-path shortcut, `IS NULL` folding, the null-safe ordering check and the key correlations of join-view and lens writes and of the lens read body (each takes the NULL-safe `l = r or (l is null and r is null)` form when both sides can hold NULL, [lens-default-mapper.md](lens-default-mapper.md)) treat it as nullable. A maintained table copying it declares it `not null` and inherits the doubt ([materialized-views.md § Declared and verified NOT NULL](materialized-views.md#declared-and-verified-not-null)). The lens prover demotes `lens.nullability-mismatch` over it to an advisory, in a body over any mix of modules ([lens-prover.md § Coverage checklist](lens-prover.md#coverage-checklist)); a write through the lens still enforces the logical NOT NULL. Other columns of the same table keep their conclusions |
| CHECK | `checkTrusted` (`planner/analysis/check-extraction.ts`) — the CHECK is verified **and** calls only functions registered deterministic | `getTrustedCheckExtraction` extracts nothing from the CHECK: no FD, equivalence, constant binding or domain on the table reference (so `ruleFilterContradiction` cannot fold a filter it contradicts), and no CHECK domain for the lens prover. Other CHECKs of the table still contribute |
| FOREIGN KEY | `foreignKeyTrusted` (`planner/util/ind-utils.ts`) | `lookupCoveringFK` and `seedTableForeignKeyInds` skip the foreign key, so no existence fact comes from it ([OPT-059](invariants.md#opt-059--fk-derived-existence-comes-only-from-a-verified-foreign-key)): INNER join elimination, the semi/anti-join FK folds, `atMostOne-inner` fan-out and the coverage prover's no-row-loss proof decline. The at-most-one claim (`checkFkPkAlignment`) rests on the parent key's uniqueness and survives |

`table_info(t).notnull_verified`, `check_constraint_info(t).verified` and `foreign_key_info(t).verified` report each predicate's answer ([functions.md § Schema Introspection](functions.md#schema-introspection-tvfs)), so a user who sees an optimization stop can see why. `check_constraint_info(t).verified` is also 0 for a CHECK that calls a function not registered deterministic, whatever its stored state: the planner draws nothing from such a CHECK ([optimizer-fd.md § Check-derived contributions](optimizer-fd.md#check-derived-contributions)). Not affected, because they draw no conclusion about stored rows: the lens existence-anchor inclusion facts (`schema/lens-compiler.ts`, a mapping's own promise), write ordering and delete routing over a join view, selectivity estimates, lens basis-FK matching, and the DML constraint builders.

What it never changes: the declaration, write enforcement, generated DDL, the catalog comparison (`tableSchemaToCatalog` picks the fields it compares; the state is not one of them), the schema hash, and anything a sync peer receives. It is never refused for a data reason and never gates a write or a schema change.

Absent means verified because that is what the engine and the shipped modules guarantee on the common paths: memory and store scan or backfill on every path that sets NOT NULL over existing rows, and the engine refuses `ADD COLUMN` of a NOT NULL column with no value for the existing rows (unless the module declares `delegatesNotNullBackfill`, and then the module's answer states the column's state); `ALTER TABLE … ADD CONSTRAINT` scans existing rows for a CHECK (unless the module declares `delegatesAddCheckValidation`, and then the module's answer states the CHECK's state) and, while `foreign_keys` is on, for a foreign key; and writes check foreign keys while `foreign_keys` is on. The engine marks its own exceptions: the schema changes, the statements and the maintenance writes below. A module that cannot make the guarantee for a constraint says so.

**What schema changes mark.** The ALTERs that let unchecked rows past a constraint mark it unverified themselves, in the same statement:

- `ADD CONSTRAINT … FOREIGN KEY`, and `ADD COLUMN … REFERENCES`, while `foreign_keys` is off: neither the engine's key-arity check nor the module's orphan scan runs, so the new foreign key is unverified.
- `ADD CONSTRAINT … CHECK` on a module that declares `delegatesAddCheckValidation` but has no `alterTable`, and a CHECK reaching an object `apply schema` recreated on a module that declares it: nothing judged the rows, so the CHECK is unverified. (A module with `alterTable` states the added CHECK's state in its answer.)
- A CHECK or foreign key put back by a failed `apply schema`'s unwind (`restoring` on the `addConstraint` arm): the unwind judges nothing, and the constraint's pre-apply state is not in the undo journal, so it comes back unverified even if it was verified before ([schema-undo-plan.md § Guards during an unwind](schema-undo-plan.md#guards-during-an-unwind)).
- `ALTER COLUMN … SET DATA TYPE` to another logical type (an alias such as `varchar(50)` over TEXT changes no value and marks nothing) and `ALTER COLUMN … SET COLLATE` to another collation: the stored values or the way they compare changed and no CHECK or foreign key was re-run. Marked: every CHECK of the table whose expression names the column (by bare name, so a like-named column inside a subquery counts too), every foreign key of the table whose child columns include it, and every foreign key on any table whose parent columns include it (through `getReferencingForeignKeys`; a key declared without parent columns references the primary key). A maintained table's reshape marks nothing: it re-checks its declared constraints over the rebuilt rows under the new attributes.
- `ALTER PRIMARY KEY` by shadow rebuild (a module without a native re-key) creates the rebuilt table from DDL, where every constraint starts verified, and copies the rows without checks. The rows are the original's, so the original record's state is applied to the rebuilt one, by column and constraint name, before the statement announces it.

**What unchecked statements mark.** An INSERT, UPDATE or DELETE that writes rows without checking a foreign key marks it unverified before its first row reaches the module. Each statement's plan records two facts: whether `foreign_keys` was on when it was built (the child-side checks and the parent-side RESTRICT probes are built into the plan), and the foreign keys the statement can break if nothing checks them (`breakableForeignKeys`, `planner/building/breakable-foreign-keys.ts`):

- the target's own keys: every one for an INSERT, those over an assigned column for an UPDATE;
- keys that reference the target: every one for a DELETE, and for an INSERT or UPDATE that can displace a stored row (REPLACE, from the statement or a declared action, or an upsert `do update` arm); otherwise, for an UPDATE, those whose parent columns it assigns;
- none for the ALTER PRIMARY KEY row copy, whose rebuilt table takes the original's state.

An execution marks that list unless the option was on both when the plan was built and when the execution starts (the cascades and the runtime RESTRICT walk read the live option), so a toggle between prepare and run is covered in both directions. Each cascade is a statement of its own and follows the same rule. An execution that writes no row marks nothing; the next execution of the same statement re-plans once and then finds the keys already unverified. The runtime sites that skip parent-side work because the option is off also mark the keys they skip that the row can orphan (for an UPDATE, those whose referenced values changed), which matters only when the option is switched off while a statement is running (the mark then lands after that row's write, inside the statement's lock hold). The mark is not transactional: a rolled-back unchecked write leaves the key unverified. Writes reported through the ingestion seam (`ingestExternalRowChanges`) are not covered: `tickets/backlog/feat-ingestion-seam-marks-broken-constraints.md`.

**What unchecked maintenance marks.** A maintained table is written by its maintenance, not by a statement, so there is no plan to carry `breakableForeignKeys`. Each place maintenance skips foreign-key work while `foreign_keys` is off marks what it skipped instead, reading the option when it skips ([mv-constraints.md](mv-constraints.md)):

- a row maintenance writes into a maintained table (`validateDerivedRowImage`): the table's own foreign keys, after the write and before the row cascades to tables maintained from it;
- a row maintenance deletes or re-keys, including the rows an attach reconcile or a `refresh` deletes or re-keys (`enforceParentSideReferentialActions`): the keys referencing the table that the row can orphan (for an update, those whose referenced values changed), before the cascade;
- a create-fill, attach reconcile or `refresh`, whose bulk scan checks no foreign key (`markForeignKeysUnscanned`): every foreign key of the table, when the operation wrote at least one row (an insert or update in its realized diff; one that only deleted, or changed nothing, marks nothing), once its final record is registered and before its changes cascade. An unwind's re-attach runs no scan and marks nothing.
- a `create table … maintained as` over rows its module already stored (a durable backing reopened, whether the create adopts them or verifies them by diff; `startsOverUncheckedStoredRows`): every foreign key of the table, once the create has registered it — nothing this session checked those rows.

CHECKs need nothing: maintenance evaluates them whatever the option. Maintenance run by `ingestExternalRowChanges` follows the same rules. As for statements, the mark is not transactional.

**Reporting it.** A module sets the fields on the `TableSchema` it hands the engine: `notNullUnverified` on columns, `unverified` on CHECKs and foreign keys. The engine registers the `create` result as returned. Between changes the **registered record** is the authority for a table's state, and an `alterTable` (or `alterTags`) answer is authoritative only for what that change established: the engine passes every answer through `carryConstraintVerification` (`schema/constraint-verification.ts`) before registering it. For each NOT NULL column, CHECK and foreign key of the answer:

1. unverified in the answer → unverified (a module may always add doubt: one that adds a NOT NULL column over existing rows without filling it returns that column unverified);
2. else, when the registered record has a declared counterpart — the same name, through the change's own rename for `renameColumn` / `renameConstraint` — that is unverified → unverified;
3. else verified. An item with no declared counterpart is what the change re-established: the constraint `addConstraint` added and scanned, the column `addColumn` added, the NOT NULL `alterColumn { setNotNull: true }` newly set on a column that was not NOT NULL.

Then the marks listed above are added. An item the change dropped is absent from the answer and so from the record. An answer therefore cannot clear doubt the engine holds for an item the change did not re-establish, and a module need not keep the state in its own copy of the definition: memory and store build their answers without it, and the carry restores it. A module that did validate such an item calls `setConstraintVerification(…, true)`; inside its `alterTable` is fine, since the engine reads the registered record after the module returns. A table registered from catalog DDL (`importCatalog`) is built from the parsed statement and starts with every constraint verified; a module whose tables are registered that way and that cannot vouch for them reports through the call below before it lets statements run.

A foreign key's state sits on the child's constraint, so the module that owns a **parent** table reports on tables it may not own: when it removes, or may have removed, parent rows the engine did not see, it marks every foreign key that references the table — `db.schemaManager.getReferencingForeignKeys(schemaName, tableName)` lists them as `{ childTable, fk }`, and `setConstraintVerification(childTable.schemaName, childTable.name, { foreignKeys: { [fk.name]: false } })` marks each. Marking its own tables' constraints does not cover this: a foreign key declared on another module's table that references the module's table stays verified until the parent's module marks it. A child table created later starts verified, which holds: it is empty, and `ADD CONSTRAINT … FOREIGN KEY` over existing child rows is scanned (or marked, with `foreign_keys` off). Parent rows deleted through the ingestion seam are the engine's to mark, which it does not do yet (above).

**Changing it afterwards.** `db.schemaManager.setConstraintVerification(schemaName, tableName, change)`, where `change: ConstraintVerificationChange` is `{ notNull?, checks?, foreignKeys? }`, each a `Record<name, boolean>` (`true` verified, `false` unverified): `notNull` keyed by column name, `checks` and `foreignKeys` by stored constraint name, all case-insensitive; a constraint the change does not name keeps its state. An unknown table is `NOTFOUND`; a named column that does not exist or is not declared NOT NULL, or a name that matches no CHECK (resp. foreign key) of the table, is `MISUSE`, and every name is checked before anything changes. A call that changes nothing returns the registered table and announces nothing. Otherwise it registers one new record, with new objects for the changed columns and constraints only, and announces one `table_modified` with the old and new records, whatever the mix: the same catalog-only swap a tag edit makes. It is synchronous, takes no lock, calls no module method, runs no query, and emits no module or application schema event: there is no DDL text for it, and peers must not receive it. A module wrapped by the isolation layer reaches it the same way (`db.schemaManager`); the wrapper forwards nothing.

**The engine's own entry.** Engine code that marks constraints it holds as objects (from a plan, or from `getReferencingForeignKeys`) calls `schemaManager._markConstraintsUnverified(schemaName, tableName, { checks?, foreignKeys? })` (internal): same field, same swap, same announcement; only the addressing differs. Each object resolves against the **live** record of the table: by stored name; for an object without a name, by identity, else by body (a foreign key: same child columns, referenced schema, table and columns; a CHECK: the same printed expression), taking every match, since a duplicate left verified would keep the fact. An object that resolves to nothing was dropped and is skipped, as is a table that no longer exists. When every resolved target is already unverified it allocates and announces nothing, so callers may run it per statement or per row. `_markForeignKeysUnverified(refs)` takes the `{ childTable, fk }` pairs `getReferencingForeignKeys` returns and makes one such call per child table that has something to change.

**What the engine guarantees.**

1. **When the call returns, no cached plan that read the table survives.** `notifyChange` runs its listeners synchronously. Each prepared `Statement` whose plan depends on the table (matched by schema and name) drops its plan; the assertion evaluator invalidates every cached assertion plan; the check-extraction cache is keyed by the table record, which is a new object; each maintained table that reads the table is recompiled or marked stale (below).
2. **Every execution that starts after the call returns is planned against the new state.** An execution compiles (or finds its plan dropped and recompiles) at its first pull, before it reads a row. There is no other plan cache.
3. **An execution that has already started keeps the plan it started with.** The engine does not interrupt it. So a module that is about to store a violating row must make sure no such execution can see that row. Two ways, and the engine provides the first:
   - Make the change and the write inside one hold of the execution lock. Every statement on the default (serialized) path holds that lock from its first pull until it finishes, so none is in flight. `Database.ingestExternalRowWrite(write)` runs `write` inside one such hold; calling `setConstraintVerification` from inside `write`, before the storage write, is supported. A module's `alterTable` already runs inside one (a DDL statement is executing).
   - Or rely on the module's own read visibility: an execution that started earlier reads the row set it pinned when it started, and the violating row is not in it.
4. **Known limit, shared with every schema change.** A read on the opt-in lock-free committed-read path (`readConcurrency: 'committed'`) compiles and then pins its snapshot a few asynchronous steps later, with no lock held. A change plus a committed violating write that both land inside that gap leave it running the old plan over the new rows. The same gap exists today for `alter column … drop not null` followed by an insert; closing it is backlog ticket `debt-concurrent-reads-schema-gate`.
5. **A deployed lens over the table re-proves at its next plan.** A logical key or NOT NULL the lens prover proved from the column, or a proof that read a basis CHECK domain, is reclassified when the next statement over the logical table is planned, not inside the call ([lens-prover.md § When the verdict is recomputed](lens-prover.md#when-the-verdict-is-recomputed)).

Becoming verified again has no ordering hazard for readers (a plan compiled under "unverified" is only conservative). The module must make sure no violating write can land between its validating scan and the call; the same lock hold does that.

**Derived tables follow their sources.** The source's `table_modified` recompiles each live maintained table reading it, so a body that eliminated a join through a foreign key now unverified, or drew a fact from a CHECK now unverified, is re-planned without it — or goes stale, when the join was eliminated as the table was created ([mv-schema-change.md § A source's verification change](mv-schema-change.md#a-sources-verification-change)). A maintained table's NOT NULL doubt is derived from its body (`TableDerivation.unverifiedNotNull`). When the recompile finds the body verifying a different set of the table's declared NOT NULLs, it records the new set, swaps the maintained table's own record for a new object, re-registers maintenance against it, and announces `table_modified` for it with distinct old and new records, so statements reading it re-plan and a table maintained from it follows in turn. A materialized view whose primary key was proved from the column's `NOT NULL UNIQUE` loses that key and goes stale, exactly as when the UNIQUE is dropped; `refresh` after re-verification revives it. See [mv-schema-change.md § A source's verification change](mv-schema-change.md#a-sources-verification-change).

**What is not persisted.** Nothing. The state lives on registered schema objects. A module that reports it owns its durability and reports again when its tables are registered after a reopen; a derived table's state is re-derived when its body is planned. So a store database reopened after an unchecked write trusts the foreign key again (`tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`).

**Detaching a maintained table.** `alter table … drop maintained` still refuses while a maintained table holds a NULL in a column whose NOT NULL its body does not verify. That doubt lives on the derivation (`TableDerivation.unverifiedNotNull`), and a store-hosted detached table would read as verified after a reopen, because nothing is persisted. Lifting the refusal waits on persisting the state (`tickets/blocked/constraint-trust-foreign-keys-of-databases-written-before-trust-state.md`). CHECK and foreign-key state rides on the record and survives the detach.

**Older row sets.** The state describes the rows a registered table serves now. A module that serves historical row sets through other table registrations reports those separately.

## DDL transactionality tiers

`getCapabilities().ddlTransactionality` declares how a module's DDL (schema-change)
statements behave with respect to the enclosing transaction. It is a single
**worst-case summary** across every DDL statement the module can execute — per-statement
detail belongs in the backend docs, not the flag. Three tiers, in severity order:

- **`transactional`** — the reference semantics. A schema change is part of the enclosing
  transaction: the catalog entry and physical structures (index trees, migrated rows,
  moved storage) are buffered with the transaction, visible to later statements inside it,
  made durable atomically with the DML at commit, and discarded whole on `rollback` /
  `rollback to savepoint`. **No built-in module reaches this tier today** — it needs a
  transaction-scoped catalog, which `SchemaManager` does not have (tracked by the backlog
  ticket `feat-transactional-ddl-native-backends`).
- **`non-transactional`** — the schema change escapes the transaction (it survives
  `rollback`) but buffered DML still rolls back normally. This is the **memory** module,
  and the store's non-committing DDL statements (`create index`, `add constraint`,
  schema-only arms). Because the rows a row-validating DDL was judged against do roll
  back, such a statement also judges every state a rollback could restore and refuses with
  `BUSY` ("commit the pending writes first") when one of them would violate the new rule —
  see [memory-table.md § DDL and transactions](memory-table.md#ddl-and-transactions).
- **`auto-commit`** — executing certain DDL commits the module's buffered transaction at
  DDL time: the schema change **and every buffered write** become durable immediately, and
  a later `rollback` undoes nothing. This is the **store** module (its row-rewriting ALTER
  arms and `renameTable` flush pending ops); because a module declares its worst case, the
  store declares `auto-commit` even though much of its DDL is only non-transactional.

**Default when absent: `non-transactional`.** A module must EXPLICITLY claim
`transactional`; defaulting to the clean semantics would let every existing module
silently over-promise.

**The gate.** The `ddl_transaction_policy` option / pragma governs enforcement:

- `permissive` (default) — today's behavior, unchanged; the flag is not consulted.
- `strict` — a statement that dispatches to a module DDL surface (`create table … using`,
  `drop table`, `create index`, `drop index`, any `alter table` arm, `rename table`,
  `create`/`drop`/`refresh materialized view`) while an **explicit** transaction is open on
  a module whose tier is not `transactional` raises a sited `QuereusError` before any
  dispatch or catalog mutation. The transaction stays open and usable. Autocommit-mode DDL
  (the normal case) is never gated — only an explicit `BEGIN` trips it.

  The materialized-view verbs consult the **backing-host** module — the `using <module>(…)`
  host, else the `memory` default, *not* the session default module. `refresh` is gated
  even though it mostly rewrites rows: its reshape arm reconciles a shifted body shape with
  module `alterTable` ops and commits the rebuilt rows early, so its effect escapes the
  enclosing transaction the same way the schema statements' do. Which arm a refresh takes
  depends on how the sources changed, so the whole verb is gated. (The data-only arm is
  transactional: `begin; refresh; rollback` undoes it.)

Engine-only schema objects (`create view`, `create assertion`, `declare schema`) are out
of the gate's scope: they touch no module, and the engine's own schema is transient by
design (see [architecture.md § Transient Schema](architecture.md)). Tag-only edits
(`alter view/index/materialized view … set tags`) are likewise ungated — they dispatch to
no module either. `alter table … set tags` *is* refused, because the `ALTER TABLE` emitter
gates all of its arms uniformly rather than per-arm, and it can reach a module's
`alterTags`.

`apply schema` runs its generated migration DDL through the engine's *implicit*
transaction, so the gate does not fire statement-by-statement inside a migration. It does
fire — on the first gated statement the migration emits — if the caller wrapped the
`apply schema` in an explicit `begin`.

The isolation wrapper **forwards the underlying's declared tier verbatim and never
upgrades it**: an underlying DDL-commit makes the overlays' rows durable along with its own
(`beforeEarlyCommit`), or leaves them staged when it has nothing of its own to commit — forwarding
the pessimistic underlying value is the honest choice.

## `alterTable` sub-arms — the fine-grained mandate layer

> **Invariant:** [SCH-004](invariants.md#sch-004--a-module-never-silently-no-ops-an-altertable-arm)

`alterTable` presence is **one bit covering ~12 `SchemaChangeInfo` arms** (see [Schema Changes](module-authoring-schema-changes.md)), each with its own mandate. This mismatch is the divergence hazard: a module can be "ALTER-capable" (the method is present) yet silently fail one arm it cannot honor. The `alterPrimaryKey` row is the model the [recommended pattern](#recommended-capability-negotiation-pattern) promotes to a universal rule: **try native → on `UNSUPPORTED` apply a defined fallback**.

| Arm | Mandate | memory | store |
| --- | --- | --- | --- |
| `addColumn` | append column; backfill; NOT-NULL gated by `delegatesNotNullBackfill`; honor `insertAtIndex` **or throw `UNSUPPORTED`** | ✓ (honors a position) | ✓ (append only — rejects a position) |
| `dropColumn` | remove slot + reindex | ✓ | ✓ |
| `renameColumn` | schema-only | ✓ | ✓ |
| `alterPrimaryKey` | re-key in place **or throw `UNSUPPORTED`** | in-place re-key (open-transaction pending layers and their change events re-keyed too) | in-place re-key |
| `addConstraint` | materialize + validate (unique / fk) | ✓ | ✓ unique / fk; throws `UNSUPPORTED` for others |
| `dropConstraint` / `renameConstraint` | schema rewrite | ✓ | ✓ |
| `alterColumn.setNotNull` | backfill from default or throw `CONSTRAINT` | ✓ | ✓ |
| `alterColumn.setDataType` | physical convert or throw `MISMATCH` | ✓ | ✓ |
| `alterColumn.setDefault` | schema-only | ✓ | ✓ |
| `alterColumn.setCollation` (non-PK UNIQUE) | re-validate uniqueness under new collation | ✓ | ✓ |
| `alterColumn.setCollation` (**PK column**) | re-key / re-validate PK under new collation (`module.ts` setCollation contract) | ✓ re-keys | ✓ re-keys (physical re-key + secondary-index rebuild; `CONSTRAINT` on a collision under the new collation) |

> The PK-column `setCollation` cell is **honored by a physical re-key** on both modules. The store keys each PK column under its own declared collation (`StoreTable.pkKeyCollations`), so a PK `SET COLLATE` re-encodes every data-store key under the new collation (`StoreTable.rekeyRows`) and rebuilds each secondary index (whose keys embed the PK suffix). A re-key that would collide under the new collation throws a sited `CONSTRAINT` in the validation pass **without mutating the store** (all-or-nothing, mirroring `ALTER PRIMARY KEY`); a target equal to the column's current collation is a schema-only no-op. This is the `store-pk-collate-physical-rekey` follow-up to the earlier negotiated-rejection stopgap — the store now reaches full memory parity, so neither the engine-side logical-enforce scan nor the `UNSUPPORTED` reject is needed.

> **CREATE honors any declared PK collation too.** `StoreModule.create` keys an *explicit* per-column PK collation natively (`create table t (x text collate binary primary key)` is keyed under BINARY), and only applies the store's table-level default K (`config.collation || 'NOCASE'`) to an *implicit*-default text PK column (so an undecorated text PK keeps the store's historical NOCASE-keyed behavior rather than the engine's BINARY column default). The implicit-vs-explicit distinction is carried by `ColumnSchema.collationExplicit` (set by `columnDefToSchema` only on a `COLLATE` clause — purely additive; every other consumer ignores it). The per-column key collation round-trips through the column's (BINARY-elided) `COLLATE` clause, so the load path (`connect` / rehydrate) needs no reconciliation. Non-text PK columns keep their declared collation — collation governs key bytes only for text. See [`docs/schema.md` § Per-column PK key collation](schema.md) for the store-side detail.

## Recommended capability-negotiation pattern

These are the rules new modules and new contract points should follow. They generalize the clean models already in the tree (`concurrencyMode`, the `alterPrimaryKey` protocol) and retire the failure mode the inventory above flags.

1. **Presence-signaling is reserved for purely-additive optional hooks** whose absence is already a clean engine-side fallback (`getMappingAdvertisements`, the batch / lens lifecycle notifications). Absence there means a documented no-op — it can never diverge.

2. **Any contract point where the engine assumes a behavior must be declared and consulted before dispatch.** `concurrencyMode` is the template: a defaulted, queryable value the engine reads to choose its path. Generalize toward this, not toward more presence bits.

3. **`getCapabilities()` is the single home for binding capability gates.** Three flags are **live gates** the engine consults before/at dispatch — `delegatesNotNullBackfill`, `delegatesAddCheckValidation`, and `ddlTransactionality` (see [DDL transactionality tiers](#ddl-transactionality-tiers)) — and this is where new binding gates belong. The five informational flags — `isolation`, `savepoints`, `persistent`, `secondaryIndexes`, `rangeScans` — are **advisory / non-binding**: the engine does not consult them, so toggling them changes nothing about engine behavior (they are asserted only in tests, and isolation augments `isolation` / `savepoints` for its own bookkeeping). Do not be misled into treating them as gates, and do not grow that advisory set. (Their removal / relocation is a separate code ticket; the distinction is documented here, not yet acted on.)

4. **Hard contract — no silent divergence**, stated by [SCH-004](invariants.md#sch-004--a-module-never-silently-no-ops-an-altertable-arm). It promotes the existing `alterPrimaryKey` protocol to a universal rule.

5. **A wrapper module exposes an optional hook only when the module it wraps has it.** A module that wraps another (`IsolationModule` is the only one in the tree) must mirror presence, because presence IS the capability answer — several engine sites read it without ever calling the hook, so no throw inside the hook can correct a wrong answer. The exception is a hook where the wrapper does work of its own: that hook may always be present, but it must then behave, for a wrapped module that lacks it, exactly as the engine does when the hook is absent. **A wrapper must never accept an operation by doing nothing.** And where mirroring hides a hook the wrapper had its own work in, **that work does not disappear with the hook** — the engine's absent-hook path is usually a real, working operation for the backend that declined (a catalog-only `RENAME TO` is a correct rename for a backend that files storage by something other than the table name), and the wrapper's bookkeeping is still owed. Relocate it to a hook the engine calls *unconditionally* on the same operation and whose presence it never reads — `renameTable`'s moved to `finalizeRename` — and route it so exactly one of the two runs per operation, branching on the **wrapper's own** hook presence, since that is the bit the engine tested to choose the path. The invariant to hold is *parity*: for every schema-change statement, a backend behind the wrapper gives the same accept-or-refuse outcome, the same error code and text, and the same resulting catalog as that backend registered bare — stated for statements run with nothing staged in the wrapper, since staged rows are the wrapper's own business and may add refusals of their own. `WRAPPER_HOOK_POLICY` (see the note under the inventory above) is the worked example: one declared classification per optional member, with a test that holds the code to it.

6. **Fine-grained ALTER negotiation.** Because `alterTable` presence is one coarse bit, per-arm support is negotiated at the relevant `run*` call site. The negotiation does **not** have to be a static capability flag or an engine routing branch: when the accept/reject decision is intrinsically module-internal — depending on per-table physical state the engine neither owns nor tracks — the **behavioral `throw UNSUPPORTED` contract** (rule 4) *is* the negotiation. The store's PK-column `setCollation` is the worked example: the accept/reject call hinges on the table's fixed physical key collation K (`config.collation`), so the store resolves it by applying a consistent change (target == K) schema-only and throwing a sited `UNSUPPORTED` on a divergent one — `runAlterColumn` propagates the throw cleanly with no engine change. The `native | logical-enforce | reject` trichotomy the work explored collapses, for the store, to `reject` (the consistent case being plain schema-only, not a special mode); logical-enforce and physical re-key remain documented future enhancements. New arms adopt whichever shape fits — a queryable value when the engine must choose its path *before* dispatch (à la `concurrencyMode`), or the behavioral contract when the decision is module-internal — incremental, not a giant up-front descriptor.
