/**
 * Key builders for CRDT metadata storage.
 *
 * Key prefixes (sync-specific):
 *   cv: - Column versions (HLC per column per row), keyed by table GENERATION (see tg:)
 *   tb: - Tombstones (deleted row markers), keyed by table generation
 *   tg: - Table generation: the stable per-peer identity a `(schema, table)` name
 *         currently resolves to (see `metadata/table-identity.ts`)
 *   tx: - Transaction records
 *   ps: - Peer sync state (received watermark: how far through a peer's change log this
 *         replica has read — a filing position on THAT peer; see `metadata/filing-position.ts`)
 *   pt: - Peer sent state (sent watermark: highest origin HLC pushed to a peer and acked)
 *   sm: - Schema migrations (keyed by object KIND as well as name — see buildSchemaMigrationKey)
 *   si: - Site identity
 *   hc: - HLC clock state
 *   cl: - Change log: one entry per live `cv:`/`tb:` record, keyed by the record's filing
 *         position (then its table generation), so a scan reads facts in the order this
 *         replica filed them; the value holds the origin HLC when it differs
 *   qt: - Quarantine (held out-of-basis straggler changes) — keyed by NAME: it describes
 *         a name the receiver does not have, not a table it does
 *   bl: - Basis-table lifecycle (mapped/derivation-source/unreferenced/detached bookkeeping)
 *   fv: - Sync-metadata format version (single record; see SYNC_METADATA_FORMAT_VERSION)
 *   sc: - Snapshot checkpoints (resume position of an interrupted streaming snapshot apply)
 *   df: - Delta floor (single record: the greatest filing position of any tombstone this
 *         replica has pruned — the position below which it can no longer serve a complete
 *         incremental delta; see `metadata/delta-floor.ts`)
 *   pc: - Pending capture: what a local transaction changed, written before it commits and
 *         deleted by the batch that records it (see `metadata/pending-capture.ts`)
 */

import type { SqlValue } from '@quereus/quereus';
import { serializeKeyNullGrouping } from '@quereus/quereus';
import { assertNoUnpairedSurrogate } from '@quereus/store';
import { type SiteId, siteIdToBase64, siteIdFromBase64, toBase64Url, fromBase64Url, randomBytes } from '../clock/site.js';
import type { HLC } from '../clock/hlc.js';
import type { SchemaObjectKind } from '../sync/protocol.js';

const encoder = new TextEncoder();
/** Shared: the parsers below run once per key across whole-prefix scans. */
const decoder = new TextDecoder();

/** Key prefix bytes for sync metadata. */
export const SYNC_KEY_PREFIX = {
  COLUMN_VERSION: encoder.encode('cv:'),
  TOMBSTONE: encoder.encode('tb:'),
  TRANSACTION: encoder.encode('tx:'),
  PEER_STATE: encoder.encode('ps:'),
  PEER_SENT_STATE: encoder.encode('pt:'),
  SCHEMA_MIGRATION: encoder.encode('sm:'),
  SITE_IDENTITY: encoder.encode('si:'),
  HLC_STATE: encoder.encode('hc:'),
  CHANGE_LOG: encoder.encode('cl:'),
  QUARANTINE: encoder.encode('qt:'),
  BASIS_LIFECYCLE: encoder.encode('bl:'),
  FORMAT_VERSION: encoder.encode('fv:'),
  SNAPSHOT_CHECKPOINT: encoder.encode('sc:'),
  TABLE_GENERATION: encoder.encode('tg:'),
  DELTA_FLOOR: encoder.encode('df:'),
  PENDING_CAPTURE: encoder.encode('pc:'),
} as const;

/**
 * Current sync-metadata storage format version, persisted under the `fv:` key.
 *
 * Version 7: schema migration RECORDS (`sm:` values) carry a second length-prefixed
 * slot, after `fromTable` and before the DDL, holding an `alter primary key`
 * migration's column layout as a JSON string array (`columns`, see
 * `metadata/schema-migration.ts`), so a relay with no catalog can project a deleted
 * row's new key from its tombstone's before-image. A version-6 record has the DDL
 * where version 7 reads that slot's length, so it is unreadable under this layout.
 *
 * Version 6: the per-row records (`cv:`/`tb:`/`cl:`) are keyed by the table's
 * GENERATION — a random per-peer identity a `(schema, table)` name resolves to
 * through the new `tg:` record (see `metadata/table-identity.ts`) — instead of by
 * the name itself. A rename moves the name's `tg:` record and touches no row
 * record; a drop retires the generation; a same-name re-create mints a fresh one.
 * Version-5 records name a table where version 6 expects a generation, so they
 * are unreadable under this layout.
 *
 * Version 5: schema migration RECORDS (`sm:` values) carry a length-prefixed
 * `fromTable` slot between the migration type and the DDL (see
 * `metadata/schema-migration.ts`), so a `rename_table` migration can name the
 * table it renamed. The DDL was previously "rest of buffer", so the slot could
 * not be appended — version-4 records are unreadable under this layout.
 *
 * Version 4: schema migration keys (`sm:`) carry the object KIND (`table` /
 * `index`) alongside the object name, so a table and a same-named index no
 * longer share one version counter and suppress each other's migrations
 * (version 3 keyed only `(schema, name)`).
 *
 * Version 3: EVERY variable-length key component — schema, table, pk identity,
 * column — is length-prefixed via {@link joinKeyParts}, so no character is
 * reserved as a delimiter and a name containing `:` or `.` cannot shift the
 * split (version 2 packed schema/table as `{schema}.{table}:`, which mis-parsed
 * a table named `a:b` as table `a`) — retained in version 4.
 *
 * Version 2: per-row records (`cv:`/`tb:`/`cl:`) are keyed by the pk IDENTITY
 * (collation- and semantic-transform-normalized, via {@link encodePkIdentity})
 * and carry the raw pk in the record VALUE — retained since.
 *
 * Older metadata is unreadable under this layout; a replica whose stored version
 * mismatches must re-bootstrap from a peer snapshot (see docs/sync.md
 * § Metadata format version).
 */
export const SYNC_METADATA_FORMAT_VERSION = 7;

/** Separator between a component's length and the component itself. */
const SEPARATOR = ':';

/**
 * Raise when any of `names` (schema/table/column identifiers) carries an unpaired
 * surrogate — such an identifier has no faithful UTF-8 key bytes, so building a key from it
 * would otherwise fold to U+FFFD and collide with a different identifier under the same
 * mistake. The `hlc`/`entryType` key components never carry user text. The pk identity
 * component is NOT asserted: a lone surrogate inside a string pk VALUE folds to U+FFFD in
 * the key bytes (a theoretical cross-value collision, but rejecting it would make the row
 * unsyncable), and the fold preserves code-unit length so the length-prefixed layout below
 * still parses.
 */
function assertKeyableIdentifiers(...names: string[]): void {
  for (const name of names) {
    assertNoUnpairedSurrogate(name, `the identifier "${name}"`);
  }
}

/**
 * Join variable-length key components, each prefixed with its own length in
 * string code units: `{len}:{part}{len}:{part}…`.
 *
 * This is the ONLY encoding used for schema names, table names, pk identities
 * and column names in metadata keys. Every one of those is arbitrary text — a
 * quoted SQL identifier may contain `.` or `:`, and a pk identity freely
 * contains `:` (type tags) and `\0` (member separator) — so no separator
 * character can be reserved, and an explicit length is the only split that
 * cannot shift. Two distinct component tuples can therefore never produce the
 * same key.
 *
 * The length is in code units of the DECODED key string, which the byte
 * encoding preserves: `TextEncoder` folds an unpaired surrogate to U+FFFD, one
 * code unit for one code unit, and paired surrogates survive intact.
 */
export function joinKeyParts(...parts: string[]): string {
  return parts.map(part => `${part.length}${SEPARATOR}${part}`).join('');
}

/**
 * Split one length-prefixed component (`{len}:{part}`) off the front of `rest`.
 * Returns null on a malformed length or an out-of-bounds slice.
 */
function splitKeyPart(rest: string): { part: string; remainder: string } | null {
  const lenColon = rest.indexOf(SEPARATOR);
  if (lenColon <= 0) return null;
  const lenStr = rest.slice(0, lenColon);
  if (!/^\d+$/.test(lenStr)) return null;
  const len = parseInt(lenStr, 10);
  const start = lenColon + 1;
  if (start + len > rest.length) return null;
  return { part: rest.slice(start, start + len), remainder: rest.slice(start + len) };
}

/**
 * Split exactly `count` length-prefixed components off the front of `rest` — the
 * inverse of {@link joinKeyParts}. Returns null if any component is malformed.
 */
function splitKeyParts(rest: string, count: number): { parts: string[]; remainder: string } | null {
  const parts: string[] = [];
  let remainder = rest;
  for (let i = 0; i < count; i++) {
    const split = splitKeyPart(remainder);
    if (!split) return null;
    parts.push(split.part);
    remainder = split.remainder;
  }
  return { parts, remainder };
}

/**
 * Per-pk-column normalization for one table, resolved once from its schema
 * (see `metadata/pk-identity.ts`). Mirrors the engine's row-identity rule:
 * each pk column's KEY COLLATION normalizer plus its logical type's semantic
 * key transform (TIMESPAN → total seconds), so two spellings of one row
 * ('apple'/'APPLE' under nocase, 'PT1H'/'PT60M') produce ONE identity.
 */
export interface PkKeying {
  readonly normalizers: ReadonlyArray<(s: string) => string>;
  readonly transforms: ReadonlyArray<((v: SqlValue) => SqlValue) | undefined>;
}

const IDENTITY_NORMALIZER = (s: string): string => s;

/**
 * Keying that applies NO collation and NO semantic transform — raw value
 * identity. Used where no table schema can exist: quarantine keys (out-of-basis
 * by definition) and relay-only deployments with no schema oracle, where the
 * raw identity is stable for the replica's whole life (an oracle can never
 * appear later, so the identity can never flip).
 */
export const RAW_PK_KEYING: PkKeying = { normalizers: [], transforms: [] };

/**
 * Encode a primary key's IDENTITY — the string a row's sync bookkeeping is filed
 * under. Built on the engine's type-tagged `serializeKeyNullGrouping`, so:
 *  - numerics share one tag (`5n` and `5` key alike — bigint-safe, unlike the
 *    former `JSON.stringify` encoding which threw on bigint);
 *  - string values run through the column's key-collation normalizer;
 *  - semantic-ordering types (TIMESPAN) run through their `groupKey` first.
 *
 * The result is LOSSY and never decoded back — the raw pk (the row's ADDRESS,
 * what goes on the wire) lives in the record VALUE instead.
 */
export function encodePkIdentity(pk: SqlValue[], keying: PkKeying): string {
  const values = pk.map((v, i) => {
    const transform = keying.transforms[i];
    return transform && v !== null ? transform(v) : v;
  });
  const normalizers = pk.map((_, i) => keying.normalizers[i] ?? IDENTITY_NORMALIZER);
  return serializeKeyNullGrouping(values, normalizers);
}

/** Raw (no-collation, no-transform) pk identity — see {@link RAW_PK_KEYING}. */
export function encodeRawPkIdentity(pk: SqlValue[]): string {
  return encodePkIdentity(pk, RAW_PK_KEYING);
}

// ============================================================================
// Table generation (`tg:`)
// ============================================================================

/** Byte length of a table generation: 16 random bytes, like a site id. */
export const TABLE_GENERATION_BYTES = 16;

/**
 * A table GENERATION is the stable, per-peer identity every per-row record of a
 * table is filed under: {@link TABLE_GENERATION_BYTES} random bytes rendered as
 * base64url (22 characters, no padding — the same rendering as a site id). It is
 * minted the first time a peer files anything for a `(schema, table)` name and is
 * never reused; the name → generation mapping lives in the `tg:` record and the
 * generation never appears on the wire. See `metadata/table-identity.ts`.
 */
export function mintTableGeneration(): string {
  return toBase64Url(randomBytes(TABLE_GENERATION_BYTES));
}

/** Decode a generation string back to its 16 bytes — the record VALUE's form. */
export function tableGenerationToBytes(generation: string): Uint8Array {
  if (generation.length !== 22) {
    throw new Error(`Invalid table generation length: ${generation.length}, expected 22`);
  }
  return fromBase64Url(generation);
}

/** Render a generation's 16 bytes as the string form the keys use. */
export function tableGenerationFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== TABLE_GENERATION_BYTES) {
    throw new Error(`Invalid table generation byte length: ${bytes.length}, expected ${TABLE_GENERATION_BYTES}`);
  }
  return toBase64Url(bytes);
}

/**
 * Build a table generation key.
 * Format: tg:{n}:{schema}{n}:{table}
 *
 * One record per currently-named table; the value carries the generation (see
 * `serializeTableGeneration` in `metadata/table-identity.ts`). Keyed by NAME —
 * this is the one record family that maps a name to its generation, and a rename
 * moves it (delete the old-name key, write the new-name key, same generation).
 */
export function buildTableGenerationKey(schemaName: string, tableName: string): Uint8Array {
  assertKeyableIdentifiers(schemaName, tableName);
  return buildTablePrefix('tg:', schemaName, tableName);
}

/**
 * Parse a table generation key back to its `(schema, table)` name — the inverse
 * of {@link buildTableGenerationKey}. Returns null for a key outside the prefix
 * or with a malformed suffix.
 */
export function parseTableGenerationKey(key: Uint8Array): { schema: string; table: string } | null {
  const keyStr = decoder.decode(key);
  if (!keyStr.startsWith('tg:')) return null;

  const split = splitKeyParts(keyStr.slice(3), 2);
  if (!split || split.remainder.length !== 0) return null;

  const [schema, table] = split.parts;
  return { schema, table };
}

/**
 * Build scan bounds over every table generation record. Bounded by the table
 * count, so `TableIdentityStore.load` reads the whole prefix into memory.
 */
export function buildAllTableGenerationScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.TABLE_GENERATION,
    lt: incrementLastByte(SYNC_KEY_PREFIX.TABLE_GENERATION),
  };
}

// ============================================================================
// Pending captures (`pc:`)
// ============================================================================

/**
 * Build the key of one part of a pending-capture note.
 * Format: pc:{sequence}:{part}, both zero-padded so notes scan in the order they were written.
 */
export function buildPendingCaptureKey(sequence: number, part: number): Uint8Array {
  return encoder.encode(`pc:${String(sequence).padStart(16, '0')}:${String(part).padStart(6, '0')}`);
}

/** Parse a pending-capture key, the inverse of {@link buildPendingCaptureKey}. */
export function parsePendingCaptureKey(key: Uint8Array): { sequence: number; part: number } | null {
  const match = /^pc:(\d+):(\d+)$/.exec(decoder.decode(key));
  return match ? { sequence: Number(match[1]), part: Number(match[2]) } : null;
}

/** Build scan bounds over every pending-capture note, oldest first. */
export function buildAllPendingCapturesScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.PENDING_CAPTURE,
    lt: incrementLastByte(SYNC_KEY_PREFIX.PENDING_CAPTURE),
  };
}

// ============================================================================
// Per-row records (`cv:` / `tb:` / `cl:`), keyed by table generation
// ============================================================================

/**
 * Build a column version key.
 * Format: cv:{n}:{generation}{n}:{identity}{n}:{column}
 *
 * Every component is length-prefixed — see {@link joinKeyParts}. The generation
 * is fixed-length base64url and could go bare, but one encoding for every
 * component keeps the parsers uniform.
 */
export function buildColumnVersionKey(
  generation: string,
  identity: string,
  column: string
): Uint8Array {
  assertKeyableIdentifiers(column);
  return encoder.encode(`cv:${joinKeyParts(generation, identity, column)}`);
}

/**
 * Build a tombstone key.
 * Format: tb:{n}:{generation}{n}:{identity}
 */
export function buildTombstoneKey(
  generation: string,
  identity: string
): Uint8Array {
  return encoder.encode(`tb:${joinKeyParts(generation, identity)}`);
}

/**
 * Build a transaction record key.
 * Format: tx:{transactionId}
 */
export function buildTransactionKey(transactionId: string): Uint8Array {
  return encoder.encode(`tx:${transactionId}`);
}

/**
 * Build a peer sync state key (received watermark).
 * Format: ps:{siteId_base64url}
 */
export function buildPeerStateKey(siteId: SiteId): Uint8Array {
  return encoder.encode(`ps:${siteIdToBase64(siteId)}`);
}

/**
 * Build a peer sent state key (sent watermark). Keyed separately from
 * {@link buildPeerStateKey} so the sent and received watermarks never collide.
 * Format: pt:{siteId_base64url}
 */
export function buildPeerSentStateKey(siteId: SiteId): Uint8Array {
  return encoder.encode(`pt:${siteIdToBase64(siteId)}`);
}

/**
 * Parse a peer state key (received `ps:` or sent `pt:` watermark) back to its
 * site id — the inverse of {@link buildPeerStateKey} / {@link buildPeerSentStateKey}.
 * Returns null for a key outside those prefixes or with a malformed suffix.
 */
export function parsePeerStateKey(key: Uint8Array): SiteId | null {
  const keyStr = decoder.decode(key);
  if (!keyStr.startsWith('ps:') && !keyStr.startsWith('pt:')) return null;
  try {
    return siteIdFromBase64(keyStr.slice(3));
  } catch {
    return null;
  }
}

/**
 * The key prefix shared by every migration of one schema object:
 * `sm:{n}:{schema}{n}:{kind}{n}:{object}`.
 *
 * The kind sits BEFORE the object name so one object's migrations stay a single
 * exact prefix (and stay contiguous by version within it). Kept separate from
 * {@link buildTablePrefix}, which the name-keyed two-component `tg:`/`qt:`/`bl:`
 * families share.
 */
function buildSchemaMigrationPrefix(
  schemaName: string,
  kind: SchemaObjectKind,
  objectName: string
): string {
  return `sm:${joinKeyParts(schemaName, kind, objectName)}`;
}

/**
 * Build a schema migration key.
 * Format: sm:{n}:{schema}{n}:{kind}{n}:{object}{version_padded_10}
 *
 * `kind` distinguishes the two things `objectName` can be: for an index
 * migration it is the INDEX name, for every other migration type the TABLE name.
 * Without it a table `orders` and an index `orders` share one version counter,
 * and a concurrent migration of one silently suppresses the other on the
 * receiving replica.
 *
 * The version is fixed-width zero-padded (not length-prefixed) so migrations of
 * one object sort by version within that object's prefix.
 */
export function buildSchemaMigrationKey(
  schemaName: string,
  kind: SchemaObjectKind,
  objectName: string,
  version: number
): Uint8Array {
  assertKeyableIdentifiers(schemaName, objectName);
  const versionPart = version.toString().padStart(10, '0');
  return encoder.encode(`${buildSchemaMigrationPrefix(schemaName, kind, objectName)}${versionPart}`);
}

/**
 * Build a prefix over one `(schema, table)` under `prefix`. Exact: each
 * component's length is carried by the component itself, so no other
 * `(schema, table)` pair can share these bytes (see {@link joinKeyParts}).
 */
function buildTablePrefix(prefix: string, schemaName: string, tableName: string): Uint8Array {
  return encoder.encode(`${prefix}${joinKeyParts(schemaName, tableName)}`);
}

/**
 * Build a prefix over one table GENERATION under `prefix` — exact for the same
 * reason {@link buildTablePrefix} is (the component carries its own length).
 */
function buildGenerationPrefix(prefix: string, generation: string): Uint8Array {
  return encoder.encode(`${prefix}${joinKeyParts(generation)}`);
}

/** Scan bounds over an exact byte prefix. */
export function prefixBounds(prefix: Uint8Array): { gte: Uint8Array; lt: Uint8Array } {
  return { gte: prefix, lt: incrementLastByte(prefix) };
}

/**
 * Build scan bounds for all column versions of a table generation.
 * Returns keys to scan cv:{n}:{generation}*
 */
export function buildTableColumnVersionScanBounds(
  generation: string,
): { gte: Uint8Array; lt: Uint8Array } {
  return prefixBounds(buildGenerationPrefix('cv:', generation));
}

/**
 * The key prefix shared by every column version of one row:
 * `cv:{n}:{generation}{n}:{identity}`.
 */
function buildColumnVersionRowPrefix(generation: string, identity: string): string {
  return `cv:${joinKeyParts(generation, identity)}`;
}

/**
 * Build scan bounds for all column versions of a row.
 * Returns keys to scan cv:{n}:{generation}{n}:{identity}*
 */
export function buildColumnVersionScanBounds(
  generation: string,
  identity: string
): { gte: Uint8Array; lt: Uint8Array } {
  return prefixBounds(encoder.encode(buildColumnVersionRowPrefix(generation, identity)));
}

/**
 * Build scan bounds for all tombstones of a table generation.
 */
export function buildTombstoneScanBounds(
  generation: string
): { gte: Uint8Array; lt: Uint8Array } {
  return prefixBounds(buildGenerationPrefix('tb:', generation));
}

/**
 * Build scan bounds for all schema migrations of one object — a table's or an
 * index's, per `kind`. A table and a same-named index have disjoint bounds.
 */
export function buildSchemaMigrationScanBounds(
  schemaName: string,
  kind: SchemaObjectKind,
  objectName: string
): { gte: Uint8Array; lt: Uint8Array } {
  return prefixBounds(encoder.encode(buildSchemaMigrationPrefix(schemaName, kind, objectName)));
}

/**
 * Increment the last byte of a key to create an exclusive upper bound.
 */
function incrementLastByte(key: Uint8Array): Uint8Array {
  const result = new Uint8Array(key.length);
  result.set(key);
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i] < 255) {
      result[i]++;
      break;
    }
    result[i] = 0;
  }
  return result;
}

/**
 * Build scan bounds for ALL column versions across all tables.
 */
export function buildAllColumnVersionsScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.COLUMN_VERSION,
    lt: incrementLastByte(SYNC_KEY_PREFIX.COLUMN_VERSION),
  };
}

/**
 * Build scan bounds for ALL tombstones across all tables.
 */
export function buildAllTombstonesScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.TOMBSTONE,
    lt: incrementLastByte(SYNC_KEY_PREFIX.TOMBSTONE),
  };
}

/**
 * Build scan bounds for ALL schema migrations across all tables.
 */
export function buildAllSchemaMigrationsScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.SCHEMA_MIGRATION,
    lt: incrementLastByte(SYNC_KEY_PREFIX.SCHEMA_MIGRATION),
  };
}

/**
 * Parse a column version key to extract components.
 * Key format: cv:{n}:{generation}{n}:{identity}{n}:{column}
 *
 * Returns the table GENERATION (resolve it to a name through
 * `TableIdentityStore.nameOf`; `undefined` there means a retired table's leftover)
 * and the pk IDENTITY string — the identity is lossy and cannot be decoded back to
 * values; the raw pk lives in the record VALUE (`ColumnVersion.pk`). The
 * per-component length prefixes make every split unambiguous regardless of what
 * characters any component contains.
 */
export function parseColumnVersionKey(key: Uint8Array): {
  generation: string;
  identity: string;
  column: string;
} | null {
  const keyStr = decoder.decode(key);
  if (!keyStr.startsWith('cv:')) return null;

  const split = splitKeyParts(keyStr.slice(3), 3);
  if (!split || split.remainder.length !== 0) return null;

  const [generation, identity, column] = split.parts;
  return { generation, identity, column };
}

/**
 * Parse a tombstone key to extract components.
 * Key format: tb:{n}:{generation}{n}:{identity}
 *
 * Returns the table generation and the pk IDENTITY string; the raw pk lives in
 * the record VALUE (`Tombstone.pk`).
 */
export function parseTombstoneKey(key: Uint8Array): {
  generation: string;
  identity: string;
} | null {
  const keyStr = decoder.decode(key);
  if (!keyStr.startsWith('tb:')) return null;

  const split = splitKeyParts(keyStr.slice(3), 2);
  if (!split || split.remainder.length !== 0) return null;

  const [generation, identity] = split.parts;
  return { generation, identity };
}

/**
 * Parse a schema migration key to extract components.
 * Key format: sm:{n}:{schema}{n}:{kind}{n}:{object}{version_padded_10}
 *
 * `table` carries the object name whatever its kind — for an `index` key it is
 * the index name, not the table the index is on (which the key never held).
 */
export function parseSchemaMigrationKey(key: Uint8Array): {
  schema: string;
  kind: SchemaObjectKind;
  table: string;
  version: number;
} | null {
  const keyStr = decoder.decode(key);
  if (!keyStr.startsWith('sm:')) return null;

  const split = splitKeyParts(keyStr.slice(3), 3);
  if (!split || !/^\d+$/.test(split.remainder)) return null;

  const [schema, kind, table] = split.parts;
  if (kind !== 'table' && kind !== 'index') return null;

  return { schema, kind, table, version: parseInt(split.remainder, 10) };
}

/**
 * Change log entry type.
 */
export type ChangeLogEntryType = 'column' | 'delete';

/**
 * Serialize an HLC to a sortable key component (30 bytes, big-endian).
 * This format ensures lexicographic ordering matches HLC ordering — the opSeq
 * bytes sit after siteId (the last tiebreak), matching compareHLC.
 */
export function serializeHLCForKey(hlc: HLC): Uint8Array {
  const buffer = new Uint8Array(30);
  const view = new DataView(buffer.buffer);
  // Wall time as big-endian 64-bit
  view.setBigUint64(0, hlc.wallTime, false);
  // Counter as big-endian 16-bit
  view.setUint16(8, hlc.counter, false);
  // Site ID (16 bytes)
  buffer.set(hlc.siteId, 10);
  // Per-transaction sub-order as big-endian 32-bit
  view.setUint32(26, hlc.opSeq, false);
  return buffer;
}

/**
 * Deserialize an HLC from a key component.
 */
export function deserializeHLCFromKey(buffer: Uint8Array): HLC {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const wallTime = view.getBigUint64(0, false);
  const counter = view.getUint16(8, false);
  const siteId = new Uint8Array(buffer.slice(10, 26));
  const opSeq = view.getUint32(26, false);
  return { wallTime, counter, siteId, opSeq };
}

/**
 * Build a change log key.
 * Format: cl:{position_bytes}{type_byte}{n}:{generation}{n}:{identity}[{n}:{column}]
 *
 * `position` is the fact's FILING POSITION (`metadata/filing-position.ts`), not its
 * origin timestamp: it comes first so a range scan reads facts in the order this replica
 * filed them. The two are equal for a fact written here.
 * type_byte: 0x01 for column change, 0x02 for delete
 * Every text component is length-prefixed — see {@link joinKeyParts}.
 */
export function buildChangeLogKey(
  position: HLC,
  entryType: ChangeLogEntryType,
  generation: string,
  identity: string,
  column?: string
): Uint8Array {
  assertKeyableIdentifiers(...(column !== undefined ? [column] : []));
  const positionBytes = serializeHLCForKey(position);
  const typeByte = entryType === 'column' ? 0x01 : 0x02;
  // `!== undefined`, not truthiness: a zero-length column name must still emit its
  // (empty) component, or the builder would write 2 parts where `parseChangeLogKey`
  // demands 3 for a `column` entry and the record would read back as unparseable.
  const suffix = column !== undefined
    ? joinKeyParts(generation, identity, column)
    : joinKeyParts(generation, identity);
  const suffixBytes = encoder.encode(suffix);

  // cl: (3) + position (30) + type (1) + suffix
  const key = new Uint8Array(3 + 30 + 1 + suffixBytes.length);
  key.set(SYNC_KEY_PREFIX.CHANGE_LOG, 0);
  key.set(positionBytes, 3);
  key[33] = typeByte;
  key.set(suffixBytes, 34);

  return key;
}

/**
 * Build scan bounds for change log entries filed strictly after a given position.
 * Returns keys to scan cl:{sincePosition}* to end of change log.
 */
export function buildChangeLogScanBoundsAfter(sincePosition: HLC): { gte: Uint8Array; lt: Uint8Array } {
  const positionBytes = serializeHLCForKey(sincePosition);
  // Start just after sincePosition
  const gte = new Uint8Array(3 + 30);
  gte.set(SYNC_KEY_PREFIX.CHANGE_LOG, 0);
  gte.set(incrementHLCBytes(positionBytes), 3);

  return {
    gte,
    lt: incrementLastByte(SYNC_KEY_PREFIX.CHANGE_LOG),
  };
}

/**
 * Build scan bounds for all change log entries.
 */
export function buildAllChangeLogScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.CHANGE_LOG,
    lt: incrementLastByte(SYNC_KEY_PREFIX.CHANGE_LOG),
  };
}

/**
 * Increment HLC bytes to get the next possible HLC key prefix.
 */
function incrementHLCBytes(hlcBytes: Uint8Array): Uint8Array {
  const result = new Uint8Array(hlcBytes.length);
  result.set(hlcBytes);
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i] < 255) {
      result[i]++;
      break;
    }
    result[i] = 0;
  }
  return result;
}

/**
 * Parse a change log key to extract components. `position` is the entry's filing
 * position; its origin timestamp is in the entry's VALUE (see `ChangeLogStore`).
 */
export function parseChangeLogKey(key: Uint8Array): {
  position: HLC;
  entryType: ChangeLogEntryType;
  generation: string;
  identity: string;
  column?: string;
} | null {
  // Minimum: cl: (3) + position (30) + type (1) + some suffix
  if (key.length < 35) return null;

  const prefixStr = decoder.decode(key.slice(0, 3));
  if (prefixStr !== 'cl:') return null;

  const position = deserializeHLCFromKey(key.slice(3, 33));

  const typeByte = key[33];
  const entryType: ChangeLogEntryType = typeByte === 0x01 ? 'column' : 'delete';

  const suffixStr = decoder.decode(key.slice(34));

  // Parse suffix: {n}:{generation}{n}:{identity}[{n}:{column}]
  const split = splitKeyParts(suffixStr, entryType === 'column' ? 3 : 2);
  if (!split || split.remainder.length !== 0) return null;

  const [generation, identity] = split.parts;
  if (entryType === 'column') {
    return { position, entryType, generation, identity, column: split.parts[2] };
  }
  // Delete entry - no column
  return { position, entryType, generation, identity };
}

/**
 * Build a quarantine key for a held out-of-basis straggler change.
 * Format: qt:{n}:{schema}{n}:{table} + hlc_bytes(30) + type_byte(1) + {n}:{raw_identity}[{n}:{column}]
 *
 * Unlike the change log (`cl:`), the table prefix comes BEFORE the timestamp, so the
 * range scans by `(schema, table)` for operator inspection, and the timestamp is the
 * change's own origin HLC: a held change is never filed, so it has no position. The HLC + type + pk
 * (+ column) suffix make the key idempotent: re-applying the same straggler
 * change (same HLC) overwrites its own entry rather than accumulating.
 *
 * The pk component uses the RAW identity encoding ({@link encodeRawPkIdentity})
 * deliberately: a quarantined table is out of the local basis, so no schema —
 * and hence no collation/transform keying — can exist for it. Raw is sound here
 * because the `(hlc, type)` component already makes the key unique per change,
 * and it is bigint-safe (the former `JSON.stringify` threw on a bigint pk).
 *
 * The value (not the key) carries the serialized change verbatim, so quarantine
 * keys are written and pruned but never parsed back.
 */
export function buildQuarantineKey(
  schemaName: string,
  tableName: string,
  hlc: HLC,
  entryType: ChangeLogEntryType,
  pk: SqlValue[],
  column?: string
): Uint8Array {
  assertKeyableIdentifiers(schemaName, tableName, ...(column !== undefined ? [column] : []));
  const prefixBytes = buildTablePrefix('qt:', schemaName, tableName);
  const hlcBytes = serializeHLCForKey(hlc);
  const typeByte = entryType === 'column' ? 0x01 : 0x02;
  const rawIdentity = encodeRawPkIdentity(pk);
  const suffix = column !== undefined
    ? joinKeyParts(rawIdentity, column)
    : joinKeyParts(rawIdentity);
  const suffixBytes = encoder.encode(suffix);

  const key = new Uint8Array(prefixBytes.length + 30 + 1 + suffixBytes.length);
  let offset = 0;
  key.set(prefixBytes, offset); offset += prefixBytes.length;
  key.set(hlcBytes, offset); offset += 30;
  key[offset] = typeByte; offset += 1;
  key.set(suffixBytes, offset);
  return key;
}

/**
 * Build scan bounds over quarantine entries.
 * - both `schemaName` and `tableName`: a single table's held changes.
 * - `schemaName` only: all held changes in that schema — `qt:{n}:{schema}` is
 *   exact, since the schema's own length prefix terminates it (a different
 *   schema differs in either that length or its text).
 * - neither: every quarantine entry (the GC sweep).
 */
export function buildQuarantineScanBounds(
  schemaName?: string,
  tableName?: string
): { gte: Uint8Array; lt: Uint8Array } {
  if (schemaName !== undefined && tableName !== undefined) {
    return prefixBounds(buildTablePrefix('qt:', schemaName, tableName));
  }
  if (schemaName !== undefined) {
    return prefixBounds(encoder.encode(`qt:${joinKeyParts(schemaName)}`));
  }
  return {
    gte: SYNC_KEY_PREFIX.QUARANTINE,
    lt: incrementLastByte(SYNC_KEY_PREFIX.QUARANTINE),
  };
}

/**
 * Build a basis-table lifecycle key.
 * Format: bl:{n}:{schema}{n}:{table} (both lowercased — basis relations are keyed
 * lowercased throughout the lens deployment snapshot, so the lifecycle key
 * matches `relationBacking` / `derivation.sourceTables` keys exactly).
 *
 * One record per basis table; the value carries the full
 * {@link import('./basis-lifecycle.js').BasisTableLifecycleRecord}, so the key
 * is written and iterated but never parsed back.
 */
export function buildBasisLifecycleKey(schemaName: string, tableName: string): Uint8Array {
  assertKeyableIdentifiers(schemaName, tableName);
  return buildTablePrefix('bl:', schemaName.toLowerCase(), tableName.toLowerCase());
}

/**
 * Build scan bounds over all basis-table lifecycle records (operator
 * introspection / `getBasisTableLifecycle`). The volume is bounded by the basis
 * table count.
 */
export function buildAllBasisLifecycleScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.BASIS_LIFECYCLE,
    lt: incrementLastByte(SYNC_KEY_PREFIX.BASIS_LIFECYCLE),
  };
}

/**
 * Build a snapshot checkpoint key — the resume position of one streaming
 * snapshot apply.
 * Format: sc:{snapshotId}
 *
 * Unlike `cv:` / `tb:` / `cl:`, this suffix is NOT length-prefixed and has no
 * `parse…Key` counterpart: it is a single UUID, which cannot contain the `:`
 * separator, so nothing can shift the split. Callers that need the id back read
 * the `snapshotId` field of the record VALUE (see `snapshot-stream.ts`).
 */
export function buildSnapshotCheckpointKey(snapshotId: string): Uint8Array {
  return encoder.encode(`sc:${snapshotId}`);
}

/**
 * Build scan bounds over every saved snapshot checkpoint. A non-empty scan means
 * a streaming snapshot apply cleared local metadata and never reached its footer,
 * so this replica's data is partial (see `listSnapshotCheckpoints`).
 */
export function buildAllSnapshotCheckpointScanBounds(): { gte: Uint8Array; lt: Uint8Array } {
  return {
    gte: SYNC_KEY_PREFIX.SNAPSHOT_CHECKPOINT,
    lt: incrementLastByte(SYNC_KEY_PREFIX.SNAPSHOT_CHECKPOINT),
  };
}
