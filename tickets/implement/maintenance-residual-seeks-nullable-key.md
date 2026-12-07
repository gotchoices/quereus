description: When a maintained table's or assertion's source key column reads as nullable, the per-key maintenance query gets a NULL-safe filter that no storage module can turn into an index lookup, so every source write scans the whole source table. Compile a second, plain-equality version and use it whenever the changed key has no NULL in it.
architecture: docs/mv-maintenance.md#prefix-delete-single-source-lateral-tvf-fan-out-shape
files: packages/quereus/src/planner/analysis/key-filter.ts, packages/quereus/src/core/database-materialized-views-plan-builders.ts (`compileResidual`, `CompiledResidual`, its callers at the residual-recompute / join-residual / lookup / membership / prefix-delete builders), packages/quereus/src/core/database-materialized-views-plans.ts (`residualScheduler`, `lookupResidualScheduler`, `lookupMembershipResidualScheduler` fields), packages/quereus/src/core/database-materialized-views-apply.ts (`runResidual` and its four call sites), packages/quereus/src/core/database-assertions.ts (`ResidualArtifacts`, residual pre-compile ~line 385, `executeResidualPerTuple`), packages/quereus/test/incremental/maintenance-cost.spec.ts, docs/incremental-maintenance.md (§ First consumer: AssertionEvaluator, step 4), docs/mv-maintenance.md (§ residual-recompute, § prefix-delete)
difficulty: medium
----

Reported from SiteCAD (its ticket `quereus-maintenance-residual-seeks-a-nullable-key`): a `prefix-delete` maintained table over `Entity` on the lamina module took 438–465 ms per one-row `Entity` update at 20,000 rows while lamina reported `Entity.id`'s NOT NULL as unverified (after every reopen and remote admission), vs 6–17 ms once verified.

## Background

A *residual* is the maintained body (MV / maintained table body, or an assertion's violation query) with a key filter injected onto one source `TableReferenceNode`, parameterized `:pk0..` (row key) or `:gk0..` (group key), compiled once and run per changed key tuple. `injectKeyFilter` (`planner/analysis/key-filter.ts`) builds the filter per key column:

- NOT NULL column: `col = :pk_i`
- nullable column: `(col IS NULL AND :pk_i IS NULL) OR col = :pk_i`

The nullable form never pushes to a module: `tryExtractOrBranches` (`planner/analysis/constraint-extractor.ts:731`) gives up on an OR when any branch has a residual part, and the `:pk_i IS NULL` conjunct names no column. So the residual plans as `Filter … over <full scan>` and every maintained write scans the source.

This is reachable on the memory module too: a grouped body `select cat, count(*) … group by cat` over a nullable, indexed `cat` builds the `'gk'` residual with the disjunctive form and scans instead of seeking `cat`'s index.

## Design

For a non-NULL parameter value the two forms are equivalent (`(col IS NULL AND false) OR col = :p` ≡ `col = :p`). They differ only when a key tuple component is NULL, where plain equality returns nothing and the NULL-safe form is required. So:

- Compile a **seek** variant: plain `col = :p_i` on every key column, whatever its nullability. Always present. Pushes as an index seek wherever the key is indexed.
- Compile a **null-key** variant: today's NULL-safe form. Present **only when** at least one key column on the target reference reads nullable (otherwise it is byte-identical to the seek variant — don't compile it twice).
- At dispatch, a key tuple with **no NULL component** runs the seek variant; a tuple with **any NULL component** runs the null-key variant (falling back to seek when no null-key variant exists — that is today's behaviour for NOT NULL keys).

Shared shapes, in `key-filter.ts`:

```ts
/** A key-filtered residual compiled per key-null shape. `seek` binds tuples with no NULL
 *  component; `nullKey` (present iff a key column reads nullable) binds the rest. */
export interface KeyedResidual<T> { seek: T; nullKey?: T }

/** Inject the key filter in both forms; null if the target reference was not found. */
export function injectKeyFilterVariants(block, targetRelationKey, keyColumns, paramPrefix): KeyedResidual<BlockNode> | null

/** Pick the variant a key tuple binds to. */
export function selectResidualVariant<T>(residual: KeyedResidual<T>, keyTuple: readonly SqlValue[]): T
```

`injectKeyFilter` keeps its current signature/behaviour (or becomes the internal helper taking a `nullSafe: boolean`); the variants function calls it twice. "Did not find the target" is detected the same way as today (rewritten === original).

Consumers:

- **MV / maintained tables:** `compileResidual` compiles both variants (same suppressed-rewrite optimize + emit for each) and returns a `KeyedResidual<Scheduler>` plus `cost`. `cost` (stamped into `sourceStats.residualExecutionCost`) is the **seek** variant's cost — it is the common case and what the residual↔rebuild crossover should judge. The plan fields `residualScheduler`, `lookupResidualScheduler`, `lookupMembershipResidualScheduler` change type to `KeyedResidual<Scheduler>` (rename to drop the `Scheduler` suffix if it reads better, e.g. `residual`). `runResidual` takes the `KeyedResidual<Scheduler>` and calls `selectResidualVariant` — the four call sites in `database-materialized-views-apply.ts` (forward, lookup, lookup membership, prefix-delete) all go through it, so dispatch stays in one place. The `compileResidual` caller at ~line 1175 (WHERE-stripped membership residual) gets the same treatment automatically.
- **Assertions:** `ResidualArtifacts` holds `KeyedResidual<Scheduler>` (drop or pair the `instruction` field — check its readers first); the pre-compile loop compiles both variants; `executeResidualPerTuple` selects per tuple.

Rejected alternatives (from the plan, keep for the reviewer):
- A parameter-only conjunct carried as a runtime guard — a new constraint shape every module must learn.
- A pushed null-safe equality (`col IS :p`) — a new operator in every module's planner.
- Simplifying the injected filter against the body's own `where e.id is not null` — fixes only bodies that say so.
- Per-NULL-pattern variants (`col IS NULL` for the null components, `col = :p` for the rest), compiled lazily at dispatch: would also seek for NULL-containing tuples, but needs compile-at-dispatch inside a running statement and up to 2^n variants. NULL key tuples are rare (a NULL group, or a PK whose NOT NULL is unverified but actually holds), so the null-key variant keeps today's scan cost. Record this as a `NOTE:` tripwire at `selectResidualVariant`: "a tuple with a NULL component runs the non-seekable NULL-safe form; if NULL-group maintenance shows up slow, compile per-null-pattern `col IS NULL` variants."

Also add a `NOTE:` at `compileResidual` (and the assertion pre-compile) that a nullable key costs two optimize+emit passes at plan build; if plan-build time on modules that report unverified NOT NULL becomes noticeable, compile the null-key variant lazily on first NULL tuple.

## Edge cases & interactions

- **All key columns NOT NULL:** only `seek` compiled; output plan identical to today. Verified by inspection (no `nullKey` built when no key column is nullable).
- **Mixed composite key** (some nullable, some not): seek variant is all-plain; null-key variant is today's mixed form. A tuple with a NULL only in a NOT NULL-declared column can't match any row under either form — unchanged from today. Inspection.
- **Tuple with a NULL component** (NULL group key; old/new image of a row whose nullable key is NULL): must run the null-key variant, or the residual silently returns nothing and the backing row/group is left stale (delete path) or never written (insert path). Covered by the sqllogic test below.
- **Group key moving into / out of the NULL group** on update: OLD ∪ NEW keys dispatch to different variants within one statement flush. Covered by the sqllogic test.
- **Degrade-to-rebuild crossover:** `residualExecutionCost` now reflects the seek; on a nullable indexed key the residual arm becomes much cheaper, so `shouldDegradeToRebuild` / strategy selection may pick the residual arm where it used to pick rebuild. That is the intended effect; check `test/incremental/maintenance-cost.spec.ts` and any strategy-choice expectations still pass, and update expectations only where they encoded the old scan cost.
- **Delta-aggregate fallback** reuses the forward residual (`applyForwardResidual`) — goes through `runResidual`, so it is covered. Inspection.
- **REPLACE-eviction cold path** (inline per-change apply, no statement batch) — also `runResidual`. Inspection.
- **Schema invalidation:** both variants live on the same plan object / `ResidualArtifacts` entry, so they are dropped together. Inspection.
- **Assertions with a nullable group key**: same selection per tuple; existing assertion tests over NULL-keyed groups must still pass (`yarn test`).
- **Store path:** run `yarn test:store` for the MV/assertion logic files touched if time allows; the plain-equality form is what the store module already seeks on for NOT NULL keys.

## Tests

- **Plan test** (in `test/incremental/maintenance-cost.spec.ts`, beside the stored-MaintenancePlan test, which already reads `materializedViewManager.rowTime.get('main.<mv>')`): two sources identical except that `cat` is `integer null` in one and `integer not null` in the other, each with an index on `cat` and the same rows (enough that a scan and a seek differ in cost), each with `select cat, count(*) as n from <src> group by cat` maintained. Expect `sourceStats.residualExecutionCost` of the nullable one to **equal** the NOT NULL one (both seek). Before the fix the nullable one is larger. If the arm chosen differs from `residual-recompute`/`delta-aggregate`, pick a body that lands on an arm that stamps `residualExecutionCost`.
- **sqllogic** (extend `test/logic/53-materialized-views-rowtime.sqllogic` if it already has a grouped section, else a new small section there): a grouped maintained body over a nullable `cat` with an index on it; insert rows with `cat` NULL and non-NULL; update a row from a non-NULL group into the NULL group and back; delete the last NULL-group row. After each step compare `select * from mv order by cat` to the body run directly (`select cat, count(*) … group by cat order by cat`). Before writing it, check whether an existing case already covers NULL-group insert/update/delete against the body — if so, add the index on the group column there instead of a new section.

No separate assertion test: the assertion path shares `injectKeyFilterVariants`/`selectResidualVariant` and existing assertion tests cover NULL-group violations.

## TODO

- Add `KeyedResidual<T>`, `injectKeyFilterVariants`, `selectResidualVariant` to `key-filter.ts` (with the NULL-tuple tripwire `NOTE:`); update its header comment.
- Change `compileResidual` / `CompiledResidual` to compile both variants; stamp the seek variant's cost; add the double-compile `NOTE:`.
- Retype the residual scheduler fields in `database-materialized-views-plans.ts` and update the builders that set them.
- Make `runResidual` take `KeyedResidual<Scheduler>` and select per tuple; update its four call sites.
- Apply the same to `database-assertions.ts` (`ResidualArtifacts`, pre-compile loop, `executeResidualPerTuple`).
- Update `docs/incremental-maintenance.md` step 4 (seek variant + null-key variant, chosen per tuple) and the residual description in `docs/mv-maintenance.md` (§ residual-recompute's "compiled once into a cached scheduler" sentence; § prefix-delete's mention of the residual) — one or two sentences, no new section.
- Write the plan test and the sqllogic case; confirm the plan test fails without the fix (nullable cost larger).
- `yarn build`, `yarn lint` (quereus), `yarn test`.
