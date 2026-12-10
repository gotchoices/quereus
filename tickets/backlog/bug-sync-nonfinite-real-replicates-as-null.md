description: When a synced table holds an infinite or not-a-number value, the sync layer records it and sends it to other peers as "no value", so the receiving peer ends up with an empty cell, or a wrong row address, where the sender has a number.
files:
  - packages/quereus-sync/src/metadata/column-version.ts   # encodeSqlValue (line ~123) / decodeSqlValue (~142): handle only blobs and bigints; serializeColumnVersion (~90)
  - packages/quereus-sync/src/metadata/tombstones.ts       # serializeTombstone (~78-82): pk cells and the before-image row
  - packages/quereus-sync/src/metadata/quarantine.ts       # serializeQuarantineEntry (~90-111)
  - packages/quereus-sync/src/sync/wire.ts                 # serializeChange (~313-340) and the snapshot chunk codec (~443-461); PROTOCOL_VERSION (line 77)
  - packages/quereus-sync/src/sync/protocol.ts             # SNAPSHOT_WIRE_FORMAT_VERSION (line 339)
  - packages/quereus-sync/src/metadata/keys.ts             # SYNC_METADATA_FORMAT_VERSION (line 102); encodePkIdentity (~208)
  - packages/quereus-sync-client/src/sync-client.ts         # line ~1428: JSON.stringify of outgoing messages
  - packages/sync-coordinator/src/server/routes.ts          # line ~182; also server/websocket.ts, service/coordinator-service.ts, service/s3-batch-store.ts, service/s3-snapshot-store.ts: stringify the encoded changes
repro: static
severity: corruption
likelihood: unusual
tradeoffs: A non-finite value in a replicated column is rare, and a fix changes how values are spelled in stored sync metadata and on the wire, so it needs a format or protocol version decision that a maintainer may want to batch with other format changes.
----

# Sync records and replicates a non-finite REAL as null

## What is wrong

The sync layer turns a `SqlValue` into JSON-safe form with `encodeSqlValue` (`packages/quereus-sync/src/metadata/column-version.ts`):

```ts
export function encodeSqlValue(v: SqlValue): unknown {
  if (v instanceof Uint8Array) { …; return { __bin: btoa(binary) }; }
  if (typeof v === 'bigint') { return { __bigint: v.toString() }; }
  return v;
}
```

A `number` passes through unchanged, and the caller then runs `JSON.stringify`, which writes `NaN`, `Infinity` and `-Infinity` as `null`. `1e309` is a plain SQL literal for `+Infinity`, and a REAL column accepts all three values.

Every use of `encodeSqlValue` is affected (by reading the call sites):

- column versions: the value, every primary-key cell, and the prior value (`serializeColumnVersion`, `column-version.ts` line ~90);
- tombstones: primary-key cells and the before-image row (`tombstones.ts` ~78-82);
- quarantine entries: primary key, value, prior value, before-image row (`quarantine.ts` ~90-111);
- wire changes and snapshot chunks: `serializeChange` (`wire.ts` ~313-340) and the snapshot column-version and tombstone entries (`wire.ts` ~443-461).

The transports then stringify those objects, which is where a number would be sent (by reading): `packages/quereus-sync-client/src/sync-client.ts` line ~1428, `packages/sync-coordinator/src/server/routes.ts` line ~182, `server/websocket.ts` lines ~57 and ~61, `service/coordinator-service.ts` line ~661, `service/s3-batch-store.ts` line ~88 (changes stored in S3), `service/s3-snapshot-store.ts` line ~217 (snapshots stored in S3).

## What was observed

Run against current source at the metadata layer only (the functions called directly, no peers):

- `deserializeColumnVersion(serializeColumnVersion({ value: x, pk: [x], … }))` returns value `null` and pk `[null]` for each of `NaN`, `Infinity` and `-Infinity`.
- `deserializeTombstone(serializeTombstone({ pk: [1], priorRow: [1, x], … }))` returns `priorRow` `[1, null]` for each.
- `encodeRawPkIdentity([x])` (the string a row's sync records are filed under) returns `n:NaN`, `n:Infinity` and `n:-Infinity` for the three, and `N:` for NULL: distinct strings. So two rows with different non-finite keys do not share a metadata key on the sending peer.

The end-to-end path (a write on one peer, replication, a read on another) was not run. By reading: the change record is built from the written row, which still holds the number, then encoded as above, so a receiving peer decodes `null`. Where the lost value is a primary-key cell, the record's stored key carries `null` instead of the number: the receiver derives its row identity from the decoded key, so it files the change under the NULL identity `N:` (by reading `encodePkIdentity` and the apply path), and rows with different non-finite keys on the sender would collapse into one NULL-keyed row there. Not run.

Severity `corruption`: the receiving peer silently stores NULL (or addresses a different row) where the sender has a number, and nothing reports the difference, so the replicas diverge permanently.

## Constraints a fix has to respect

- **Stored and wire formats.** The encoded form is persisted in the sync metadata store (`cv:`, `tb:` and quarantine records) and sent to peers and to the coordinator. Three version stamps exist: `SYNC_METADATA_FORMAT_VERSION` (currently 7, `keys.ts` line 102; a replica whose stored version differs must re-bootstrap from a peer snapshot, see `docs/sync.md` § Metadata format version), `PROTOCOL_VERSION` (currently 3, `wire.ts` line 77) and `SNAPSHOT_WIRE_FORMAT_VERSION` (currently 1, `protocol.ts` line 339; snapshot chunks are persisted by the coordinator in S3, and both apply paths refuse a snapshot with a different stamp). A new spelling for a non-finite number is a new value shape that older readers do not know. By reading `decodeSqlValue`, an older reader returns an unknown single-key object as is, so an older peer would store a JSON-looking object in a REAL column rather than refuse it. Whether to bump a version or accept that is a decision for the fix.
- **The legacy-recovery heuristic.** `decodeSqlValue` also converts any object whose keys are exactly `"0"`, `"1"`, … and whose values are integers 0 to 255 into a `Uint8Array` (recovery of blobs once written by bare `JSON.stringify`). A new marker must therefore use a non-numeric key; a key such as `__real` is not matched by it. The same function recognizes `__bin` and `__bigint` on any object with a string value, and `encodeSqlValue` does not escape JSON-column objects, so a JSON value that has such a key is already decoded as a blob or bigint (by reading); a new marker key inherits that unless escaping is added.
- **Primary-key cells.** `k` / `pk` arrays go through the same function, so a marker has to be decodable in every position a primary key cell can appear, including inside a tombstone and a quarantine record.

## Expected behaviour

A non-finite REAL written on one peer arrives on another as the identical `number` (`Object.is`), and is recorded as such in column versions (value, primary key, prior value), tombstones (primary key and before-image row), quarantine entries, wire changes and snapshot chunks. Two rows whose primary keys are different non-finite numbers stay two rows on every peer.

## Related tickets

- `bug-store-nonfinite-real-stored-as-null` (a `$real` marker in the store's row codec, `packages/quereus-store/src/common/serialization.ts`) is the same defect class at a different site. By reading, the formats are unrelated: the store codec writes `{"$bigint":…}` / `{"$blob":…}` / `{"$real":…}` and escapes user JSON keys, while the sync codec writes `{"__bigint":…}` / `{"__bin":…}`, has a separate decoder and does no key escaping. Nothing in the sync decoder reads the store's markers. The two could share the spelling of the three non-finite texts (`"NaN"`, `"Infinity"`, `"-Infinity"`), but the two formats are versioned and persisted independently, so sharing code would be a choice, not a necessity.
- `bug-nonfinite-real-primary-keys-collide-in-change-log` fixes the same mistake in the engine's change-log key codec, also a different site.
- No open ticket names `encodeSqlValue` or `decodeSqlValue`. Four backlog sync tickets (`bug-sync-allow-resurrection-update-returns-partial-row`, `bug-sync-local-create-during-replicated-drop-loses-bookkeeping`, `debt-sync-schema-version-store-unused-and-ambiguous`, `feat-sync-changelog-horizon-pruning`) mention files under `packages/quereus-sync/src/metadata` or `sync/wire.ts` but not these functions.
