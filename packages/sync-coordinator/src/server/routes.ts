/**
 * HTTP routes for sync operations.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { siteIdFromBase64, deserializeHLC, serializeHLCForTransport, type HLC, type ChangeSet, type SerializedChangeSet } from '@quereus/sync';
import type { CoordinatorService } from '../service/coordinator-service.js';
import { StoreUnavailableError } from '../service/store-manager.js';
import type { AuthContext, ClientIdentity } from '../service/types.js';
import { httpLog } from '../common/logger.js';
import { serializeChangeSet, deserializeChangeSet, serializeSnapshotChunk } from '../common/index.js';

/**
 * Register sync HTTP routes.
 */
export function registerRoutes(
  app: FastifyInstance,
  service: CoordinatorService,
  basePath: string
): void {
  // Helper to extract auth context from request
  const getAuthContext = (request: FastifyRequest, databaseId: string): AuthContext => {
    const authHeader = request.headers.authorization;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : authHeader;

    const siteIdRaw = request.headers['x-site-id'] as string | undefined;

    return {
      databaseId,
      token,
      siteIdRaw,
      siteId: siteIdRaw ? siteIdFromBase64(siteIdRaw) : undefined,
      request,
    };
  };

  // Helper for error responses
  const errorResponse = (reply: FastifyReply, code: string, message: string, status = 400) => {
    return reply.status(status).send({
      ok: false,
      error: { code, message },
    });
  };

  // Reply to a request that threw. The caller logs the error itself.
  const failureResponse = (reply: FastifyReply, err: unknown, code: string, message: string) => {
    return err instanceof StoreUnavailableError
      ? errorResponse(reply, StoreUnavailableError.CLIENT_CODE, StoreUnavailableError.CLIENT_MESSAGE, 503)
      : errorResponse(reply, code, message, 500);
  };

  // Validate database ID from path parameter
  // NOTE: IDs over Fastify's default 100-character maxParamLength never reach this check: the router answers 414 with no CORS header, while the WebSocket handshake accepts them. If a custom isValidDatabaseId hook permits longer IDs, set maxParamLength in server.ts.
  const validateDatabaseId = (request: FastifyRequest, reply: FastifyReply): string | null => {
    const params = request.params as { databaseId?: string };
    const databaseId = params.databaseId;
    if (!databaseId || !service.isValidDatabaseId(databaseId)) {
      errorResponse(reply, 'INVALID_DATABASE_ID', `Invalid database ID: ${databaseId}`, 400);
      return null;
    }
    return databaseId;
  };

  // Authenticate and get client identity
  const authenticate = async (request: FastifyRequest, reply: FastifyReply, databaseId: string): Promise<ClientIdentity | null> => {
    try {
      const context = getAuthContext(request, databaseId);
      return await service.authenticate(context);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Authentication failed';
      errorResponse(reply, 'AUTH_FAILED', message, 401);
      return null;
    }
  };

  // GET /status - Health check and stats
  app.get(`${basePath}/status`, async (_request, reply) => {
    httpLog('GET %s/status', basePath);
    const status = service.getStatus();
    return reply.send({ ok: true, data: status });
  });

  // GET /metrics - Prometheus metrics
  app.get(`${basePath}/metrics`, async (_request, reply) => {
    httpLog('GET %s/metrics', basePath);
    const metrics = service.getMetrics();
    const output = metrics.registry.format();
    return reply
      .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(output);
  });

  // GET /:databaseId/changes - Get changes since HLC
  app.get(`${basePath}/:databaseId/changes`, async (request, reply) => {
    const databaseId = validateDatabaseId(request, reply);
    if (!databaseId) return;

    httpLog('GET %s/%s/changes', basePath, databaseId);

    const client = await authenticate(request, reply, databaseId);
    if (!client) return;

    try {
      const query = request.query as { sinceHLC?: string };
      let sinceHLC: HLC | undefined;

      if (query.sinceHLC) {
        // HLC is passed as base64-encoded serialized form
        const hlcBytes = Buffer.from(query.sinceHLC, 'base64');
        sinceHLC = deserializeHLC(hlcBytes);
      }

      const outcome = await service.getChangesSince(databaseId, client, sinceHLC);
      if (outcome.kind === 'snapshot-required') {
        // 409: the request is well-formed but conflicts with the store's state
        // (its history no longer reaches back to `sinceHLC`). The floor rides in
        // the body so the caller can see how far behind it is.
        return reply.status(409).send({
          ok: false,
          error: {
            code: 'SNAPSHOT_REQUIRED',
            message: 'Watermark predates the delta floor: deletions the client needs have been pruned; take a full snapshot',
            deltaFloor: serializeHLCForTransport(outcome.deltaFloor),
          },
        });
      }
      const serializedChanges = outcome.changeSets.map(cs => serializeChangeSet(cs));

      return reply.send({ ok: true, data: { changes: serializedChanges } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to get changes';
      httpLog('GET /%s/changes error: %s', databaseId, message);
      return failureResponse(reply, err, 'GET_CHANGES_FAILED', message);
    }
  });

  // POST /:databaseId/changes - Apply changes from client
  app.post(`${basePath}/:databaseId/changes`, async (request, reply) => {
    const databaseId = validateDatabaseId(request, reply);
    if (!databaseId) return;

    httpLog('POST %s/%s/changes', basePath, databaseId);

    const client = await authenticate(request, reply, databaseId);
    if (!client) return;

    try {
      const body = request.body as { changes: unknown[] };
      if (!body.changes || !Array.isArray(body.changes)) {
        return errorResponse(reply, 'INVALID_BODY', 'Request body must contain changes array');
      }

      // Untrusted HTTP JSON: cast to the wire shape at the codec boundary. The
      // codec reads defensively, so malformed input degrades the same way it did
      // before this codec was shared.
      // NOTE: unlike the WebSocket path, these REST endpoints carry no
      // protocolVersion and run no version gate — a purely-HTTP client on a
      // drifted PROTOCOL_VERSION is not detected here. Fine while all first-party
      // clients sync over WebSocket (which IS gated); if a REST-only client ever
      // ships, add version negotiation to these routes (header or body field).
      const changes: ChangeSet[] = body.changes.map(cs => deserializeChangeSet(cs as SerializedChangeSet));

      const result = await service.applyChanges(databaseId, client, changes);
      return reply.send({ ok: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to apply changes';
      httpLog('POST /%s/changes error: %s', databaseId, message);
      return failureResponse(reply, err, 'APPLY_CHANGES_FAILED', message);
    }
  });

  // GET /:databaseId/snapshot - Stream full snapshot
  app.get(`${basePath}/:databaseId/snapshot`, async (request, reply) => {
    const databaseId = validateDatabaseId(request, reply);
    if (!databaseId) return;

    httpLog('GET %s/%s/snapshot', basePath, databaseId);

    const client = await authenticate(request, reply, databaseId);
    if (!client) return;

    try {
      // Stream snapshot as newline-delimited JSON
      reply.raw.setHeader('Content-Type', 'application/x-ndjson');
      reply.raw.setHeader('Transfer-Encoding', 'chunked');

      for await (const chunk of service.getSnapshotStream(databaseId, client)) {
        const serialized = JSON.stringify(serializeSnapshotChunk(chunk)) + '\n';
        reply.raw.write(serialized);
      }

      reply.raw.end();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to get snapshot';
      httpLog('GET /%s/snapshot error: %s', databaseId, message);
      // Write an error chunk so NDJSON clients can detect the failure
      const error = err instanceof StoreUnavailableError ? StoreUnavailableError.CLIENT_MESSAGE : message;
      reply.raw.write(JSON.stringify({ error }) + '\n');
      reply.raw.end();
    }
  });
}

