description: A storage backend placed behind the transaction-isolation layer can appear to support schema changes it does not support, so creating a unique index on it reports success while no index exists and duplicate values are accepted without any error.
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/isolation-module.ts          # constructor (l.226-308) already mirrors 8 hooks; convert the always-defined methods at l.761 getMappingAdvertisements, l.783 beginSchemaBatch, l.791 endSchemaBatch, l.807 notifyLensDeployment, l.823 onRegister, l.838 assertCatalogObjectPersistable, l.1354 createIndex, l.1481 dropIndex, l.1658 alterTable; drop the silent returns in createIndexAndForward (l.1366, ~l.1385) and dropIndexAndForward (l.1492, ~l.1504) and the wrapper's own refusal in alterTableAndOverlays (l.1670, l.1677-1682)
  - packages/quereus-isolation/src/isolated-table.ts            # createIndex (l.2402) and dropIndex (l.2407) call the module hooks that become optional; make them optional fields wired in the constructor next to getStatistics/saveStatistics (l.132-133, l.189-192)
  - packages/quereus-isolation/src/hook-policy.ts               # new file: the per-hook policy record described below
  - packages/quereus-isolation/src/index.ts                     # export the policy record and its types
  - packages/quereus-isolation/test/partial-hook-module.ts      # new file: test backend that lacks chosen optional hooks
  - packages/quereus-isolation/test/hook-parity.spec.ts         # new file: the parity tests and the structural test
  - packages/quereus-isolation/test/isolation-layer.spec.ts     # ~55 direct calls of hooks that become optional (iso.alterTable, isoShared.alterTable, memIso.alterTable, iso.createIndex ~l.4310, iso.dropIndex ~l.4461, isolatedModule.beginSchemaBatch/endSchemaBatch/notifyLensDeployment/getMappingAdvertisements l.4658-4756); PositionedIsolationModule (l.3601-3616) overrides alterTable as a method; three tests pin the always-defined forwards (~l.4666, ~l.4715, ~l.4751)
  - packages/quereus/src/vtab/module.ts                         # VirtualTableModule doc comment (interface at l.147): add the rule for wrapper modules; no signature change
  - docs/module-capabilities.md                                 # surface inventory rows (l.40-54), the wrapper note (l.63), § Recommended capability-negotiation pattern (l.243-255)
  - docs/schema-undo-plan.md                                    # l.114 and l.121 state that the wrapper always defines the batch and alter hooks
  - packages/quereus-isolation/README.md                        # "Transparent hook forwarding" paragraph (l.136)
difficulty: medium
repro: verified
----
<!-- resume-note -->
RESUME: A prior agent run on this ticket did not complete.
  Prior run: 2026-12-10T07:00:11.350Z (agent: claude)
  Log file: C:\Projects\quereus\tickets\.logs\bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes.implement.2026-12-10T07-00-11-347Z.log
Read the log to see what was done. Resume where it left off.
If the prior run hit a timeout or repeated error, be cautious not to rush into the same situation.
<!-- /resume-note -->

# The isolation wrapper claims schema-change support its wrapped backend does not have

## Terms

*Backend*: a virtual-table module that stores rows. *Wrapper*: `IsolationModule` in `@quereus/isolation`, a module that is registered in place of a backend and adds read-your-own-writes transactions on top of it. *Bare*: the backend registered directly, with no wrapper. *Optional hook*: a method of the engine's module interface (`VirtualTableModule`) that a module may leave out. The engine reads the presence of an optional hook as the statement "this module supports that operation"; for example `SchemaManager.createIndex` refuses with "does not support CREATE INDEX" when the registered module has no `createIndex`. *Phantom index*: an index listed in the catalog that the backend never built.

## What is wrong

The wrapper defines several optional hooks as ordinary methods, so they are always present, and each one forwards to the backend only if the backend has the hook. The engine sees the hook on the wrapper, concludes the operation is supported, and calls it. When the backend lacks the hook the wrapper either returns silently (`createIndex`, `dropIndex`), raises a refusal of its own with different wording and wider reach than the engine's (`alterTable`), or simply exists and changes an engine decision that is taken from presence alone (`beginSchemaBatch` / `endSchemaBatch`).

The reported case: `create unique index` on a wrapped backend that has no `createIndex` returns success, the catalog records a unique index, and nothing enforces it.

## Reproduction (run, current tree)

Route used, since nothing may be written into the checkout: a scratch spec that imports the engine from `file:///C:/Projects/quereus/packages/quereus/dist/src/index.js` and the wrapper from `file:///C:/Projects/quereus/packages/quereus-isolation/src/index.ts` (the wrapper's source resolves `@quereus/quereus` to that same built copy, so both sides share one engine; checked with `new IsolationModule({ underlying: new MemoryTableModule() }).overlayModule instanceof MemoryTableModule`), run from the repository root with `node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js <spec>`. Inside the repository the new spec uses ordinary package imports and the isolation package's own test script.

The backend is a plain object that delegates `create`, `connect`, `destroy`, `getCapabilities` and `getBestAccessPlan` to an inner `MemoryTableModule` and copies only the optional hooks the case wants. `MemoryTable` instances have `createIndex` / `dropIndex` of their own and the wrapper prefers the instance hook, so the fixture returns each table through a `Proxy` that hides those two when the module-level hook is omitted. Without that proxy the wrapper really builds the index and the silent return is never reached.

Case A, backend lacks `createIndex` and `dropIndex`; script `create table t (id integer primary key, c text) using m; create unique index ix on t(c); insert into t values (1, 'a'); insert into t values (2, 'a'); select * from t order by id`:

- bare: the index statement fails with `Virtual table module 'm' for table 't' does not support CREATE INDEX. (at line 1, column 27)` (code 1); the catalog lists no index.
- wrapped: the index statement returns ok, both inserts return ok, the select returns `[[1,"a"],[2,"a"]]`, and the catalog lists index `ix` (unique) and a unique constraint derived from it.

Further effects of the phantom index on current code: `select count(*) from (select distinct c from t)` returns `[[2]]` although there is one distinct value, because the planner trusts the catalog's unique constraint and removes the `distinct`; a backend that plans from the catalog's index list fails reads with `Secondary index 'ix' not found`.

Case B, backend lacks `alterTable`:

- bare: `alter table t rename column c to cc` succeeds (the engine renames in the catalog only); `alter table t add constraint ck check (id > 0)` succeeds (the engine validates and enforces it itself); add column, drop column, alter column, rename constraint, drop constraint and non-check `add constraint` each fail with code 30 and the engine's text, for example `Module for table 't' does not support ALTER TABLE ADD COLUMN`.
- wrapped: every arm fails with code 30 `Underlying module does not support ALTER TABLE for 'main.t'`, including the two that succeed bare.

Case F, `apply schema` changing a primary key on a table whose module cannot re-key in place: succeeds when the only other registered module is a bare `MemoryTableModule`; with `IsolationModule(MemoryTableModule)` merely registered under another name it fails with `apply schema cannot change the primary key of table 't': module 'stub' cannot re-key in place, … or a module able to refuse the commit. …`. No bundled module defines the batch hooks; the wrapper is the only definer in the tree.

Simulating the fix by shadowing each missing hook with `undefined` on the wrapper instance made cases A, B and F identical to bare, statement by statement and in the catalog.

## Root cause

Sites, all verified against the current tree:

- Wrapper, always-defined optional hooks in `packages/quereus-isolation/src/isolation-module.ts`: `getMappingAdvertisements` (l.761), `beginSchemaBatch` (l.783), `endSchemaBatch` (l.791), `notifyLensDeployment` (l.807), `onRegister` (l.823), `assertCatalogObjectPersistable` (l.838), `createIndex` (l.1354), `dropIndex` (l.1481), `alterTable` (l.1658), `renameTable` (l.1917).
- Engine, presence readers: `SchemaManager.createIndex` (`packages/quereus/src/schema/manager.ts` l.2824) and `dropIndex` (l.3079); `packages/quereus/src/runtime/emit/alter-table.ts` l.495-509 (rename column), l.774, l.1373, l.1453, l.1532, l.1667 (the `alterTable` arms), l.2045 (primary-key change), l.2279 and l.2294 (`assertModuleCanRebuild`); `packages/quereus/src/runtime/emit/add-constraint.ts` l.70 and l.175; `packages/quereus/src/runtime/emit/schema-declarative.ts` l.574 (`rebuildWouldBeOnlyEffect` reads `endSchemaBatch`) and l.691 (`refuseCertainRebuild` reads `alterTable`); `packages/quereus/src/runtime/stale-catalog-guard.ts` l.43.

The wrapper already has the right pattern for eight other hooks (`getBackingHost`, `normalizeCreateSchema`, `getRowCount`, `alterTags`, `createBacking`, and the three attach hooks): the constructor captures the backend's hook and assigns the wrapper's own property only when the backend has it. The hooks above were never moved to that pattern.

## Design

### The invariant

*Parity*: for every schema-change statement, a backend behind the wrapper gives the same accept-or-refuse outcome, the same error code and text, and the same resulting catalog as that backend registered bare. Scope: parity is stated for statements run with nothing staged in the wrapper. With rows staged in an open transaction the wrapper may additionally refuse or report extra row states; that is the wrapper's own job and is unchanged here.

### Mechanism

Each hook in the table below marked "mirrors" becomes an optional instance property of the wrapper, assigned in the constructor only when the wrapped module has that hook, using the idiom already in the constructor: capture `this.underlying.<hook>`, test it, assign a closure. For the three hooks with a body of their own (`createIndex`, `dropIndex`, `alterTable`) the closure passes the captured backend function into the existing private method (`createIndexAndForward`, `dropIndexAndForward`, `alterTableAndOverlays`), which then has no "backend lacks the hook" branch: delete the two silent returns and the wrapper's `UNSUPPORTED` throw. The constructor is already long; put the new wiring in small private methods called from it, grouped by purpose (index hooks, alter hook, lifecycle forwards).

Presence follows the **module-level** hook, because that is what the engine tests. Inside `createIndexAndForward` / `dropIndexAndForward` keep today's dispatch, which prefers the connected table instance's own hook and otherwise uses the captured module-level one. No bundled backend has an instance-level index hook without the module-level one (`MemoryTableModule` has both, `StoreModule` has only the module-level one).

`IsolatedTable.createIndex` / `dropIndex` call the module hooks. Make them optional fields assigned in the `IsolatedTable` constructor only when `isolationModule.createIndex` / `dropIndex` exist, as `getStatistics` / `saveStatistics` already are. The engine never calls these instance hooks; they matter when one wrapper wraps another, and there the outer wrapper must see the same presence as the engine does.

### The policy record

New file `packages/quereus-isolation/src/hook-policy.ts` holding one record that classifies every optional member of the engine's module interface:

```ts
type Module = VirtualTableModule<VirtualTable>;
export type OptionalModuleMember = { [K in keyof Module]-?: undefined extends Module[K] ? K : never }[keyof Module];
export type WrapperHookPolicy = 'mirrors' | 'own' | 'hidden';
export const WRAPPER_HOOK_POLICY: Readonly<Record<OptionalModuleMember, WrapperHookPolicy>> = { /* one entry per member */ };
```

`mirrors`: present on the wrapper exactly when the wrapped module has it. `own`: always present because the wrapper does work of its own there. `hidden`: never present. Because the record's key type is computed from the engine interface, adding an optional hook to the engine stops the isolation package compiling until someone classifies it. The structural test below iterates the record, so a `mirrors` entry that is not actually mirrored fails. This is the part that covers the class rather than the reported instance. (The interface has 27 optional members today; if the mapped type does not resolve as sketched under the package's compiler options, keep the idea and adjust the type, not the coverage.)

### Per-hook decisions

| Hook | Engine when absent | Wrapper today when the backend lacks it | Decision |
| --- | --- | --- | --- |
| `createIndex` | refuses `create index`; a primary-key rebuild is refused if the table has user indexes | returns silently, catalog gains a phantom index | mirrors; nothing of the wrapper's own is lost |
| `dropIndex` | drops from the catalog only | returns silently; outcome already equal to bare | mirrors, for uniformity |
| `alterTable` | catalog-only `rename column`; engine-side `add constraint … check`; primary-key change by rebuild; every other arm refused with a sited `UNSUPPORTED` | raises its own `UNSUPPORTED` for every arm | mirrors |
| `beginSchemaBatch`, `endSchemaBatch` | per-statement commits; `apply schema` may rebuild a primary key | pure forwards, but presence makes `apply schema` refuse the rebuild in the whole database | mirrors |
| `getMappingAdvertisements`, `notifyLensDeployment`, `onRegister`, `assertCatalogObjectPersistable` | no-op or name-match fallback | pure forwards; no outcome differs today | mirrors, so the always-present set is exactly the hooks with work of their own |
| `getBackingHost`, `normalizeCreateSchema`, `getRowCount`, `alterTags`, `createBacking`, `ensureBackingForAttach`, `retireBackingForAttach`, `discardBackingForAttach` | (various) | already mirrored | mirrors (record only) |
| `renameTable` | catalog-only rename; a primary-key rebuild is refused | forwards if present, and always re-keys the wrapper's own name-keyed state | `own` in this ticket; see the follow-up below |
| `finalizeRename` | nothing; called unconditionally, never read as a capability | plain forward | `own` in this ticket (left as is) |
| `getCapabilities` | defaults | adds `isolation` / `savepoints` to the backend's answer | own |
| `getBestAccessPlan` | sequential-scan fallback | fabricates a default full-scan plan | own; a planning route, not a schema-change capability, and both routes return the same rows |
| `restorableRowStates` | none | reports the overlay's rollback states | own |
| `concurrencyMode`, `costProfile`, `readCommittedSnapshot` | read as values, not by presence | derived or forwarded values | own |
| `supports`, `scanSnapshotIsolation` | fallback | not defined | hidden |

### Rejected alternatives

- A declared capability flag on `ModuleCapabilities` that the engine would consult instead of presence. It would add a second signal for operations the engine already negotiates by presence at more than a dozen sites, every backend would have to set it, and the wrapper would still have to compute it from the backend's presence. `docs/module-capabilities.md` prefers declared values for new contract points; these are existing ones.
- The wrapper raising its own "does not support CREATE INDEX". It duplicates engine wording that then drifts, and it does not help the sites that read presence without calling (`assertModuleCanRebuild`, `rebuildWouldBeOnlyEffect`, `add-constraint.ts` l.70).
- A new generic helper that installs mirrored hooks from a list. Eight hooks already use the capture-test-assign idiom in the constructor; a helper would leave two idioms side by side and lose the per-hook typing. The policy record plus the structural test give the uniformity a helper was meant to give.
- Mirroring `renameTable` here. Hiding it without replacement loses staged rows from view until commit (measured). The replacement is a change to rename handling with its own tests, so it is a separate ticket.

### Follow-up, already drafted

`debt-alter-pk-guard-blind-to-wrapper-modules` (implement stage, `prereq:` this ticket) mirrors `renameTable`, moves the wrapper's rename bookkeeping to `finalizeRename`, and flips the `renameTable` entry of the policy record to `mirrors`. After this ticket alone, `alter table … alter primary key` on a wrapped backend that lacks both `alterTable` and `renameTable` still passes the engine's guard and leaves the table unreadable, exactly as today; this ticket neither fixes nor worsens that.

### Behaviour changes

- `create index` on a wrapped backend with no index support is refused with the engine's error instead of creating a phantom index.
- A wrapped backend with no `alterTable` now accepts `rename column` and `add constraint … check` (handled by the engine, as bare) and refuses the other arms with the engine's text instead of `Underlying module does not support ALTER TABLE for …`. A host that relied on the wrapper refusing those two statements sees them succeed.
- `apply schema` no longer refuses a one-step primary-key rebuild merely because the wrapper is registered. That includes databases using the isolated store module, since the store defines no batch hooks.
- Code that calls these wrapper hooks directly must handle their absence; a subclass that overrides one as a method must instead wrap the property in its constructor (a prototype method is shadowed by the instance property).
- A database that already holds a phantom index keeps it: the catalog still lists it, nothing enforces it, and the two effects under "Reproduction" continue until it is dropped. `drop index` keeps working (catalog-only when the wrapper has no `dropIndex`; forwarded when the backend has `dropIndex` but no `createIndex`). `create index if not exists` naming the phantom now fails like bare, because the engine checks support before it checks existence. On a backend that cannot re-key in place, a primary-key change of a table holding a phantom is refused until the phantom is dropped (`assertModuleCanRebuild`, by inspection). Only a backend that persists its catalog can carry a phantom across a restart. No migration is attempted: the engine cannot tell a phantom from a real index.

## Edge cases & interactions

- Instance-level index hook without a module-level one: bare refuses; wrapped today really builds the index (second insert fails `UNIQUE constraint failed: t (c)`); with the hook hidden, refused like bare. Run (case A3).
- Phantom created before the fix, then hooks hidden: inserts still accepted, `drop index ix` succeeds and the catalog's index list is empty, `create unique index if not exists ix` gives the engine's refusal. Run (case A2).
- Backend lacks only `dropIndex`: bare and wrapped already agree (catalog-only drop, backend keeps enforcing) and agree after hiding. Run (case E).
- Rows staged in an open transaction on a backend with no `alterTable`, hook hidden: catalog-only `rename column`, engine-side check constraint (staged violators are judged: `CHECK constraint failed: ck2 — existing rows in 't' violate the constraint`), commit, and an autocommit primary-key rebuild (rows kept) all match bare. Run. Overlay rows are positional, so a catalog-only column rename needs no overlay migration.
- `stale-catalog-guard.ts` l.43 skips its check when the registered module has no `alterTable`; with the hook hidden it skips for a wrapped backend exactly as for the bare one. Covered by the staged-rows run above.
- Materialized-view maintenance (`materialized-view-helpers.ts` l.1456, l.2937, l.3127, l.3769), `lens-compiler.ts` l.1757 and `database.ts` l.1426 refuse when `alterTable` is absent. Today a wrapped backend without it passes those checks and then hits the wrapper's refusal; after the change it is refused at the check, as bare. By inspection only, not run.
- `anyModuleCanVeto` (`schema/catalog-persistability.ts` l.210) reads presence of `assertCatalogObjectPersistable` to skip work; mirroring only lets it skip more often. By inspection.
- Wrapper over wrapper: the inner wrapper's presence now equals its backend's, and the outer wrapper mirrors the inner. By inspection; covered structurally by the record test if a nested case is added to it.
- `PositionedIsolationModule` in `isolation-layer.spec.ts` (l.3601-3616) overrides `alterTable` as a method and calls `super.alterTable`. With an instance property in the base this no longer compiles (TypeScript rejects a method overriding a property) and would not run if it did. Rework it to capture `this.alterTable` in its constructor and reassign a wrapping closure. No source file in any package subclasses `IsolationModule`; searched.
- The isolated store module (`packages/quereus-store/src/common/isolated-store.ts`) only constructs the wrapper; `StoreModule` has all of `createIndex`, `dropIndex`, `alterTable`, `renameTable`, so its presence set is unchanged except for the batch hooks. `apply schema` primary-key rebuild on a store table was not run; `yarn test:store` is the check.
- Open tickets touching the same code: `feat-index-tag-verbs-reach-the-owning-module` adds a module hook and will be forced by the record to classify it; `debt-oversized-source-files` lists `isolation-module.ts`, which is one reason the record goes in a new file; `feat-connection-adopts-another-connections-schema-change` and `feat-isolation-overlay-fast-paths` edit other parts of the wrapper. None changes the hooks converted here.

## Tests

All in `packages/quereus-isolation/test/`. A logic-file test is not possible: the cases need a custom module and the isolation package.

Fixture `partial-hook-module.ts`: `makePartialHookModule({ omit, keepInstanceIndexHooks? })` as described under "Reproduction" (the engine package's `makeNoAlterModule` lives in that package's test directory and cannot be imported here). Helpers in the spec: run a script against a fresh database and return, per statement, `ok` or code plus message, and for selects the rows; a catalog fingerprint (column names, primary key, index names with uniqueness, unique-constraint names, check names); `assertParity(omit, statements)` that runs the script once bare and once wrapped and deep-compares both lists and the fingerprint.

`hook-parity.spec.ts`:

- "create unique index on a backend without index support is refused, wrapped as bare": case A script. Expected: parity holds, and separately the wrapped result of the index statement contains `does not support CREATE INDEX` and the fingerprint lists no index. Fails today.
- "a backend with only an instance-level index hook is refused, wrapped as bare": case A3. Fails today.
- "alter table arms on a backend without alterTable, wrapped as bare": one script covering rename column, add check constraint, add column, drop column, alter column, rename constraint, drop constraint. Expected: parity, with the first two `ok`. Fails today.
- "drop index on a backend without dropIndex, wrapped as bare": case E. Passes today; it guards the conversion of `dropIndex`.
- "apply schema may rebuild a primary key while a wrapped module without batch hooks is registered": case F script. Expected: the outcome with `IsolationModule(MemoryTableModule)` registered under another name equals the outcome with a bare `MemoryTableModule` registered there (`ok`, primary key `c`, both rows kept). Fails today.
- "every mirrored hook is present exactly when the wrapped module has it": for each `mirrors` key of `WRAPPER_HOOK_POLICY`, a wrapper over a backend object with only the required members has `undefined` there, and a wrapper over a backend object carrying a no-op function under every `mirrors` key has a function there; each `hidden` key is `undefined` in both. Construction only, no database. This replaces the three tests in `isolation-layer.spec.ts` that pin the old always-defined behaviour ("returns [] when the underlying module does not implement the hook" ~l.4666, "no-ops when the underlying module does not implement the batch hooks" ~l.4715, "notifyLensDeployment no-ops when the underlying omits the hook" ~l.4751); delete those.

In `isolation-layer.spec.ts`, the direct calls of converted hooks need a non-null assertion (the backends there have the hooks); no assertion in those tests changes.

## Docs

- `packages/quereus/src/vtab/module.ts`, doc comment of `VirtualTableModule`: add a short "Wrapper modules" paragraph. Rule: a module that wraps another must expose each optional hook only when the wrapped module has it, unless the wrapper does work of its own in that hook, in which case the hook must behave for a backend lacking it exactly as the engine does when the hook is absent; a wrapper must never accept an operation by doing nothing. Point to the isolation package's policy record as the worked example.
- `docs/module-capabilities.md`: in the surface inventory set the isolation column to "mirrors the underlying" for `createIndex` / `dropIndex` (keep "instance-level preferred"), `alterTable` (drop "throws if underlying lacks"), the batch hooks, `notifyLensDeployment`, `onRegister`, `assertCatalogObjectPersistable`, `getMappingAdvertisements`; correct the store column of the batch-hook row, which shows a tick although the store defines neither hook; rewrite the note at l.63 so it lists which hooks are mirrored, which are the wrapper's own, and which are hidden, and names the policy record; add the wrapper rule above as a new numbered rule in § Recommended capability-negotiation pattern, stating the parity invariant with its scope.
- `docs/schema-undo-plan.md`: l.114, replace "so a rebuild is refused in any database with the isolation module registered" with the fact that the wrapper has the batch hooks only when its wrapped module does; l.121, replace "The isolation wrapper always defines the hook, so it takes this route" likewise for `alterTable`.
- `packages/quereus-isolation/README.md`, "Transparent hook forwarding": say that every forwarded hook except `getBestAccessPlan` is present only when the underlying has it, and add `createIndex`, `dropIndex`, `alterTable` to the list.
- `docs/invariants.md` is at 11,993 words (`wc -w`) against a 12,000-word cap enforced by `yarn docs:check`, and `tickets/blocked/invariant-register-outgrows-word-cap.md` collects entries waiting for room under headings of the form "… invariant drafted but held back for room". Do not add to the register; add a section "Module invariant drafted but held back for room" to that blocked ticket with the parity invariant (statement, scope, enforcing test `hook-parity.spec.ts`). Do not grow `docs/module-authoring.md` (11,503 words).

## TODO

- Add `packages/quereus-isolation/src/hook-policy.ts` with the types and the record (27 entries, classified as in the table; `renameTable` and `finalizeRename` are `own`), and export it from `src/index.ts`
- In `isolation-module.ts`, convert `createIndex`, `dropIndex`, `alterTable` to optional properties wired in the constructor, passing the captured backend hook into the existing private bodies; remove the two silent returns and the wrapper's `UNSUPPORTED` throw
- Convert `beginSchemaBatch`, `endSchemaBatch`, `getMappingAdvertisements`, `notifyLensDeployment`, `onRegister`, `assertCatalogObjectPersistable` the same way; keep each hook's existing doc comment on the property
- Leave `getBestAccessPlan` as is and add above it: `NOTE: always defined, with a fabricated full-scan plan when the underlying has none. The engine's own fallback returns the same rows, so parity of results holds; if a site ever reads presence of getBestAccessPlan as a capability, mirror it and reclassify it in hook-policy.ts.`
- In `isolated-table.ts`, turn `createIndex` / `dropIndex` into optional fields assigned in the constructor only when the module hooks exist
- Add `test/partial-hook-module.ts` and `test/hook-parity.spec.ts` with the six tests above; confirm the four marked "fails today" fail before the source change
- In `isolation-layer.spec.ts`: add non-null assertions at the direct hook calls, rework `PositionedIsolationModule`, delete the three obsolete tests
- Update `module.ts` doc comment, `docs/module-capabilities.md`, `docs/schema-undo-plan.md`, the isolation README; append the held-back invariant entry to the blocked register ticket
- Run `yarn build`, `yarn typecheck`, `yarn lint`, `yarn docs:check`, `yarn workspace @quereus/isolation test`, `yarn workspace @quereus/store test`, then `yarn test`; run `yarn test:store` once because the batch-hook change reaches store-backed `apply schema`
