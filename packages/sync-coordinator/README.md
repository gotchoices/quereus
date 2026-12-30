# @quereus/sync-coordinator

> **Stability: Experimental** — a research track; the API, the HTTP/WebSocket wire
> protocol, and the on-disk state may change or disappear without notice, in any release
> including a patch. See [Stability Tiers](../../docs/stability.md#tiers).

Standalone coordinator backend for [@quereus/sync](../quereus-sync) — a production-ready server for multi-master CRDT replication.

## Features

- **Production Ready**: Built with Fastify for high performance
- **Transport Flexibility**: HTTP polling and WebSocket real-time push
- **Extensible Hooks**: Custom authentication, authorization, and change validation
- **Zero Configuration**: Sensible defaults, configurable via CLI, env, or file

## Installation

```bash
npm install @quereus/sync-coordinator
```

## Quick Start

### CLI

```bash
# Start with defaults (port 3000, no auth)
npx sync-coordinator

# Custom port and debug logging
npx sync-coordinator --port 8080 --debug "sync-coordinator:*"

# With token authentication
npx sync-coordinator --auth-mode token-whitelist --auth-tokens "secret1,secret2"
```

### Programmatic

```typescript
import { createCoordinatorServer, loadConfig } from '@quereus/sync-coordinator';

const config = loadConfig({
  overrides: {
    port: 8080,
    dataDir: './data',
  }
});

const server = await createCoordinatorServer({ config });
await server.start();
```

## Configuration

Configuration sources (highest priority first):
1. CLI arguments
2. Environment variables
3. Config file (`sync-coordinator.json`)
4. Defaults

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `SYNC_HOST` | Host to bind | `0.0.0.0` |
| `SYNC_PORT` | Port to listen | `3000` |
| `SYNC_BASE_PATH` | Base path for routes | `/sync` |
| `SYNC_DATA_DIR` | LevelDB data directory | `./.data` |
| `SYNC_CORS_ORIGIN` | CORS origins (`true`, `false`, or comma-separated) | `true` |
| `SYNC_AUTH_MODE` | Auth mode: `none`, `token-whitelist` | `none` |
| `SYNC_AUTH_TOKENS` | Comma-separated allowed tokens | — |
| `SYNC_RETENTION_HORIZON_MS` | How long deletion markers and quarantined changes are kept | `2592000000` (30 days) |
| `SYNC_BATCH_SIZE` | Max changes per sync batch | `1000` |

### Housekeeping

The coordinator sweeps every database it currently has open once an hour, dropping
deletion markers and quarantined changes older than `SYNC_RETENTION_HORIZON_MS`. Only
already-open databases are swept — a database nobody is connected to keeps its expired
records until a client next opens it. See `docs/sync-unknown-tables.md` § *Who drives the sweep*.

A client that has been offline for longer than the retention horizon is refused incremental
sync (`snapshot_required` over WebSocket, `409 SNAPSHOT_REQUIRED` over HTTP) and takes a
full snapshot instead; `sync_delta_refused_total` counts those refusals — a steady rate means
`SYNC_RETENTION_HORIZON_MS` is shorter than real client absences.

### S3 Durable Storage (Optional)

Enable S3 batch storage for durability and disaster recovery:

| Variable | Description | Default |
|----------|-------------|---------|
| `S3_BUCKET` | S3 bucket name (required to enable) | — |
| `S3_REGION` | AWS region | `us-east-1` |
| `S3_ENDPOINT` | Custom endpoint for MinIO/compatible | — |
| `S3_ACCESS_KEY_ID` | AWS access key | — |
| `S3_SECRET_ACCESS_KEY` | AWS secret key | — |
| `S3_FORCE_PATH_STYLE` | Use path-style URLs (for MinIO) | `false` |
| `S3_KEY_PREFIX` | Key prefix for all objects | — |
| `DISK_EVICTION_ENABLED` | Enable disk eviction for idle stores backed by S3 (auto-enabled with `S3_BUCKET`) | `true` if S3 set |
| `DISK_EVICTION_IDLE_MS` | Idle time (ms) before a closed store's local directory is deleted | `3600000` (1 hr) |

When S3 is configured, local LevelDB directories act as a write-back cache. After a store is closed (idle 5 min) and remains unused for `DISK_EVICTION_IDLE_MS`, its local directory is deleted — provided everything in it can be restored from S3. On next access, the store is automatically restored from S3.

**When a local copy is deleted.** The server confirms a client's changes before their upload to S3 has finished, so an upload can fail after the confirmation. It then uploads a snapshot instead of deleting the local copy, and deletes the copy after the next idle period. While S3 cannot be reached, nothing is deleted and the disk can fill; the log (`DEBUG=sync-coordinator:service`) names each database that is kept. Losing the disk before a failed upload has been made up for still loses those changes.

After a restart the server does not know what its local copies hold. Before the first snapshot of each, it downloads the database from S3 and adds whatever the copy lacks, so expect one extra download per database. No snapshot of that copy is uploaded while the newest one in S3 cannot be read. A copy that holds an unfinished snapshot transfer is neither uploaded nor deleted; if the log reports one, stop the server, keep a copy of the folder, remove the folder, and start the server.

Change data only through `CoordinatorService.applyChanges`: a change applied directly to a store of its `storeManager` is not uploaded, and is lost when the local copy is deleted.

**Restore.** A database without a complete local copy is filled from its newest snapshot and the batches uploaded after it, or from all of its batches if it has no snapshot yet. While that runs, its folder holds an empty file `RESTORE_PENDING`. If the download fails or the process stops, the file stays, and the next open empties the store and restores again. An unfinished copy is never served:

- While S3 cannot be reached, WebSocket clients get the temporary error `STORE_UNAVAILABLE` and reconnect by themselves, and the HTTP `changes` routes answer `503` with the same code. The cause is in the log (`DEBUG=sync-coordinator:service`), with the key of the S3 object if a snapshot or batch could not be read.
- A folder that still holds `RESTORE_PENDING` is also refused when the server runs without S3. Configure S3 again, or remove the folder to start with an empty database.

**Copies damaged by 6.4.0 and earlier.** Those versions served a copy whose restore had failed, and could upload it as the newest snapshot. Such a copy looks like a complete one, so the server cannot detect it. What S3 still holds is added to it before its next snapshot, but not while the copy is only being read, and not if a bad snapshot is already the newest. If a database lost data after a failed restore: stop the server, keep a copy of the database's local folder, remove the bad snapshot from the bucket if one was uploaded, remove the folder, and start the server.

#### Local Testing with MinIO

```bash
# Start MinIO (Docker)
docker run -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=minioadmin \
  -e MINIO_ROOT_PASSWORD=minioadmin \
  minio/minio server /data --console-address ":9001"

# Create bucket via MinIO Console at http://localhost:9001

# Run coordinator with MinIO
S3_BUCKET=sync-batches \
S3_ENDPOINT=http://localhost:9000 \
S3_ACCESS_KEY_ID=minioadmin \
S3_SECRET_ACCESS_KEY=minioadmin \
S3_FORCE_PATH_STYLE=true \
npx sync-coordinator
```

### CLI Options

```bash
npx sync-coordinator --help
```

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/sync/status` | GET | Health check and stats |
| `/sync/metrics` | GET | Prometheus metrics |
| `/sync/:databaseId/changes` | GET | Get changes since HLC |
| `/sync/:databaseId/changes` | POST | Apply changes |
| `/sync/:databaseId/snapshot` | GET | Stream full snapshot (NDJSON) |
| `/sync/ws` | WS | WebSocket for real-time sync |

## Prometheus Metrics

The `/sync/metrics` endpoint exposes metrics in Prometheus format:

```
sync_websocket_connections_active    # Current WebSocket connections
sync_websocket_connections_total     # Total connections since startup
sync_http_requests_total             # HTTP requests by endpoint/status
sync_changes_applied_total           # Changes applied
sync_changes_received_total          # Changes received from clients
sync_changes_rejected_total          # Changes rejected during validation
sync_changes_broadcast_total         # Changes broadcast to clients
sync_broadcast_errors_total          # Broadcast send failures
sync_delta_refused_total             # get_changes refused: watermark below the delta floor (snapshot required)
sync_snapshot_requests_total         # Snapshot requests
sync_snapshot_chunks_total           # Snapshot chunks sent
sync_auth_attempts_total             # Authentication attempts
sync_auth_failures_total             # Authentication failures
sync_apply_changes_duration_seconds  # Apply operation duration histogram
sync_get_changes_duration_seconds    # Get changes duration histogram
sync_change_batch_size               # Change batch size histogram
```

## Custom Hooks

Extend the coordinator with custom logic:

```typescript
import { createCoordinatorServer, loadConfig, type CoordinatorHooks } from '@quereus/sync-coordinator';

const hooks: CoordinatorHooks = {
  async onAuthenticate(ctx) {
    const user = await verifyJWT(ctx.token);
    return { userId: user.id, siteId: ctx.siteId! };
  },
  
  async onAuthorize(client, operation) {
    return checkPermissions(client.userId, operation);
  },
  
  async onBeforeApplyChanges(client, changes) {
    // Filter or reject changes
    return { approved: changes, rejected: [] };
  }
};

const server = await createCoordinatorServer({ 
  config: loadConfig(), 
  hooks 
});
```

## Debug Logging

Uses the `debug` library:

```bash
# All coordinator logs
DEBUG=sync-coordinator:* npx sync-coordinator

# Specific namespaces
DEBUG=sync-coordinator:ws,sync-coordinator:auth npx sync-coordinator
```

Namespaces: `server`, `http`, `ws`, `service`, `auth`, `config`

## Development

```bash
npm run build    # Compile TypeScript
npm run dev      # Build and run
npm test         # Run tests
```

## Related Packages

- [`@quereus/sync`](../quereus-sync/) - Client-side sync module
- [`@quereus/sync-client`](../quereus-sync-client/) - WebSocket sync client
- [`@quereus/store`](../quereus-store/) - Storage base layer

## License

MIT

