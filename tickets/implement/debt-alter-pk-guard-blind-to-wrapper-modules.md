description: Changing a table's primary key on a storage backend that cannot rename tables is correctly refused when the backend is used directly, but goes ahead when the same backend sits behind the transaction-isolation layer, leaving the table unreadable.
prereq: bug-isolation-create-index-succeeds-when-wrapped-backend-has-no-indexes
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/isolation-module.ts          # renameTable (l.1917) always defined, forwards conditionally then re-keys the wrapper's own state (l.1940-1966); finalizeRename (l.1976) plain forward; reconnectUnderlyingAfterRename (l.2002); removeUnderlyingState (l.398)
  - packages/quereus-isolation/src/hook-policy.ts               # created by the prerequisite; flip the renameTable entry from own to mirrors
  - packages/quereus-isolation/test/partial-hook-module.ts      # created by the prerequisite; add the name-independent backend
  - packages/quereus-isolation/test/hook-parity.spec.ts         # created by the prerequisite; add the two tests below
  - packages/quereus/src/runtime/emit/alter-table.ts            # read only: runRenameTable (l.258) tests renameTable at l.312 and calls finalizeRename unconditionally at l.413; assertModuleCanRebuild (l.2278) tests renameTable at l.2279
  - packages/quereus/src/vtab/module.ts                         # doc comments of renameTable (l.663) and finalizeRename (l.684)
  - docs/module-capabilities.md                                 # surface inventory rows for renameTable and finalizeRename (isolation column), wrapper note (l.63)
  - docs/design-isolation-layer.md                              # the renameTable() bullet (l.173-186)
difficulty: medium
repro: verified
----

# A wrapped backend that cannot rename tables still gets its primary key rebuilt

Promoted from backlog with its design settled: the fix-stage research for the prerequisite ticket covered the whole class of hooks the wrapper always defines, and this is the one hook that needed more than hiding. The prerequisite establishes the rule and the machinery; this ticket applies them to `renameTable`.

## Terms

*Backend*, *wrapper* (`IsolationModule`), *bare*, *optional hook*, *parity* and *policy record* (`WRAPPER_HOOK_POLICY` in `packages/quereus-isolation/src/hook-policy.ts`) are as defined in the prerequisite ticket. *Rebuild*: when a module cannot change a primary key in place, the engine creates a shadow table with the new key, copies the rows, drops the original and renames the shadow over it; this needs the module's `renameTable`. *Overlay*: the wrapper's per-connection table of rows staged by an open transaction, kept in maps keyed by table name. *Rename bookkeeping*: the wrapper's own work on a rename, which is to drop its cached handle for the old name, re-key the overlay maps to the new name, and reconnect the backend under the new name when an overlay was carried across.

## What is wrong

`assertModuleCanRebuild` (`packages/quereus/src/runtime/emit/alter-table.ts` l.2278) refuses a rebuild when the registered module has no `renameTable` (l.2279). The wrapper defines `renameTable` as an ordinary method (l.1917), so the check always passes for a wrapped backend, whether or not the backend can rename.

## Reproduction (run, current tree)

Same route as the prerequisite ticket (scratch spec, engine from the built `dist`, wrapper from source, `node --import ./packages/quereus/register.mjs node_modules/mocha/bin/mocha.js <spec>` from the repository root). Backend: a plain object delegating to an inner `MemoryTableModule` with neither `alterTable` nor `renameTable`. Script: `create table t (id integer primary key, c text) using m; insert into t values (1, 'a'); alter table t alter primary key (c); select * from t`.

- bare: the alter fails with code 30, `Module 'm' does not support ALTER PRIMARY KEY on table 't': it cannot re-key in place (…) without 'renameTable' the module would keep the rows under the shadow name and the rebuilt table could not be opened.`; the select still returns the row.
- wrapped: the alter returns ok and the catalog shows primary key `c`; the select fails with `Module 'm' connect failed for table 't': Memory table definition for 't' not found. Cannot connect.`

The same result is expected after the prerequisite lands, since it leaves `renameTable` always defined (that intermediate state was not run). Shadowing `renameTable` with `undefined` on the wrapper instance made the wrapped run identical to bare.

## Why hiding the hook is not enough

When the engine finds no `renameTable` it performs a catalog-only rename (`runRenameTable`, l.312). A backend whose storage does not depend on the table name is entitled to omit the hook, and for such a backend a rename is a real, working operation. The wrapper, however, has name-keyed state of its own, and today its rename bookkeeping lives inside `renameTable`. Measured with a backend that files each table under a `store` argument instead of its name (`create table t (…) using m(store = 's1')`) and the script: create, `insert` row 1, `begin`, `insert` row 2, `alter table t rename to u`, `select * from u`, `insert` row 3, `select * from u`, `commit`, `select * from u`:

- bare, and wrapped today: `[[1,"committed"],[2,"staged"]]`, then all three rows, then all three rows after commit.
- wrapped with `renameTable` only hidden: `[[1,"committed"]]` after the rename and rows 1 and 3 after the next insert; row 2 reappears only at commit. A transaction cannot see its own write.
- wrapped with `renameTable` hidden and the bookkeeping run from `finalizeRename`: identical to bare.

## Design

`renameTable` becomes an optional property assigned in the constructor only when the wrapped module has `renameTable`, like the hooks converted by the prerequisite. Its body is today's: read the pre-rename catalog entry, forward to the backend, then run the rename bookkeeping.

Extract the bookkeeping into one private method, `adoptRename(db, schemaName, oldName, newName, catalogEntry)`: `removeUnderlyingState` for the old name, `rekeyConnectionScopedMap` over `connectionOverlays`, and `reconnectUnderlyingAfterRename` when at least one overlay moved. The long comment explaining why `preOverlaySavepoints` is not re-keyed moves with it.

`finalizeRename` stays always defined and gains one branch: when the wrapped module has no `renameTable`, call `adoptRename` first, passing the catalog entry found under the **new** name (the engine has swapped the catalog by then, and that entry carries the module name and arguments the reconnect needs); then forward to the backend's `finalizeRename` if it has one, as today. The engine calls `finalizeRename` unconditionally at the end of every rename (l.413) and no site reads its presence as a capability, so keeping it always defined changes no engine decision. In the policy record `finalizeRename` stays `own` and `renameTable` becomes `mirrors`.

Exactly one of the two hooks runs the bookkeeping for any given rename: `renameTable` when the backend has it, `finalizeRename` otherwise.

### Rejected alternatives

- Hide `renameTable` and do nothing else. Breaks read-your-own-writes across a rename, as measured above.
- Keep `renameTable` always defined and teach `assertModuleCanRebuild` to look through wrappers, or add a declared "can rename" capability as the backlog ticket suggested. Either adds a second signal for one site, while every other hook is now settled by presence on the wrapper; and the rule the prerequisite documents for third-party wrappers would then have an exception in the bundled wrapper.
- Run the bookkeeping from the schema-change notifier instead of `finalizeRename`. The listener is synchronous and the reconnect is not, and the wrapper would need a subscription whose lifetime it does not otherwise manage.

## Edge cases & interactions

- Backend has `renameTable` (memory, store): the path is today's, with the bookkeeping moved into a method. The existing rename tests in `isolation-layer.spec.ts` (ten `rename to` statements, several with staged rows and savepoints) cover it; none calls the hook directly, so none needs editing. Not re-run here.
- Backend lacks `renameTable` and keys its storage by name (the memory-delegating fixture): bare, wrapped today and wrapped with the hook hidden all leave the table unreadable under the new name. Parity holds; that is the backend's own defect. Run (case D).
- Between the catalog swap and `finalizeRename` the wrapper's maps are still keyed by the old name while the catalog says the new one. The only work the engine does in that window is `propagateTableRename` (l.2645), which rewrites dependent definitions and reads no rows of the renamed table. By inspection; record it in the code as a `NOTE:` (text in the TODO).
- A rename that fails during propagation: on the new route the wrapper has not yet touched its state, so it still matches the old name. On the existing route (backend has `renameTable`) nothing changes. By inspection, not run.
- Primary-key rebuild on a wrapped backend with `renameTable`: the rebuild calls the wrapper's `renameTable` for the shadow table as today. The staged-rows run in the prerequisite ticket covers an autocommit rebuild behind the wrapper with rows kept.
- Rename inside an explicit transaction is permitted by the default transaction policy, which is why the staged-rows case is reachable. Run.
- Wrapper over wrapper: the outer wrapper sees the inner one's `renameTable` only when the innermost backend has it; each level runs its own bookkeeping from whichever hook applies. By inspection.
- Open tickets on the same code: `feat-connection-adopts-another-connections-schema-change` and `feat-isolation-overlay-fast-paths` touch other parts of the wrapper; `debt-oversized-source-files` lists `isolation-module.ts` (this ticket adds one short method and removes nothing). The backlog ticket this replaces cited `capabilities.ts`; no change is made there.

## Tests

Both in `packages/quereus-isolation/test/hook-parity.spec.ts`, using the prerequisite's `assertParity` helper.

- "alter primary key on a backend with neither alterTable nor renameTable is refused, wrapped as bare": the reproduction script. Expected: parity; the alter result has code 30 and contains `without 'renameTable'`; the final select returns the row; the catalog's primary key is still `id`. Fails before this change. This is the coverage test the backlog ticket asked for.
- "a rename with rows staged keeps them visible on a backend without renameTable, wrapped as bare": the ten-statement script above against the name-independent backend. Expected: parity, with `[[1,"committed"],[2,"staged"]]` at the first select and all three rows at the second and third. Passes before this change; it fails if `renameTable` is mirrored without moving the bookkeeping, which is the mistake this ticket is most likely to invite.

Fixture addition in `partial-hook-module.ts`: `makeNameIndependentModule()`, a plain object over an inner `MemoryTableModule` that creates and connects every table under the value of its `store` argument (read from the connect options or from the table schema's module arguments) instead of the table name, forwards `alterTable` after the same translation, and has no `renameTable`.

The structural test from the prerequisite picks up `renameTable` automatically once its policy entry is `mirrors`.

## Docs

- `packages/quereus/src/vtab/module.ts`: in the `finalizeRename` comment add that the hook is also where a wrapper module moves its own name-keyed state when the module it wraps has no `renameTable`, and that the engine calls it for every rename whether or not `renameTable` exists; in the `renameTable` comment, after "modules that persist data keyed by the table name must implement this hook", add that the engine refuses a primary-key rebuild for a module without it.
- `docs/module-capabilities.md`: isolation column of the `renameTable` row becomes "mirrors the underlying; re-keys its maps", of the `finalizeRename` row "always present: forwards, and re-keys its maps when the underlying has no `renameTable`"; move `renameTable` from the wrapper's own list to the mirrored list in the note the prerequisite rewrote.
- `docs/design-isolation-layer.md`, the `renameTable()` bullet: describe the bookkeeping as one step that runs from `renameTable` when the underlying has that hook and from `finalizeRename` otherwise, and note which catalog entry each route reads (pre-rename under the old name; post-rename under the new name). The document is at 10,319 words; keep the edit about length-neutral.

## TODO

- Extract `adoptRename` from `renameTable` in `isolation-module.ts`, moving the `preOverlaySavepoints` comment with it
- Convert `renameTable` to an optional property wired in the constructor when the wrapped module has the hook
- Give `finalizeRename` the branch for a wrapped module without `renameTable`, with this comment above it: `NOTE: when the underlying has no renameTable, the wrapper's name-keyed state follows the rename only here, after the engine's dependent propagation. That is safe while propagation reads no rows of the renamed table. If propagation ever does (for example by re-validating a constraint against it), staged rows are invisible in that window; move this bookkeeping earlier or have the engine call a hook right after the catalog swap.`
- Set `renameTable: 'mirrors'` in `hook-policy.ts`
- Add `makeNameIndependentModule` and the two tests; confirm the first fails before the source change and the second fails with the bookkeeping branch removed
- Update the `module.ts` comments, `docs/module-capabilities.md`, `docs/design-isolation-layer.md`
- Run `yarn build`, `yarn typecheck`, `yarn lint`, `yarn docs:check`, `yarn workspace @quereus/isolation test`, `yarn workspace @quereus/store test`, then `yarn test`; run `yarn test:store` once because store renames pass through the wrapper
