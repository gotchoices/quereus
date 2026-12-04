description: Give the engine a way to describe exactly what a maintained table's stored rows were computed from (its definition, the plan it relied on, and the versions of the functions, collations and types it calls), and let a storage module record that description alongside the rows each time the engine recomputes them in full. This is the first half of letting a module's stored rows be reused on the next open instead of being recomputed.
architecture: docs/mv-backing-host.md
files:
  - packages/quereus/src/vtab/backing-host.ts (`BackingHost` ~228 — add the two optional methods)
  - packages/quereus/src/schema/derivation-stamp.ts (new — `BUILTIN_SEMANTICS_EDITION`, `computeDerivationStamp`)
  - packages/quereus/src/runtime/emit/materialized-view-helpers.ts (`BackingShape` ~68, `deriveBackingShapeUnguarded` ~134, `buildTableDerivation` ~596, `attachMaintainedDerivation` ~1203 incl. its tail around `linkAndPropagateAttach`)
  - packages/quereus/src/runtime/emit/materialized-view.ts (refresh tail ~300–330, after `_propagateBulkWriteChanges`)
  - packages/quereus/src/core/database-materialized-views-analysis.ts (`findNonReplicableFunction` ~97, `findNonReplicableCollation` ~149 — the walkers the stamp's collectors mirror)
  - packages/quereus/src/core/database-materialized-views.ts (`MaterializedViewManager.rowTime` ~136 — backs `isMaintenanceLive`)
  - packages/quereus/src/core/database.ts (`RegisterCollationOptions` ~107, `CollationEntry` ~114, built-in registration ~628–668, `createScalarFunction` ~1799, `createAggregateFunction` ~1843, `registerFunction` ~1875, `registerCollation` ~2005, `_isCollationReplicable`, MV methods ~3411)
  - packages/quereus/src/schema/function.ts (`BaseFunctionSchema.replicable` ~170 — add `version` beside it)
  - packages/quereus/src/types/logical-type.ts (`LogicalType` — add `version`), packages/quereus/src/types/builtin-types.ts (built-in type set)
  - packages/quereus/src/schema/ddl-generator.ts (`generateMaintainedTableDDL` ~78 — the stamp's definition input)
  - docs/mv-backing-host.md, docs/materialized-views.md, docs/module-authoring.md (§ Backing Host), docs/functions.md or wherever `createScalarFunction` options are documented
----
Filed from SiteCAD (its storage module, lamina, keeps a maintained table's rows durably and recomputes all of them every session). This ticket builds the description ("derivation stamp") and the module-facing surface; `maintained-table-create-adopts-vouched-backing` then uses them to skip the recompute. A module that implements none of the new optional methods sees no behaviour change.

## The derivation stamp

A string the engine computes for a maintained table that identifies what its body computes, as precisely as the engine can say it. Two stamps are equal exactly when stored rows produced under one may be served under the other. It is opaque to the module: the module stores it and returns it, never parses it.

**Form.** `JSON.stringify` of a fixed-key-order object, with every list sorted, so the same inputs always render the same string. Not a hash: the util hash (`fnv1aHash`, 64-bit) is too short to rest correctness on, and the module can afford to store a few kilobytes per maintained table.

```ts
// packages/quereus/src/schema/derivation-stamp.ts
export const BUILTIN_SEMANTICS_EDITION = 1;

interface DerivationStampInputs {
	format: 1;
	edition: number;              // BUILTIN_SEMANTICS_EDITION
	definition: string;           // generateMaintainedTableDDL(record) — declared columns, PK, constraints, module + args, tags, body (with defaults)
	sources: string[];            // shape.sourceTables, sorted (the OPTIMIZED plan's source set — a join eliminated through a verified FK drops out)
	sourceViews: string[];        // shape.sourceViews, sorted
	key: number[];                // shape.primaryKey indices, in order (the proved or lineage key)
	coarsened: boolean;           // shape.coarsenedKey !== undefined
	unverifiedNotNull: number[];  // shape.unverifiedNotNull
	functions: string[];          // "name/argc@version" or "name/argc@replicable", sorted; built-ins omitted (covered by edition)
	collations: string[];         // "NAME@version" or "NAME@replicable", sorted; BINARY/NOCASE/RTRIM omitted
	types: string[];              // "name@version", sorted; built-in logical types omitted
}

/** undefined ⇒ the table has no stamp (never adopted, never staged). */
export function computeDerivationStamp(db: Database, record: MaintainedTableSchema, shape: BackingShape): string | undefined;
```

The `definition` input covers what the body hash alone misses: a declared CHECK, UNIQUE or foreign key added to the maintained table in a new app release changes the stamp, so rows validated under the old declaration are not reused under the new one. `generateMaintainedTableDDL` does not render verification state, so a foreign key marked unverified in-session does not change `definition`; plan reliance on verification state reaches the stamp through `sources` and `key` instead (a join kept rather than eliminated changes `sources`). That is exactly what `describeSourceDrift` would see on a live recompile.

**No stamp** (`undefined`) when the body's optimized plan references:

- a function (scalar, aggregate, window or table-valued — any plan node carrying `functionSchema`, the same walk `findNonReplicableFunction` does) that is not deterministic (`FunctionFlags.DETERMINISTIC` absent — reachable only under `pragma nondeterministic_schema`), or that is not a built-in and carries neither `version` nor `replicable: true`;
- a collation — on any body scalar's resolved `collationName`, or on the maintained table's PK or declared UNIQUE enforcement collations (the two sources `findNonReplicableCollation` already walks) — that is not BINARY/NOCASE/RTRIM and was registered with neither `version` nor `replicable: true`;
- a logical type — on any scalar node's type or any output column — that is not a built-in type and carries no `version`.

Factor the existing replicable walkers into collectors that return the referenced function schemas / collation names / logical types, and have both the replicable gate and the stamp read the collected sets (DRY — one walk definition). Run the collection inside `deriveBackingShapeUnguarded` where the optimized plan is already in hand, and carry the result on `BackingShape` (new field, e.g. `semanticDeps: { functions: FunctionSchema[]; collations: string[]; types: LogicalType[] }`), so nothing re-plans to stamp. Key collations come from the record at stamp time.

**Built-in identity.** A function is built-in when its schema object is in `Database.builtinFunctionSchemas` (identity, so an application function registered over a built-in name counts as an application function). Collations: the `BUILTIN_COLLATION_NAMES` set. Types: the built-in type set in `types/builtin-types.ts`.

## `version` and `replicable` are two concepts

Decided here: they stay separate. `replicable: true` asserts output is bit-identical across peers, platforms and app versions — a function that never changes. `version` asserts output is stable while the version string is unchanged — a function the app may change, saying when. Either qualifies a function for the stamp: a `replicable` function is recorded as `@replicable` (its claim already covers app upgrades), a versioned one as `@<version>`; when both are present the version is recorded. `version` does not satisfy the replicable gate of a replicating host (`requiresReplicableDerivations`) — that host needs cross-peer identity, which a version does not promise.

Registration surface (all optional, `version?: string`):

- `createScalarFunction(name, { …, version })`, `createAggregateFunction(name, { …, version })`, and `BaseFunctionSchema.version` for `registerFunction` (table-valued functions and plugins go through it);
- `registerCollation(name, fn, { …, version })` → stored on `CollationEntry`, read through an internal accessor beside `_isCollationReplicable` (e.g. `_collationVersion(name)`);
- `LogicalType.version` for `registerType`.

**Built-in edition.** `BUILTIN_SEMANTICS_EDITION` is a hand-maintained integer, bumped whenever a built-in function's, collation's or type's output changes for some input. Put an accepted-tradeoff `NOTE:` on it: the package version was declined because reading it at runtime needs a build-time code generation step across every target platform (browser, React Native), and because every patch release would then force one full recompute per maintained table; the cost of the integer is the discipline of bumping it — revisit if a built-in semantic change ships without a bump.

## The two optional `BackingHost` methods

```ts
/** The stamp stored with this backing's COMMITTED rows, or undefined when there is none
 *  or the module has voided it. Reads committed state only. */
readDerivationStamp?(): Promise<string | undefined>;
/** Stage `stamp` with `conn`'s pending maintenance: it becomes the committed stamp when
 *  `conn` commits, and is discarded by `conn`'s rollback and by a rollback to a savepoint
 *  taken before the call (same lifetime as an applyMaintenance write on `conn`). */
stageDerivationStamp?(conn: VirtualTableConnection, stamp: string): void;
```

A module implements both or neither (document it; the engine treats a host with only one as having neither).

**Host obligations** — written into the `BackingHost` doc comments and docs/mv-backing-host.md (new § Derivation stamp):

1. **A stored stamp vouches that the stored rows equal the body over the sources' committed contents.** The module must void it (so `readDerivationStamp` returns `undefined`) no later than the commit of any write that could make that false while the table's maintenance is not live: a write to one of the table's sources — maintenance writes into a maintained source included — and a write to the backing itself other than through a connection that also staged a fresh stamp. "Not live" covers both "not declared in this session yet" and "declared but stale". The simple sound implementation: at every commit that writes any table of the module, void the stamp of every stored backing for which `db.isMaintenanceLive(schema, name)` is false.
2. **No torn commit.** The stamp is only as good as the atomicity of the rows it rides with. Backing connections commit after their sources (the commit order docs/mv-backing-host.md § Transactionality already promises), so a crash between a source's commit and the backing's commit leaves the old stamp vouching for rows behind their sources. A module implementing the stamp must either commit the source writes and the backing's rows + stamp in one durable batch, or void the stored stamp durably before a source write it hosts becomes durable.
3. **`replaceContents` voids the stamp.** It is only called by the `create materialized view` fill, which stages none.
4. Rows changed outside Quereus (sync, import, repair) void the stamp.

## `Database.isMaintenanceLive(schemaName, tableName): boolean`

True exactly when the maintained table has a registered row-time maintenance plan (`MaterializedViewManager.rowTime.has(mvKey(...))`) — i.e. it is declared in this Database, its derivation is attached and it is not stale. A stale table keeps its derivation but has no plan, so "has a derivation" is not the question. Every staleness cause releases the plan through `markMaterializedViewStale` or the schema-change listener (source DDL, constraint verification change, body-function drift), and engine-marked doubt lands before the triggering write reaches the module (docs/module-capabilities.md § Constraint verification state, guarantee 3), so a module asking at commit time sees the stale state in time. This is public API for host modules; document it in docs/module-authoring.md § Backing Host.

## Staging the stamp on every full re-derivation

- **Attach** (`attachMaintainedDerivation` — serves both `create table … maintained as` and `alter table … set maintained as`, which the schema differ emits on a body change): after `linkAndPropagateAttach` returns and before `_releaseSavepointBroadcast(savepoint)`, compute `computeDerivationStamp(db, live, shape)` and, when it is defined and the host implements the methods, `host.stageDerivationStamp(conn, stamp)`. Hoist `host` and `conn` out of the inner `try`. Staging after the final record is in place means the stamp describes the record the next session will rebuild; staging inside the savepoint means an attach that fails after this point takes the stamp back with its rows. When the stamp is `undefined`, stage nothing — the module's stored stamp from an earlier body is then left in place, but it can never match (its `definition` differs), so it is harmless; no void call is needed.
- **Refresh** (`materialized-view.ts`, both arms — fast path and reshape): after `_propagateBulkWriteChanges(live, changes)`, stage `computeDerivationStamp(db, live, shape)` on the backing connection (`getBackingConnection(db, host, …)` returns the connection the rebuild registered).
- **Not staged**: row-time maintenance (incremental, including the full-rebuild arm — it keeps the rows equal to the body, so the stored stamp stays true), the `create materialized view` fill (`materializeView` → `replaceContents`, no connection; the sugar form is not adopted on create), catalog-import adopt/refill, rename propagation and keep-live recompiles (each leaves the stored stamp mismatching at worst, which only costs a verify on the next open).

## Edge cases & interactions

- **Savepoint/rollback.** An attach inside an explicit transaction that is later rolled back must leave the previously committed stamp. Verified by the host contract (obligation stated on `stageDerivationStamp`) and by the test harness's connection wrapper honouring it.
- **Reshape arm with early commit.** `_commitConnectionEarly` re-begins the connection; staging happens after it, on the same connection, so the stamp commits with the transaction's own commit. If a post-reconcile op throws, the catch marks the table stale and stages nothing. Inspection.
- **Function re-registered mid-session** with a new version: the live table keeps maintaining with the new function (existing behaviour); the stored stamp keeps the old version, so the next open recomputes. Correct without new code. Inspection.
- **`pragma nondeterministic_schema`** lifts the determinism gate; a non-deterministic function in the body must yield no stamp. Covered by the "deterministic" check in the collector.
- **Application function over a built-in name**: identity check against `builtinFunctionSchemas` — recorded as an application function, needs `version`. Inspection.
- **Replicating host** (`requiresReplicableDerivations`): unaffected — the replicable gate reads the same collected sets but its rule is unchanged (`version` does not satisfy it).
- **Memory and store hosts** implement neither method: no stamp is computed for staging (skip the computation when the host lacks the methods — it walks nothing new but renders DDL), no behaviour change. The full existing suite is the check.

## Tests

The default is no new test; these pin branching logic:

- A unit test of `computeDerivationStamp` stability and its no-stamp rule, at the lowest layer: same declaration twice → equal stamps; a function registered without `version`/`replicable` in the body → `undefined`; bumping that function's `version` → different stamp; a `replicable` function → defined. One spec, a few `it`s, in `packages/quereus/test/` next to the replicable specs.
- Staging: a test host (wrapper module over `MemoryTableModule` whose `getBackingHost` adds the two methods, staging per connection and committing on the wrapped connection's `commit()`) shows `create table … maintained as` commits a stamp, and an explicit transaction rolled back after `alter table … set maintained as` leaves the earlier stamp. `maintained-table-create-adopts-vouched-backing` reuses this harness — put it in a shared test helper file.
- `isMaintenanceLive`: false after a source DDL marks the table stale, true after `refresh`. One `it`.

## TODO

- Add `version?` to `BaseFunctionSchema`, the `createScalarFunction`/`createAggregateFunction` options, `RegisterCollationOptions`/`CollationEntry` (+ internal accessor), and `LogicalType`.
- Factor `findNonReplicableFunction`/`findNonReplicableCollation` into collectors; keep the replicable gate's behaviour identical on top of them.
- Collect the body's semantic dependencies in `deriveBackingShapeUnguarded` onto a new `BackingShape` field.
- New `schema/derivation-stamp.ts`: `BUILTIN_SEMANTICS_EDITION` (with the accepted-tradeoff NOTE) and `computeDerivationStamp`.
- Add the two optional methods to `BackingHost` with the host obligations in their doc comments.
- Add `Database.isMaintenanceLive` (via the manager's `rowTime`).
- Stage the stamp in `attachMaintainedDerivation` and in the refresh tail; skip when the host lacks the methods or the stamp is undefined.
- Docs: docs/mv-backing-host.md new § Derivation stamp (inputs, no-stamp rule, host obligations 1–4, `isMaintenanceLive`); docs/materialized-views.md notes that create, `set maintained` and `refresh` stage the stamp; docs/module-authoring.md § Backing Host; the function/collation/type registration docs gain `version` and its relation to `replicable`.
- Tests above; `yarn build`, `yarn test`, `yarn lint` (packages/quereus).
