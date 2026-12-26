import type { FastifyInstance, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import { z } from "zod";
import { getPublicBaseUrl } from "../lib/app-settings.js";
import { requireTunnelAccess } from "../lib/auth.js";
import {
  acceptMachineReport,
  listRemoteFolder,
  prepareDownload,
  prepareUpload,
  printable,
  relayForClient,
  relayForMachine,
  RemoteFileError,
  sendStoredFile,
  waitForClient
} from "../lib/remote-files/relay.js";
import { contentDisposition } from "./files.js";

const tunnelParams = z.object({ id: z.string().uuid() });
const tokenParams = z.object({ token: z.string().min(1).max(100) });
const remotePath = z.string().max(4_000).refine((value) => !value.includes("\0"), "A path cannot contain a null character");
const listQuery = z.object({ path: remotePath.default("") });
const downloadBody = z.object({ path: remotePath.min(1), limit: z.number().int().min(1).optional() });
const uploadBody = z.object({
  folder: remotePath.min(1),
  name: z.string().min(1).max(255).refine((value) => !/[/\\\0]/.test(value) && value !== "." && value !== "..", "Not a valid file name"),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  overwrite: z.boolean().default(false)
});
const storedBody = z.object({ path: z.string().min(1).max(2_000), folder: remotePath.min(1), overwrite: z.boolean().default(false) });
const offsetQuery = z.object({ offset: z.coerce.number().int().min(0).default(0) });
const stateQuery = z.object({ wait: z.string().optional() });

// A transfer is one request per chunk, and every request needs a 256-bit
// token, so this only bounds a client that has gone wrong.
const rateLimit = { max: 1_200, timeWindow: "1 minute" };

function requester(request: FastifyRequest) {
  return { userId: request.authUser!.id, ipAddress: request.ip };
}

export async function remoteFileRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/tunnels/:id/remote-files", { preHandler: requireTunnelAccess("full") }, async (request) => {
    const { id } = tunnelParams.parse(request.params);
    const listing = await listRemoteFolder(id, listQuery.parse(request.query).path, requester(request));
    return {
      ...listing,
      entries: listing.entries.map(({ modifiedMs, ...entry }) => {
        const modified = modifiedMs === null ? null : new Date(modifiedMs);
        return { ...entry, modifiedAt: modified && !Number.isNaN(modified.getTime()) ? modified.toISOString() : null };
      })
    };
  });

  // Both of these return once the machine has the file open, so a missing
  // file or a full disk is an ordinary error here rather than a broken
  // download later. The bytes then move through the URL they return.
  app.post("/api/tunnels/:id/remote-files/downloads", { preHandler: requireTunnelAccess("full") }, async (request, reply) => {
    const { id } = tunnelParams.parse(request.params);
    const body = downloadBody.parse(request.body);
    const relay = await prepareDownload(id, body.path, requester(request), body.limit);
    const path = `/api/public/remote-files/transfers/${relay.clientToken}/content`;
    return reply.code(201).send({ name: relay.name, size: relay.size, fileSize: relay.fileSize, path, url: `${await getPublicBaseUrl()}${path}` });
  });

  app.post("/api/tunnels/:id/remote-files/uploads", { preHandler: requireTunnelAccess("full") }, async (request, reply) => {
    const { id } = tunnelParams.parse(request.params);
    const relay = await prepareUpload(id, uploadBody.parse(request.body), requester(request));
    const path = `/api/public/remote-files/transfers/${relay.clientToken}`;
    return reply.code(201).send({ name: relay.name, size: relay.size, path, url: `${await getPublicBaseUrl()}${path}/content` });
  });

  // Nothing to send here: cfman streams the stored file by itself, and the
  // returned path reports how far it is.
  app.post("/api/tunnels/:id/remote-files/uploads/from-storage", { preHandler: requireTunnelAccess("full") }, async (request, reply) => {
    const { id } = tunnelParams.parse(request.params);
    const relay = await sendStoredFile(id, storedBody.parse(request.body), requester(request));
    const path = `/api/public/remote-files/transfers/${relay.clientToken}`;
    return reply.code(201).send({ name: relay.name, size: relay.size, path, url: `${await getPublicBaseUrl()}${path}` });
  });

  // The operator's end of a transfer.
  app.get("/api/public/remote-files/transfers/:token", { config: { rateLimit } }, async (request) => {
    return relayForClient(tokenParams.parse(request.params).token).state();
  });

  app.delete("/api/public/remote-files/transfers/:token", { config: { rateLimit } }, async (request) => {
    relayForClient(tokenParams.parse(request.params).token).finish({ ok: false, error: "The transfer was cancelled" });
    return { success: true };
  });

  // No automatic HEAD route on either stream: it would use up the transfer.
  app.get("/api/public/remote-files/transfers/:token/content", { config: { rateLimit }, exposeHeadRoute: false }, async (request, reply) => {
    const relay = relayForClient(tokenParams.parse(request.params).token);
    if (relay.kind !== "download") throw new RemoteFileError(409, "This transfer is an upload");
    relay.assertOpen();
    relay.attachSink(reply.raw, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": contentDisposition(printable(relay.name), false)
    });
    return reply.hijack();
  });

  // The machine's end.
  app.post("/api/public/remote-files/machine/:token/report", { config: { rateLimit }, bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    acceptMachineReport(relayForMachine(tokenParams.parse(request.params).token), request.body);
    return { success: true };
  });

  app.get("/api/public/remote-files/machine/:token/state", { config: { rateLimit } }, async (request) => {
    const relay = relayForMachine(tokenParams.parse(request.params).token);
    if (stateQuery.parse(request.query).wait) await waitForClient(relay);
    return relay.state();
  });

  app.get("/api/public/remote-files/machine/:token/content", { config: { rateLimit }, exposeHeadRoute: false }, async (request, reply) => {
    const relay = relayForMachine(tokenParams.parse(request.params).token);
    if (relay.kind !== "upload") throw new RemoteFileError(409, "This transfer is a download");
    relay.assertOpen();
    relay.attachSink(reply.raw, { "Content-Type": "application/octet-stream" });
    relay.markAnswered();
    return reply.hijack();
  });

  // File bodies have to reach the handler unread, whatever type they claim.
  await app.register(async (instance) => {
    instance.removeAllContentTypeParsers();
    instance.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
    const body = (request: FastifyRequest) => (request.body as Readable | null | undefined) ?? Readable.from([]);

    instance.put("/api/public/remote-files/transfers/:token/content", { config: { rateLimit } }, async (request) => {
      const relay = relayForClient(tokenParams.parse(request.params).token);
      if (relay.kind !== "upload") throw new RemoteFileError(409, "This transfer is a download");
      await relay.pass(body(request), offsetQuery.parse(request.query).offset);
      return relay.finished();
    });

    instance.put("/api/public/remote-files/machine/:token/content", { config: { rateLimit } }, async (request) => {
      const relay = relayForMachine(tokenParams.parse(request.params).token);
      if (relay.kind !== "download") throw new RemoteFileError(409, "This transfer is an upload");
      await relay.pass(body(request), offsetQuery.parse(request.query).offset);
      return relay.state();
    });
  });
}
