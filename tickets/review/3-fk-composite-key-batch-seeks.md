description: The persistent store now looks up a list of multi-column keys through an index, and deleting many parent rows of a multi-column foreign key now sends the child-side work in small batches of keys instead of one statement per key. Built and measured; ready for review.
prereq: or-of-key-tuples-seek
architecture: docs/runtime-dml.md#batched-fk-actions
files:
  - packages/quereus-store/src/common/store-module-access-plan.ts (`EQUALITY_ROLE` / `RoleOps`, `firstRoleFilterIndex`, `resolveEqualityPins` on `resolveEqualityPrefix`, `pkPrefixPlan` cut, `leadingPkRangePlan` guard, `primaryKeyMultiSeekPlan` doc, `tryIndexAccessPlan` cap message)
  - packages/quereus-store/src/common/store-table-scan.ts (doc comment only)
  - packages/quereus-store/test/pushdown.spec.ts (three new cases, one regex updated)
  - packages/quereus/src/runtime/fk-column-match.ts (`FkColumnMatch.comparesBareChildColumn`)
  - packages/quereus/src/runtime/fk-statement-batch.ts (`COMPOSITE_ACTION_CHUNK_MAX`, `actionKeysPerStatement`, `batchedKeyMatch` / `flushCascadeUpdate` / `cascadeMovesPerStatement` comments)
  - packages/quereus/src/runtime/foreign-key-actions.ts (lens fallback match gets the new field)
  - packages/quereus/test/logic/41.19-fk-composite-key-batch.sqllogic (new)
  - docs/runtime-dml.md (§ Batched FK actions, § Batched RESTRICT), docs/store.md (§ Query Planning), docs/module-authoring.md (one sentence)
  - tickets/backlog/debt-fk-restrict-composite-probe-planning-cost.md (filed)
----
# Review: store seeks key-tuple lists; composite FK action batches go 16 keys per statement

## What was built

**Store module.** The store's equality pick is now the engine's: `firstRoleFilterIndex(…, EQUALITY_ROLE)` delegates to `equalityRoleFilterIndex`, and `resolveEqualityPins` is a thin wrapper over `resolveEqualityPrefix` that adds `cols` (table column indexes, parallel to `picks`). `EQ_OR_IN_OPS` is gone; `SeekRole.ops` is `'equality' | readonly string[]`. Consequences:

- A `TUPLE_IN` (an OR of whole keys) is claimed on every equality arm. Over a secondary index it multi-seeks; partial coverage (`(a)` for keys over `(a, b)`) multi-seeks the projected keys and the engine re-checks the OR. `seekKeyCount` counts the tuples once.
- The primary-key multi-seek takes a `TUPLE_IN` only when, with other equalities, it pins every PK member (`resolvePrimaryKeyPins` unchanged). A partial one falls to `pkPrefixPlan`, which now cuts at the first multi-valued pick via `run.picks` (a `TUPLE_IN` is always multi-valued), so it offers no prefix, and the request falls through to the secondary-index and scan arms.
- `rangeServedOn` reads the same pick, so a range beside an unserved `TUPLE_IN` on that column is blocked, as the memory module's `blockedByUnservedEquality` does.
- The cap decline message changed from `IN cross-product of N exceeds …` to `seek-key count N exceeds the 1000-seek cap` (two tests in `runtime-key-set-plan.spec.ts` match the tail; `pushdown.spec.ts` regex updated).
- Behaviour change to note: the equality pick now requires `usable` (the shared helper checks it). No in-tree producer sets `usable: false`.

**Out-of-scope fix (please scrutinise).** While reading `rangeServedOn` I found a pre-existing crash on the store: `where a in (1, 2) and a > 0` over `primary key (a, b)` threw `Malformed multi-seek FilterInfo … seekWidth 1 does not cover the 2-column primary key`. `leadingPkRangePlan` claimed `a > 0`, and the access-path rule's positional contract then seeks the column's `IN` as a one-column `_primary_` multi-seek. The same path also bypassed the PK multi-seek's cap and semantic-ordering declines for a single-column key (a 1001-key `id in (…) and id > 0` would reach `scanMultiSeekPrimary` and throw). `leadingPkRangePlan` now returns null when the leading member carries any `=` / `IN` (raw filters, not the shared pick, because an unclaimed `TUPLE_IN` ahead of the `IN` hides it from the shared pick but not from the rule's). The reproduction test fails without the guard (verified by toggling it).

**Foreign-key batch.** The ticket asked for composite keys at `ACTION_BATCH_CHUNK_MAX` (512). Measured, that loses badly (table below), so `actionKeysPerStatement` keeps three outcomes:

- one-column key: 512 (unchanged);
- composite key whose every column match compares the bare child column: `COMPOSITE_ACTION_CHUNK_MAX` = 16;
- composite key with a `collate` operand or a child-side type conversion: 1 (unchanged from before).

`FkColumnMatch.comparesBareChildColumn` = `!childNeedsCollate && crossTypeCoercion(child, parent)?.side !== 'left'`. Probes (`query_plan`, both modules): `a = ? and b collate nocase = ?` seeks an `(a, b)` index on its `a` prefix per key, while the OR of such terms is refused by the extractor's collation gate and scans; a text child of an integer parent (`b = cast(? as integer)`) converts the child side, so the per-key form seeks `a` and the OR scans. An integer child of a text parent (`b = cast(? as text)`) collapses and seeks. The per-key fallback carries a `NOTE:` (batching would win only on a child with no usable index; revisit by reading the child's indexes).

`cascadeMovesPerStatement` stays at 1 for composite keys; its comment now says the limit is the searched-CASE mapping, not the `where`. The `batchedKeyMatch` `NOTE:` is replaced by a sentence saying the OR's shape is load-bearing. `flushCascadeUpdate`'s `NOTE:` lost its "scans the whole child table" clause. RESTRICT code is unchanged (see Known gaps).

## Acceptance measurements

Built package, `delete from p where a < 1000` cascading 1,000 composite keys (`p (a, b)`, 4,000 keys) into a 40,000-row child (10 children per key). Medians of separate fresh processes (in-process repetitions drift upward with heap growth, so early numbers taken that way are not comparable). Script kept outside the repo; reproducible from this description.

| child index | one key / stmt | 16 keys | 512 keys |
|---|---|---|---|
| memory `(a, b)` | 152 ms | 111 ms | 344 ms (91 warm) |
| memory `(a)` | 155 ms | 138 ms | 3,099 ms (2,433 warm) |
| memory `(a, b, z)` | 156 ms | 113 ms | — |
| memory none | 27,260 ms | 8,171 ms | 16,013 ms |
| LevelDB `(a, b)` | 1,408 ms | 1,063 ms | — |
| LevelDB `(a)` | 1,401 ms | 1,110 ms | — |

Warm (second delete on the same database, statement cache primed), memory: one key 126 / 130 ms, 16 keys 92 / 115 ms for `(a, b)` / `(a)`. The sweep (1, 8, 16, 32, 64, 128) showed `(a)` degrading past 32 because each fetched row re-checks the whole OR, and 512 dominated by planning (about 300 ms for a 512-branch OR, cached per statement shape). The ticket's "~255 ms before" figure was from another machine; this machine's before is 152 ms.

## Use cases to validate

- Store, `index (a, b)`: `select id from c where (a = ? and b = ?) or (a = ? and b = ?)` → `INDEX SEEK … USING c_ab`, idxStr `plan=5;inCount=2;seekWidth=2`, no Filter.
- Store, `index (a)` only: same query → seek on `c_a` plus a Filter re-checking the OR.
- Store, `primary key (a, b)`: whole-key list → `_primary_` multi-seek; `primary key (a, b, x)` with no index → scan + Filter; with `index (a, b)` → seeks the index.
- Store, `primary key (a, b)`, `b = ? and ((a = ? and z = ?) or …)` → `_primary_` multi-seek on projected `a` × `b`, OR re-checked.
- Store, `a in (1, 3) and a > 0` over `primary key (a, b)` → correct rows (used to throw).
- Composite `on delete cascade` with collated or cross-type (text child of numeric parent) columns → still one key per statement; results unchanged.

## Tests

- `packages/quereus-store/test/pushdown.spec.ts` › composite index (a, b) › "an OR of whole keys is claimed as one key list": pins the store's claim (`inCount=3`, no Filter) — without it a regression would silently scan with correct rows.
- same file › composite primary key (a, b) › "an OR of whole keys multi-seeks the key; one over part of a longer key does not": pins the whole-key versus partial-key branch of the PK arm (the partial case would throw in `scanMultiSeekPrimary` if claimed).
- same file › "an IN beside a bound on the leading key column stays correct": reproduction of the out-of-scope crash.
- `packages/quereus/test/logic/41.19-fk-composite-key-batch.sqllogic` (new, `requires-capability: standalone-index-ddl`): 20 composite keys deleted in one statement (chunks of 16 + 4), child indexed on `(ref_a)` only, every deleted key sharing `ref_a` with a surviving parent — so the projected seek over-fetches and the re-check must keep the survivors. No existing logic file deleted several composite cascade parents in one statement. It is its own file because a `create index` in `41-foreign-keys.sqllogic` would require that whole file to declare the capability; an inline `unique (ref_a, id)` was tried, but the store does not seek it.

Ran: `yarn build`, `yarn lint`, `yarn test` (all workspaces pass), `yarn test:store` (11,205 passing, 30 pending), store package typecheck (src and tests).

## Known gaps and notes

- **RESTRICT batch planning cost** (not changed, per the ticket): a 1,000-key composite RESTRICT delete measured about 455 ms on memory where the delete alone is 17 ms; 16 or 64 keys per probe measured about 100 ms. The probe is prepared afresh per chunk and planning a 500-branch OR costs about 200 ms. Filed as `backlog/debt-fk-restrict-composite-probe-planning-cost` (the `collectAssociative` tripwire's condition has tripped); `docs/runtime-dml.md` § Batched RESTRICT says so.
- Unindexed composite children still cost about 8 s for this workload at 16 keys (every row tests every branch of its chunk: N × R comparisons whatever the chunk size). A hashed membership test for a re-checked key list would fix both this and the `(a)`-index ceiling; not attempted.
- Composite keys with a collated or child-converted column stay per key even when the child has no index (`NOTE:` at `actionKeysPerStatement`).
- The 16-key chunk was measured on one schema shape (10 children per key, selective leading column). A child whose leading key column has few distinct values fetches more rows per projected key under an `(a)` index; the per-row re-check cost scales with the chunk, so 16 keeps that bounded.
- `docs/runtime-dml.md` quotes the measurements; if the planner's wide-OR cost is fixed, the chunk and those numbers should be revisited together.
