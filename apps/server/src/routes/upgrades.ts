import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { accessError, requireMaintenance, requireUser } from "../lib/auth.js";
import { allows, tunnelAccessLevels } from "../lib/staff-access.js";
import { permissionsOf } from "../lib/staff-permissions.js";
import { CLOUDFLARED_VERSION_PATTERN } from "../lib/cloudflared-release.js";
import { buildUpgradeScript, listUpgrades, probeUpgradingTunnel, recordUpgradeReport, startUpgrade, UPGRADE_COMPONENTS, UpgradeError, type StartedUpgrade } from "../lib/component-upgrades.js";

const upgradeSchema = z.object({
  component: z.enum(UPGRADE_COMPONENTS),
  version: z.union([z.literal("latest"), z.string().regex(CLOUDFLARED_VERSION_PATTERN, "Use a version such as 2026.7.2, or \"latest\"")]).optional(),
  force: z.boolean().default(false)
});
const bulkUpgradeSchema = upgradeSchema.extend({ tunnelIds: z.array(z.string().uuid()).min(1).max(100) });
const token = z.string().min(30).max(200);
const reportSchema = z.object({
  token,
  status: z.enum(["running", "succeeded", "rolled_back", "failed"]),
  step: z.string().trim().min(1).max(60),
  message: z.string().max(4000).optional(),
  messageBase64: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).max(6000).optional()
});

export async function upgradeRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/tunnels/:id/upgrades", { preHandler: requireMaintenance }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }).parse(request.query);
    return { upgrades: await listUpgrades(id, limit) };
  });

  app.post("/api/tunnels/:id/upgrades", { preHandler: requireMaintenance }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = upgradeSchema.parse(request.body);
    try {
      return reply.code(202).send(await startUpgrade({ ...body, tunnelId: id, requestedBy: request.authUser!.id }));
    } catch (error) {
      if (error instanceof UpgradeError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  app.post("/api/tunnels/upgrades/bulk", { preHandler: requireUser }, async (request, reply) => {
    const { tunnelIds, ...body } = bulkUpgradeSchema.parse(request.body);
    const user = request.authUser!;
    if (!(await permissionsOf(user)).maintain) return reply.code(403).send({ error: "This needs the maintenance permission. Ask an administrator" });
    const levels = await tunnelAccessLevels(user, tunnelIds);
    if (tunnelIds.some((id) => !levels.has(id.toLowerCase()))) return reply.code(404).send({ error: "Tunnel not found" });
    if ([...levels.values()].some((level) => !allows(level, "operate"))) return reply.code(403).send({ error: accessError("operate") });
    const pending = [...new Set(tunnelIds)];
    const results: Array<{ tunnelId: string; started: boolean; error?: string } & Partial<StartedUpgrade>> = [];
    const worker = async () => {
      for (let tunnelId = pending.shift(); tunnelId; tunnelId = pending.shift()) {
        try {
          results.push({ tunnelId, started: true, ...await startUpgrade({ ...body, tunnelId, requestedBy: request.authUser!.id }) });
        } catch (error) {
          if (!(error instanceof UpgradeError)) request.log.error(error);
          results.push({ tunnelId, started: false, error: error instanceof UpgradeError ? error.message : "The upgrade could not be started" });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, pending.length) }, () => worker()));
    const started = results.filter((result) => result.started).length;
    return reply.code(202).send({ started, failed: results.length - started, results });
  });

  // What the machine itself calls. The path sits under /api/public because
  // that is what stays open to every machine when cfman's own hostname is
  // restricted by source address (see CFMAN_REMOTE_AGENT_PATHS).
  const machineLimit = { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } };

  app.get("/api/public/upgrades/:token/script", machineLimit, async (request, reply) => {
    const params = z.object({ token }).parse(request.params);
    const built = await buildUpgradeScript(params.token);
    if (!built) return reply.code(404).type("text/plain").send("This upgrade is over or has expired.\n");
    reply.header("Cache-Control", "no-store, private");
    return reply.type("text/plain; charset=utf-8").send(built.script);
  });

  app.post("/api/public/upgrades/report", machineLimit, async (request, reply) => {
    const body = reportSchema.parse(request.body);
    const message = body.message ?? Buffer.from(body.messageBase64 ?? "", "base64").toString("utf8").replaceAll("\0", "");
    const recorded = await recordUpgradeReport({ token: body.token, status: body.status, step: body.step, message });
    // Repeating a result that already arrived is not an error to retry on.
    return { recorded };
  });

  app.post("/api/public/upgrades/probe", machineLimit, async (request, reply) => {
    const body = z.object({ token }).parse(request.body);
    const reachable = await probeUpgradingTunnel(body.token);
    if (reachable === null) return reply.code(404).send({ error: "This upgrade is over or has expired" });
    return { reachable };
  });
}
