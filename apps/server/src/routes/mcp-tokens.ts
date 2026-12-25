import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { writeAudit } from "../lib/audit.js";
import { requireSessionAuth } from "../lib/auth.js";
import { withTransaction } from "../lib/database.js";
import { createMcpToken, deleteMcpToken, listMcpTokens } from "../lib/mcp-access.js";

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  expiresAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value))
    .refine((value) => value.getTime() > Date.now(), "The expiry must be in the future")
    .nullable().default(null)
});
const tokenParams = z.object({ id: z.string().uuid() });

// Every user manages their own tokens, and only from a browser: a token must
// not be able to mint another one that outlives it.
export async function mcpTokenRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: requireSessionAuth };

  app.get("/api/mcp-tokens", guard, async (request) => ({ tokens: await listMcpTokens(request.authUser!.id) }));

  app.post("/api/mcp-tokens", guard, async (request, reply) => {
    const body = createSchema.parse(request.body);
    const userId = request.authUser!.id;
    const created = await withTransaction(async (client) => {
      const result = await createMcpToken({ userId, ...body }, client);
      if (result) {
        await writeAudit({ actorUserId: userId, action: "mcp_token.created", entityType: "mcp_token", entityId: result.mcpToken.id, details: { name: body.name, expiresAt: body.expiresAt }, ipAddress: request.ip }, client);
      }
      return result;
    });
    if (!created) return reply.code(409).send({ error: `You already have a token named ${body.name}` });
    return reply.code(201).send(created);
  });

  app.delete("/api/mcp-tokens/:id", guard, async (request, reply) => {
    const { id } = tokenParams.parse(request.params);
    const userId = request.authUser!.id;
    const deleted = await withTransaction(async (client) => {
      const result = await deleteMcpToken(id, userId, client);
      if (result) {
        await writeAudit({ actorUserId: userId, action: "mcp_token.deleted", entityType: "mcp_token", entityId: id, details: { name: result.name }, ipAddress: request.ip }, client);
      }
      return result;
    });
    if (!deleted) return reply.code(404).send({ error: "Token not found" });
    return { success: true };
  });
}
