description: Removing a schema used to leave parts of the engine still tracking its tables by name, so a schema re-added under the same name inherited that tracking — a background statistics scan ran against the wrong table and a change subscription on the old table fired for the new one. Removing a schema now announces itself, and every part that tracked a removed schema's objects forgets them.
architecture: docs/sql-txn.md#95-analyze
files:
  - packages/quereus/src/schema/change-events.ts                 # new SchemaRemovedEvent + union member
  - packages/quereus/src/schema/manager.ts                       # removeSchema (~l.797-824) fires it
  - packages/quereus/src/util/qualified-name.ts                  # new baseKeyIsInSchema + baseKeysInSchema
  - packages/quereus/src/core/database-auto-analyze.ts           # arm + dropSchemaEntries
  - packages/quereus/src/core/database-watchers.ts               # arm + invalidateForSchema/watchesSchema
  - packages/quereus/src/core/database-assertions.ts             # arm + dropSchemaPlans/dropCached
  - packages/quereus/src/core/database-cardinality-feedback.ts   # arm + dropSchemaEntries
  - packages/quereus/src/planner/analysis/assertion-hoist-cache.ts # arm added in review: the wrong-result miss
  - packages/quereus/src/core/database-materialized-views.ts     # jsdoc corrected in review
  - packages/quereus-store/src/common/store-module-schema-sync.ts # NOTE at the dispatch switch default
  - packages/quereus/test/schema/remove-schema-listener-state.spec.ts  # 3 tests
  - docs/schema.md, docs/sql-txn.md, docs/change-scope.md, docs/mv-schema-change.md
repro: verified — each of the three reproductions fails without its arm and passes with it, re-confirmed by suppressing each arm in turn.
----

# What shipped

`SchemaManager.removeSchema` (the host-side detach; there is no SQL `DETACH` verb in Quereus) announces a new `schema_removed` change event after it has emptied and deleted the schema and after `releaseSchemaMaintenance`. Five consumers that held state the removal would otherwise strand each clear their own:

- **`AutoAnalyzeManager`** — the reported bug. Drops every entry under the schema through the existing `dropEntry`, so armed debounce timers are cleared.
- **`WatcherManager`** — the second verified bug. Disposes every active subscription any of whose `tables` keys is under the schema.
- **`AssertionEvaluator`** — releases and forgets every cached plan under the schema, then bumps `schemaGeneration`. Cleanup, not a correctness fix: a stale plan reads the departed `VirtualTable`, so it cannot mis-enforce.
- **`CardinalityFeedbackManager`** — deletes every entry under the schema. Bounded leak only; the object-identity guard is why it was never a wrong result.
- **The optimizer's assertion-hoist cache** — found in review, a wrong result. See the findings below.

The event is `SchemaNameEvent<'schema_removed'>` — the same three-field, name-only shape as the `module_*` / `collation_*` events — with both `schemaName` and `objectName` carrying the removed schema's own lowercased name, which keeps the union's "every event carries `schemaName` and `objectName`" contract intact.

Name-keyed state is swept through one shared helper in `util/qualified-name.ts`: `baseKeysInSchema(keys, schemaName)` returns the matching keys as a snapshot (the snapshot is the point — every caller deletes from the map it is iterating), and `baseKeyIsInSchema` remains for the single-key test the watcher needs. Both split on the first dot, so they inherit `splitBaseKey`'s handling of a quoted object name containing a dot.

Left alone deliberately, each checked: `MaterializedViewManager` (covered by the direct `releaseSchemaMaintenance` call, which must run *before* any listener sees the event and keys off the maintenance index, not a name test), prepared statements in `core/statement.ts` (probed: a statement over a detached schema re-resolves and raises `Table not found`, exactly as it does after a `drop table`), `MemoryTableModule.onCatalogChange` (switch defaults to `return`), and `SchemaManager`'s own self-listener (its resets are already called directly from `removeSchema`).

`quereus-store`'s `StoreModuleSchemaSync.dispatchSchemaChange` keeps ignoring the event, with a `NOTE:` at the switch's `default` arm recording why: removing a schema is a detach, not a drop, so the persisted catalog entries and view DDL must survive it.

# Tests

`packages/quereus/test/schema/remove-schema-listener-state.spec.ts`, three tests, one per verified defect:

| Test | Verifies |
|---|---|
| `forgets a removed schema table entry and its armed refresh` | `AutoAnalyzeManager` holds no entry for `s.t` after `removeSchema('s')` and tracks nothing at all. Without the arm the entry is still present with `timer` an armed `Timeout`. |
| `disposes a change subscription whose table left with its schema` | A `db.watch` on `s.t` fires once for a write to the original table and **not again** for a write to the `s.t` of a schema re-added under the same name. Without the arm it fires twice. |
| `forgets the optimizer facts hoisted from a removed schema's assertion` | No FD, equivalence, constant binding or domain constraint hoisted from `s.eq_ab` survives on `main.ta` after `removeSchema('s')`. Without the arm two FDs and an equivalence survive, and a stored row disappears from a query (see the findings). |

No test for the assertion-plan or cardinality-feedback arms: both are cleanup with no observable wrong result, and a test that a map is empty for its own sake does not pay for itself.

The re-add in the second test needs a second `MemoryTableModule` registered as `store2`, because the memory module keeps its own tables across a schema removal — now filed as `bug-detached-schema-keeps-its-memory-tables`, which the test comment names.

# Validation

- `yarn docs:check` — clean.
- `yarn workspace @quereus/quereus run lint` — clean (eslint + the `tsconfig.test.json` `tsc` pass).
- `yarn build` — clean.
- `yarn test` — exit 0, **0 failing** across every workspace: 11407 passing / 23 pending (quereus), then 14, 484, 179, 89, 78, 89, 2031, 879, 118, 31, 34, 141, 22. No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.
- `yarn test:store` not run — it is the slow leg and not agent-runnable inside a ticket. In its place, a one-off probe (written, run, deleted) created a store-backed table and a store-hosted materialized view inside an attached schema and then removed the schema: the whole `quereus-store` suite stayed green (2032 passing with the probe), so the store module's listener dispatches `schema_removed` to its `default` arm and its stale-MV recompute runs clean. The findings say why that probe was needed.

# Review findings

Read the implement-stage diff (`ticket(implement): bug-a-removed-schema-keeps-its-tables-auto-analyze-armed`) before the handoff summary, then enumerated every `getChangeNotifier().addListener` site in the repository (ten) against the eight the handoff said it had considered.

**Major — fixed in this pass.** The optimizer's **assertion-hoist cache** (`planner/analysis/assertion-hoist-cache.ts`) was the listener the handoff did not enumerate, and it is a wrong-result path, not a leak. Its generation counter bumped only on `assertion_added` / `assertion_removed` / `assertion_modified`; removing a schema drops its assertions with none of those, and an assertion's **target table may live in another schema**, so its hoisted facts sit on a table record the removal never touches. Measured on the working tree: with `s.eq_ab` asserting `a = b` over `main.ta`, detaching `s` and then storing `(5, 9, 20)` made `select a, b from ta where b = 9` answer **no rows** — the stored row folded away against a predicate nothing enforced any more; `drop assertion s.eq_ab` in place of the detach returned it. Fixed by adding `schema_removed` to that gate, with the reason at the site, plus the third test above. Pre-existing rather than introduced (before this ticket the removal announced nothing at all), but it is the class the ticket set out to close and the fix is one arm on the event the ticket added, so it belongs here rather than in a follow-up.

**Major — filed.** `backlog/bug-detached-schema-keeps-its-memory-tables` (verified): the in-memory backend keys its live tables by `schema.table` and only forgets one through `DROP TABLE`, so after a detach it still holds the departed schema's tables — re-adding the schema and re-issuing the same `create table` is refused with "Memory table 't' already exists in schema 's'", and the rows are unreachable and unreclaimable for the life of the process. The implementer met this (the second test registers a second module instance to get around it) and worked around it without recording it. Not fixed here: it is module-side state rather than a schema-change listener, and what a detach should do with stored rows is a real question — the persistent store backend's catalog deliberately survives one. The site-claim grep found no open ticket on either site.

**Stale documentation — fixed.** The handoff said both stale `NOTE:`s were rewritten; four further claims that a schema removal "fires no change event" were left contradicting the new code, and all four now say "no **per-object** event": `core/database-materialized-views.ts` (`releaseSchema`'s jsdoc), `test/schema/remove-schema-maintenance.spec.ts` (file header), `test/schema/reverse-fk-index.spec.ts` (a test's own name), and `docs/mv-schema-change.md`. `SchemaManager.addSchema`'s and `clearAll`'s "fires no change event" comments were checked and are still true.

**Tests — tightened.** The watcher test slept (`delay(20)`) around an async handler; the established idiom in this repo (`test/logic/change-scope.spec.ts`, including its near-identical "disposes subscription when its table is dropped" test) is a synchronous handler and no sleep, which is both deterministic and shorter — the timing dependency is gone. The file also mixed `node:assert` with chai in one spec; it is chai throughout now. No test was cut for redundancy: both original tests pin a distinct verified defect.

**DRY — fixed.** Three of the four sweeps were the same `for (const key of [...map.keys()]) if (baseKeyIsInSchema(...))` triple, each re-copying every key in the map; they now call `baseKeysInSchema`, which allocates only the matching subset and carries the snapshot requirement in its doc comment. The watcher's `[...entry.tables].some(...)` became a named `watchesSchema(entry, schemaName)` with no array allocation.

**Recorded, not filed.** The invariant this change earns — *a removed schema leaves no name-keyed state behind* — was drafted as `SCH-008`, and taking `docs/invariants.md` from 12,000 to 12,148 words failed `yarn docs:check`. The register being full is already a human decision in `blocked/invariant-register-outgrows-word-cap`, which carries four other held-back entries in a documented shape; the draft was appended there as a fifth, with its measurement. Not a new ticket.

**Checked, no finding.**

- Event shape, the notifier's `verify` hook and the registered-object contract: `schema_removed` makes no table claim, so `assertAnnouncedTableIsRegistered` correctly ignores it, and the dispatch log reads correctly with the schema name in both fields.
- The ordering of the `notifyChange` call (last, after the catalog delete and after `releaseSchemaMaintenance`) is load-bearing and correct — and it is what makes the store module's `persistStaleMvSetIfChanged`, which now runs on this event too, read stale flags that are already current. The handoff's claim that "there is no new store behaviour to exercise" was therefore not quite right: that recompute did not previously run on a detach at all. It is a compare-write, and the probe above confirms the path is clean, but this is the one place where the change reaches the store leg in behaviour rather than only in comments.
- `SchemaManager.clearAll` wipes every schema's contents with no event of any kind — reachable only from `db.close()`, after every manager has already been disposed, so nothing holds state a later object could inherit. No arm needed.
- Re-entrancy during dispatch, the `disposed` flag making `unsubscribe` idempotent after auto-disposal, and `dropCached`'s release-then-delete order: all correct.
- The handoff's own listed gaps were weighed and stand: no test for a quoted dotted object name (both helpers inherit `splitBaseKey`'s rule, which has its own coverage), a dotted *schema* name is the known engine-wide limitation already tracked by `bug-core-fq-name-split-mis-routes-dotted-table-names`, and `schema_removed` deliberately carries no list of removed table names.
- `AssertionEvaluator.releaseCached` runs disposers without a try/catch, so one throwing disposer would abort the rest of a sweep. Left as it is: the pattern predates this change (`invalidateAssertion` and `dispose` have the same exposure), the disposers are internal, and wrapping them would swallow a real error.
- `database-auto-analyze.ts`'s listener now carries about 30 lines of comment above a six-line if/else. Weighed and left: every paragraph states a *why* (why not `table_modified`, why the whole-schema arm, the rename tripwire), none narrates a statement, and splitting it would separate each reason from the arm it explains.
- `schema/manager.ts` is 4,005 lines, already the first entry of `debt-oversized-source-files` (recorded there at 3,633); this change adds six net lines. No new arm — the site is claimed and the count is that ticket's to refresh.

**Conditional concerns.** None needed a new tripwire. The two the implement stage planted (the rename / `__rekey_` entry in `AutoAnalyzeManager`, and the store module's `default` arm) were read against the code and are accurate as written.
