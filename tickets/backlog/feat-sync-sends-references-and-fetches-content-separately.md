description: When two copies of a database are kept in step, a photo or video stored in a row is sent whole, as text, inside the change that carries the row, and the bookkeeping keeps further copies of it. Let the row travel with only a short reference, and let each copy fetch the content itself, separately and when it needs it.
prereq: content-store-for-memory-tables, feat-store-keeps-large-content-outside-its-row-json
tradeoffs: It needs a second transfer path between peers (ask for content, send it in ranges, resume it, verify it) and a policy for which content each copy keeps, which is a protocol of its own; an application can get the same result today by keeping content in a service outside the database and replicating only its key.
architecture: docs/sync.md
files:
  - packages/quereus-sync/src/metadata/column-version.ts     # encodeSqlValue (l.123): a binary value is {"__bin": base64} in JSON; a column version stores the value and the prior value
  - packages/quereus-sync/src/create-sync-module.ts          # sync wraps the persistent store module (l.1-6)
  - packages/quereus-sync/src/sync/protocol.ts               # the sync data structures a transport carries
  - packages/quereus-sync/src/sync/snapshot-stream.ts        # streamed snapshots, which carry every value of every row
  - packages/quereus-sync/src/sync/wire.ts                   # wire encoding
  - packages/quereus-sync-client/                            # the WebSocket client, the one shipped transport
  - packages/sync-coordinator/                               # the server side
  - packages/quereus/src/vtab/content-store.ts               # ContentStore: stat reports locality; read takes from and waitMs
  - docs/sync.md                                             # the sync document (9,999 words on 2026-12-11, cap 12,000)
  - docs/module-content-store.md                             # the contract
----

# Sync sends references and fetches content separately

## The problem

`@quereus/sync` keeps copies of a database in step by exchanging per-column changes. Every value it handles is encoded as JSON, and a binary value becomes base64 text inside it (`encodeSqlValue`, `packages/quereus-sync/src/metadata/column-version.ts:123`). For a column that holds a photo or a video this means:

- The whole value is sent with every change to that column and in every snapshot, in one message, a third larger than its bytes.
- The bookkeeping for a column keeps the value, and the value before it, in the same encoding.
- A copy cannot have the row without the bytes. There is no way to list a conversation's attachments on a phone without downloading them all.

GitHub issue #40 asked for exactly the opposite: rows that arrive first, content fetched on demand, and "known but not on this machine yet" as an ordinary state.

## What the contract already gives

With the content-store contract (see `docs/module-content-store.md`), a column of a reference type holds a short text reference and the bytes are kept by the table's content store. A reference is ordinary text, so sync already replicates it with no change, and a row can arrive on a copy that does not hold the content. The contract names that state: `stat` answers with a `locality` of `'elsewhere'` or `'unknown'`, and `read` ends with the not-on-this-machine error unless the store can fetch.

Sync is built on the persistent store module (`packages/quereus-sync/src/create-sync-module.ts`), so this work needs that module's content store first (`feat-store-keeps-large-content-outside-its-row-json`).

## What is wanted

- A copy that receives a row holding a reference can obtain the content from a peer that has it, through the same transport abstraction sync already uses, without the content passing through a change or a snapshot.
- A host reads through the ordinary store: `read(ref)` fetches when the content is not here; `read(ref, { from: 'here' })` never fetches; `waitMs` bounds the wait; `stat(ref, { probe: true })` may ask peers. The content store on a synced database answers all four `locality` values truthfully.
- Content is fetched in ranges, can be resumed after a dropped connection, and is verified against its reference before it is reported as here.
- The host chooses when content is fetched: on first read, or eagerly for chosen tables or rows. The default is on first read.
- Content one copy holds and no committed row on that copy references is reclaimed there, by the store's ordinary rule. A copy must not discard content that a row it has not yet received will reference; the plan has to say how the holding period and the order of arrival interact.
- A peer that lacks the content says so, and the requester tries another or reports not on this machine.
- Columns of type `blob` are unchanged.

## Things the plan will have to deal with

- **Where a peer gets content from.** The coordinator (`packages/sync-coordinator/`), the peer that wrote the row, or any peer; and whether the coordinator stores content at all.
- **A row that arrives before its content, and content that never arrives.** What a host sees, for how long, and what it can do.
- **Deletes.** A row deleted on one copy while another is fetching its content.
- **Conflict resolution.** Two copies set different references on one column; the loser's content has no committed row and is reclaimed. Confirm that follows from the existing column-level rule with nothing added.
- **Snapshots.** A new copy built from a snapshot receives references only, and fetches content by the same path.
- **Authorisation.** Whether holding a reference is enough to be given the content.
- **Transports.** Only the WebSocket client ships today (`docs/sync.md` § Current limitations); the content path should not assume it.
- **The isolation wrapper.** Design and test against the store behind `IsolationModule`.

## Out of scope

Changing how `blob` values are encoded in changes and snapshots. That cost remains for inline binary values and would be its own ticket.
