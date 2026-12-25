description: Inserting many rows into a stored table used to look each row up in storage three separate times. It now does so once per row plus one grouped lookup for every 256 rows at commit, which makes bulk inserts faster.
prereq:
architecture: packages/quereus/test/README.md
files:
  - packages/quereus/src/vtab/table.ts
  - packages/quereus/src/vtab/capabilities.ts
  - packages/quereus-isolation/src/pk-probe.ts
  - packages/quereus-isolation/src/flush.ts
  - packages/quereus-store/src/common/store-table-base.ts
  - packages/quereus-store/src/common/store-table.ts
  - packages/quereus-isolation/test/flush-probe-ordering.spec.ts
  - packages/quereus-store/test/isolated-store.spec.ts
  - docs/design-isolation-layer.md
  - docs/benchmarking.md
difficulty: medium
----
# Batch the commit-time existence lookups and drop the repeated one

"The flush" is the step at commit where `packages/quereus-isolation` copies a transaction's staged rows from its in-memory overlay into the real ("underlying") table.

- `VirtualTable.getRowsByPrimaryKeys(pks)` is a new optional method giving exact, positional answers for a group of primary keys. The store implements it; the memory module and the isolation wrapper do not.
- The flush looks up all live rows in groups of 256 before its first write when the underlying table has the method, and one key at a time otherwise. A result of the wrong length, or a row under another key, throws an INTERNAL error.
- The store's trusted insert no longer reads storage. It throws if this transaction already has a pending put at the key.

An autocommit insert of 600 rows went from 1,800 single reads to 600 single reads and 3 batches. The implementer measured the `01.9-query-expr-dml.sqllogic` tests in store mode at 1.7 s, down from 2.5 to 2.7 s. The original 30 s timeout was never reproduced, so nothing here proves it cannot recur.

## Review findings

**Checked**

- The full implement diff, `` `ticket(implement): debt-isolated-insert-reads-storage-three-times-per-row` ``, read before the handoff.
- Correctness: the lookup and the insert encode the key the same way; pending writes take precedence over stored rows; reads still finish before the first write of a table; a stored key that the isolation layer does not consider equal still fails loudly, as it did before.
- `trustedWrite` has no caller besides the flush, so no other path relied on the removed read. No other class in this repository wraps a table and would need to forward or hide the new method.
- Error handling and resources: at most one group of decoded rows is held at a time, and a failed lookup rolls back through the existing abort path.
- Type safety, file size and comments: nothing to change beyond the note below.
- Docs: `design-isolation-layer.md`, `benchmarking.md`, `store.md`, the module-authoring docs, the isolation README and open tickets that name the changed code.

**Found and fixed here (minor)**

- The `NOTE:` in the store's insert arm and the matching paragraph in `design-isolation-layer.md` understated the undetected race. I ran it with two module instances over one in-memory storage provider, the second committing between the first's lookup and its write. The first commit succeeds and replaces the other row, and the replaced row's secondary-index entry stays behind (two entries for one row). An index lookup on the replaced value still returned no rows. Both texts now say this, and say "second module instance on the same storage" rather than "another process", since one process can hold two. By reading, the old code could reach the same outcome when the other write landed after its third read, and last-writer-wins is already documented, so this is not filed as a ticket.
- `tickets/backlog/feat-isolation-overlay-fast-paths.md` described the removed `rowExistsInUnderlying`; its row now describes the current lookup.

**Major findings:** none, so no tickets filed.

**Tripwires:** no new ones. The race above stays recorded at the insert arm in `store-table.ts`.

**Tests:** none added or cut. The three added by the implementer each check something real: read counts together with stored contents, reads before writes on the grouped path, and a wrong-key answer aborting the commit. Two guards remain untested, the pending-write check and the wrong-length check. Both are single-condition checks for states that no shipped module is known to produce, so a test would only restate them.

**Validation**

- `yarn build`, `yarn lint`, `yarn typecheck` and `yarn docs:check` pass.
- Engine tests, split into parallel shards covering every spec file: 11,527 passing and 23 pending in memory mode; 11,520 passing and 30 pending in store mode. These match the implementer's totals. `performance-sentinels.spec.ts` was run by itself in both modes because it measures time.
- Isolation (491) and store (2,104) tests pass, as do all other packages.
- `yarn bench:gate`, run suite by suite, passes, including `store/catalog-rehydrate-54t`. That row and the `docs:check` failure noted in the handoff were fixed by the later triage commit.
