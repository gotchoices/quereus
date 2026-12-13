description: Removing a schema used to leave parts of the engine still tracking its tables by name, so a schema re-added under the same name inherited that tracking — a background statistics scan ran against the wrong table and a change subscription on the old table fired for the new one. Removing a schema now announces itself, and every part that tracks tables by name forgets them.
architecture: docs/sql-txn.md#95-analyze
files:
  - packages/quereus/src/schema/change-events.ts                 # new SchemaRemovedEvent + union member
  - packages/quereus/src/schema/manager.ts                       # removeSchema (~l.797-822) fires it
  - packages/quereus/src/util/qualified-name.ts                  # new baseKeyIsInSchema
  - packages/quereus/src/core/database-auto-analyze.ts           # ~l.257-287 arm + dropSchemaEntries
  - packages/quereus/src/core/database-watchers.ts               # ~l.105-118 arm + invalidateForSchema ~l.304
  - packages/quereus/src/core/database-assertions.ts             # ~l.196-238 arm + dropSchemaPlans/dropCached
  - packages/quereus/src/core/database-cardinality-feedback.ts   # ~l.550-576 arm + dropSchemaEntries
  - packages/quereus-store/src/common/store-module-schema-sync.ts # NOTE at the dispatch switch default
  - packages/quereus/test/schema/remove-schema-listener-state.spec.ts  # new, 2 tests
  - docs/schema.md, docs/sql-txn.md, docs/change-scope.md
repro: verified — both reproductions fail at HEAD and pass with the change; re-confirmed by temporarily suppressing the new notifyChange call and watching both tests fail with exactly the symptoms the fix ticket predicted.
---

# What shipped

`SchemaManager.removeSchema` (the host-side detach; there is no SQL `DETACH` verb in Quereus) now announces a new `schema_removed` change event after it has emptied and deleted the schema and after `releaseSchemaMaintenance`. The four listeners that keep per-table state keyed by the lowercased `schema.table` string each sweep their own map by the key's schema segment, through one shared predicate `baseKeyIsInSchema(base, schemaName)` in `util/qualified-name.ts` (splits on the first dot, so it inherits `splitBaseKey`'s handling of a quoted object name containing a dot).

The event is `SchemaNameEvent<'schema_removed'>` — the same three-field, name-only shape the `module_*` / `collation_*` events already use — rather than a hand-written interface, which is what keeps `objectName` present and the union's "every event carries `schemaName` and `objectName`" contract intact. Both `schemaName` and `objectName` are the removed schema's own (lowercased) name.

Listener arms, in the order the fix ticket graded them:

- **`AutoAnalyzeManager`** — the reported bug. Drops every entry under the schema through the existing `dropEntry`, so armed debounce timers are cleared.
- **`WatcherManager`** — the second verified bug. Disposes every active subscription any of whose `tables` keys is under the schema, logging through the same `warnLog` shape `invalidateForTable` uses, so a disposal is still traceable by `Subscription.id`.
- **`AssertionEvaluator`** — cleanup, not a correctness fix. Releases and forgets every cached plan under the schema, then bumps `schemaGeneration`. `invalidateAssertion` and the new sweep now share one `dropCached(key)` helper (its body is what `invalidateAssertion` already did verbatim).
- **`CardinalityFeedbackManager`** — bounded leak only. Deletes every entry under the schema; its comment now says explicitly that the object-identity guard is why this was never a wrong result.

Left alone deliberately, each already checked by the fix stage: `MaterializedViewManager` (covered by the direct `releaseSchemaMaintenance` call, which stays a direct call because it must run *before* any listener sees the event and because it keys off the maintenance index, not a name test), prepared statements in `core/statement.ts` (its `startsWith` chain ends in a bare `return`, and the `table_added` that repopulates a re-added schema already invalidates), `MemoryTableModule.onCatalogChange` (switch defaults to `return`), and `SchemaManager`'s own self-listener (its resets are already called directly from `removeSchema`).

`quereus-store`'s `StoreModuleSchemaSync.dispatchSchemaChange` keeps ignoring the event, with a `NOTE:` at the switch's `default` arm recording *why*: removing a schema is a detach, not a drop, so the persisted catalog entries and view DDL must survive it. That NOTE exists so a later reader does not add a forget path there.

# Tests

New file `packages/quereus/test/schema/remove-schema-listener-state.spec.ts`, two tests, one per verified defect:

| Test | Verifies |
|---|---|
| `forgets a removed schema table entry and its armed refresh` | `AutoAnalyzeManager` holds no entry for `s.t` after `removeSchema('s')` and tracks nothing at all. Fails at HEAD with the entry still present and `timer` an armed `Timeout`. |
| `disposes a change subscription whose table left with its schema` | A `db.watch` on `s.t` fires once for a write to the original table and **not again** for a write to the `s.t` of a schema re-added under the same name. Fails at HEAD with `fired === 2`. |

No test for the assertion or cardinality-feedback arms: both are cleanup with no observable wrong result (the fix stage wrote and ran a test proving the stale assertion plan reads the departed `VirtualTable` and so cannot mis-enforce against a re-added table). Testing a map being empty for its own sake would not pay for itself.

The re-add in the second test needs a second `MemoryTableModule` registered as `store2`, because the memory module keeps its own tables across a schema removal — re-creating `s.t` on the original instance collides with "Memory table 't' already exists in schema 's'". `remove-schema-maintenance.spec.ts` in the same directory does this the same way.

# Validation run

- `yarn build` — clean (all library packages plus the three bundled apps).
- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` `tsc` pass; that pass is the check that nothing else destructures the `SchemaChangeEvent` union in a way the new member breaks).
- `yarn test` — exit 0, **0 failing** across every workspace: 11406 passing / 23 pending (quereus), then 14, 484, 179, 89, 78, 89, 2031, 879, 118, 31, 34, 141, 22 across the rest. No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.
- The new spec was re-run standalone both with the fix and with the `notifyChange` call temporarily suppressed, which is how the fail-at-HEAD claims above were confirmed rather than taken on trust from the fix ticket.

# Known gaps, for the reviewer to weigh

- **No test covers a watched table whose name is *quoted and contains a dot*.** `baseKeyIsInSchema` splits on the first dot precisely so such a key is attributed to its schema and not mis-split, and it inherits that behaviour from `splitBaseKey`, which has its own coverage. I judged a third test at this layer not to pay for itself; if the reviewer disagrees, the cheapest form is a direct unit test of `baseKeyIsInSchema`, not another end-to-end detach.
- **`baseKeyIsInSchema` inherits `splitBaseKey`'s known limitation** on a dotted *schema* name (the existing NOTE there points at `bug-core-fq-name-split-mis-routes-dotted-table-names`). A schema named `a.b` would mis-attribute; dotted schema names are already intentionally unsupported engine-wide, so this adds no new exposure, but it is the same latent edge.
- **The assertion arm's generation bump is not directly observed by a test.** The reasoning is that an assertion elsewhere referencing the removed schema would otherwise keep a plan compiled against it until some unrelated table event bumped the generation. I did not construct that scenario; it is a staleness window, and the fix stage demonstrated the stale plan cannot produce a wrong *enforcement* result.
- **Nothing exercises the store-backed leg of a detach.** `yarn test:store` was not run — it is the slower leg and outside this ticket's diff, which touches `quereus-store` only to add a comment. The `NOTE:` asserts that the current behaviour (ignore the event) is correct rather than changing it, so there is no new store behaviour to exercise.
- **`schema_removed` carries no list of removed table names**, by design: listeners match on the key's schema segment, which also sweeps keys whose table had already left the schema (auto-analyze's `<table>__rekey_<ms>` shadow-table family). The consequence is that a listener *cannot* learn from the event which tables it just forgot. No listener needs that today.
- Adding a matching `schema_added` event remains out of scope — nothing needs one, because the `table_added` events that repopulate a re-added schema already reach every dependent.

# Docs updated

- `docs/schema.md` § Schema Change Events — a `schema_removed` row in the event-type table, and a sentence in the naming-contract paragraph recording that both name fields are the schema's own name and why that leaves the registered-object check unchanged.
- `docs/sql-txn.md` § 9.5 → Automatic statistics refresh — a practice bullet beside "Staleness counting restarts when the process does".
- `docs/change-scope.md` § Schema-change invalidation — removing a watched table's schema now disposes the subscription too, not only a drop or alter of the table. This closes the contradiction the fix stage found: that section already promised disposal and the watcher did not deliver it for a schema removal.
- Both stale NOTEs rewritten rather than left to contradict the code: the `removeSchema` NOTE that proposed this fix, and the `AutoAnalyzeManager` NOTE that called detached entries "harmless today". The rename half of that second NOTE (an `ALTER TABLE … RENAME` leaves the old name's entry behind, including one `__rekey_` entry per primary-key rebuild) is a different event path and was deliberately left standing as a tripwire.
