description: Changing a table's primary key on a storage backend that cannot rename tables was refused when the backend was used directly but went ahead when the same backend sat behind the transaction-isolation layer, leaving the table unreadable; the layer now reports the backend's real rename ability.
architecture: docs/module-capabilities.md#recommended-capability-negotiation-pattern
files:
  - packages/quereus-isolation/src/isolation-module.ts          # renameTable now an optional property wired by wireRenameHook (l.355); body renameTableAndAdopt; new private adoptRename; finalizeRename (l.2130) gained the no-renameTable branch; reconnectUnderlyingAfterRename takes templateSchema
  - packages/quereus-isolation/src/hook-policy.ts               # renameTable moved to the mirrored block; finalizeRename's 'own' comment rewritten
  - packages/quereus-isolation/test/partial-hook-module.ts      # OmittableHook gained 'renameTable'; new makeNameIndependentModule()
  - packages/quereus-isolation/test/hook-parity.spec.ts         # assertParity split into assertParityOf(make, statements, tableName) + the omit-based wrapper; two new tests
  - packages/quereus/src/vtab/module.ts                         # renameTable / finalizeRename doc comments
  - docs/module-capabilities.md                                 # renameTable + finalizeRename inventory rows; renameTable moved from the wrapper's own list to the mirrored list
  - docs/design-isolation-layer.md                              # the rename bullet, now describing both routes
  - packages/quereus-isolation/README.md                        # renameTable added to the "Transparent hook forwarding" forwards list
difficulty: medium
----

# A wrapped backend that cannot rename tables no longer gets its primary key rebuilt

`IsolationModule.renameTable` was an ordinary method, so it was always defined. The engine reads that hook's presence as "this module can rename a table" and refuses `alter table … alter primary key` without it (`assertModuleCanRebuild`, `packages/quereus/src/runtime/emit/alter-table.ts` l.2278) — the fallback rebuild ends by renaming a shadow table over the original. A backend behind the wrapper therefore always passed that check: the alter reported success, the catalog recorded the new primary key, and the next read of the table failed to connect.

The hook now mirrors the wrapped module, like the hooks the prerequisite ticket converted. Hiding it alone was not enough, which is the part worth a reviewer's attention: when the hook is absent the engine performs a catalog-only rename, which is a real working rename for a backend that does not file storage by table name — and the wrapper's own maps are keyed by table name. So the wrapper's bookkeeping was extracted into one private method and is now called from whichever hook applies.

## What changed

- `adoptRename(db, schemaName, oldName, newName, templateSchema)` — the extracted bookkeeping: evict the cached underlying handle for the old name, re-key `connectionOverlays` to the new name, and reconnect the underlying when at least one overlay moved. The long comment explaining why `preOverlaySavepoints` is deliberately *not* re-keyed moved with it.
- `renameTable` is now an optional property assigned by `wireRenameHook()` only when the wrapped module has the hook. Its body (`renameTableAndAdopt`) is the old one: read the pre-rename catalog entry, forward to the backend, then `adoptRename`.
- `finalizeRename` stays always defined and gained one branch: when the wrapped module has no `renameTable`, run `adoptRename` first with the catalog entry found under the **new** name (the engine has swapped the catalog by then), and then forward to the backend's `finalizeRename` as before. The engine calls `finalizeRename` unconditionally for every rename and no site reads its presence as a capability, so this changes no engine decision.
- `reconnectUnderlyingAfterRename`'s parameter was renamed `preRenameSchema` → `templateSchema`, because it is now the pre-rename entry on one route and the post-rename entry on the other. Its "no catalog entry for the pre-rename name" error text was generalised to match.
- `WRAPPER_HOOK_POLICY`: `renameTable: 'mirrors'`, `finalizeRename` stays `'own'` with a rewritten rationale.

**The invariant to hold the code to:** exactly one of the two hooks runs the bookkeeping for any given rename — `renameTable` when the backend has it, `finalizeRename` otherwise. Both running (or neither) is the bug class here.

## Validation

Both new tests are in `packages/quereus-isolation/test/hook-parity.spec.ts` and use the prerequisite's parity harness: run the same statements against a bare backend and the same backend behind the wrapper, and require identical statement outcomes and identical resulting catalog.

| Test | Verifies | Confirmed |
| --- | --- | --- |
| `alter primary key on a backend with neither alterTable nor renameTable is refused, wrapped as bare` | The ticket's reproduction. Parity; the alter raises `UNSUPPORTED` (code 30) matching `/without 'renameTable'/`; the following select still returns the row; the catalog's primary key is still `id` | **Fails before the source change** — observed: wrapped reported `ok` for the alter and then `Module 'm' connect failed for table 't': Memory table definition for 't' not found` for the select, exactly the ticket's reproduction |
| `a rename with rows staged keeps them visible on a backend without renameTable, wrapped as bare` | Read-your-own-writes across a rename on a backend that has no `renameTable`. Parity; `[[1,'committed'],[2,'staged']]` right after the rename, all three rows after the next staged insert and after commit | Passes before the change; **fails when the `finalizeRename` branch is disabled** — observed: the staged row 2 vanishes from the two in-transaction selects and reappears only after commit. This is the mistake the ticket's design invites, so the test is the guard against it |

The structural test in the same file picks `renameTable` up automatically now that its policy entry is `mirrors`: it must be absent over a backend without the hook and present over one with it.

Fixture work in `packages/quereus-isolation/test/partial-hook-module.ts`:

- `OmittableHook` gained `'renameTable'`, and `makePartialHookModule` assigns the hook conditionally like the others.
- `makeNameIndependentModule()` — a plain object over an inner `MemoryTableModule` that files every table under the value of its `store` module argument (`using m(store = 's1')`) instead of the table name, so a rename needs no work from it and omitting `renameTable` is correct rather than a defect.

Commands run, all green: `yarn build`, `yarn typecheck`, `yarn lint`, `yarn docs:check`, `yarn workspace @quereus/isolation test` (481 passing), `yarn workspace @quereus/store test` (2028 passing), `yarn test` (exit 0, 13m 48s), `yarn test:store` (11311 passing, 30 pending, 0 failing — run because store renames pass through the wrapper). No pre-existing failures surfaced.

## Known gaps — treat these as the starting points for review

- **`makeNameIndependentModule`'s `alterTable` forward is not exercised by either new test.** It is there because a name-independent backend that refused every ALTER would be a confusing fixture for whoever reuses it next, and the ticket specified it. It carries one subtlety no test covers: `MemoryTableModule.alterTable` returns a `TableSchema` named with the *store*, and the engine registers what the module returns, so the fixture restores the caller's table name on the way out. Either exercise that arm or cut it.
- **Paths verified by inspection only, not run.** (a) The window between the catalog swap and `finalizeRename`, where the wrapper's maps still say the old name while the catalog says the new one — the only engine work there is `propagateTableRename`, which rewrites dependent definitions and reads no rows of the renamed table. A `NOTE:` at the `finalizeRename` branch records what breaks this and what to do about it. (b) A rename that fails during propagation on the new route: the wrapper has not touched its state yet, so it still matches the old name. (c) Wrapper over wrapper: the outer wrapper sees the inner one's `renameTable` only when the innermost backend has it, and each level runs its own bookkeeping from whichever hook applies.
- **No new test for a backend that *has* `renameTable`.** That path is today's, with the bookkeeping moved into a method. The ten `rename to` statements already in `isolation-layer.spec.ts` (several with staged rows and savepoints) cover it and none calls the hook directly, so none needed editing — but nothing added here re-pins it.
- **`reconnectUnderlyingAfterRename`'s `INTERNAL` throw is unreached by any test** on either route. It fires only when a staged overlay moved and the catalog has no entry to rebuild the underlying from. Pre-existing; the rename of its parameter did not change its reachability.
- **The README edit was not in the ticket's docs list.** Its "Transparent hook forwarding" paragraph enumerates the forwards and `renameTable` was in neither that list nor the not-forwarded one; leaving it out would have made the prose diverge from the policy record it points at. One clause added.
- **`docs/design-isolation-layer.md` grew by about 90 words** (10,319 → 10,408), against the ticket's "about length-neutral". The bullet now has to describe two routes and which catalog entry each reads. Still well inside the doc-size ratchet (`yarn docs:check` passes).
