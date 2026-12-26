import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getBranding, getPublicBaseUrl } from "../lib/app-settings.js";
import { writeAudit } from "../lib/audit.js";
import { requireSessionAuth } from "../lib/auth.js";
import { pool, withTransaction } from "../lib/database.js";
import { totpUri } from "../lib/totp.js";
import {
  confirmTwoFactorSetup, getTwoFactorStatus, removeTwoFactor, replaceBackupCodes, startTwoFactorSetup, verifySecondFactor
} from "../lib/two-factor.js";

const password = z.string().min(1).max(200);
const code = z.string().trim().min(1).max(40);
const confirmationSchema = z.object({ password, code });

async function passwordMatches(userId: string, value: string): Promise<boolean> {
  const result = await pool.query("SELECT password_hash FROM users WHERE id = $1", [userId]);
  return Boolean(result.rows[0]?.password_hash) && bcrypt.compare(value, result.rows[0].password_hash);
}

// A browser left signed in must not be enough to weaken the account, so each
// change asks for the password, and for a code once two-factor is on.
async function confirmIdentity(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const body = confirmationSchema.parse(request.body);
  const userId = request.authUser!.id;
  if (!(await passwordMatches(userId, body.password))) {
    await reply.code(400).send({ error: "The password is incorrect" });
    return false;
  }
  const check = await verifySecondFactor(userId, body.code);
  if (!check.ok) {
    await reply.code(check.locked ? 429 : 400).send({ error: check.error });
    return false;
  }
  return true;
}

// Every user manages only their own, from a browser. MCP tokens are refused.
export async function twoFactorRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: requireSessionAuth };
  const limited = { ...guard, config: { rateLimit: { max: 8, timeWindow: "1 minute" } } };

  app.get("/api/auth/two-factor", guard, async (request) => getTwoFactorStatus(request.authUser!.id));

  app.post("/api/auth/two-factor/setup", limited, async (request, reply) => {
    const body = z.object({ password }).parse(request.body);
    const user = request.authUser!;
    if (user.sso) return reply.code(409).send({ error: "You sign in with Keycloak. Set up two-factor authentication there" });
    if (!(await passwordMatches(user.id, body.password))) return reply.code(400).send({ error: "The password is incorrect" });
    const secret = await startTwoFactorSetup(user.id);
    if (!secret) return reply.code(409).send({ error: "Two-factor authentication is already on" });
    // The host tells apart entries for more than one cfman in the same app.
    const [branding, baseUrl] = await Promise.all([getBranding(), getPublicBaseUrl()]);
    return { secret, uri: totpUri(secret, branding.title || "CFMan", `${user.username}@${new URL(baseUrl).hostname}`) };
  });

  app.post("/api/auth/two-factor/enable", limited, async (request, reply) => {
    const body = z.object({ code }).parse(request.body);
    const user = request.authUser!;
    const backupCodes = await withTransaction(async (client) => {
      const codes = await confirmTwoFactorSetup(user.id, body.code, client);
      if (!codes) return null;
      // Those were opened with the password alone.
      await client.query("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [user.id, user.sessionId]);
      await writeAudit({ actorUserId: user.id, action: "auth.two_factor_enabled", entityType: "user", entityId: user.id, ipAddress: request.ip }, client);
      return codes;
    });
    if (!backupCodes) return reply.code(400).send({ error: "The code is incorrect. Check that your phone's clock is set automatically" });
    return { backupCodes };
  });

  app.post("/api/auth/two-factor/backup-codes", limited, async (request, reply) => {
    if (!(await confirmIdentity(request, reply))) return reply;
    const user = request.authUser!;
    const backupCodes = await withTransaction(async (client) => {
      const codes = await replaceBackupCodes(user.id, client);
      await writeAudit({ actorUserId: user.id, action: "auth.backup_codes_replaced", entityType: "user", entityId: user.id, ipAddress: request.ip }, client);
      return codes;
    });
    return { backupCodes };
  });

  app.post("/api/auth/two-factor/disable", limited, async (request, reply) => {
    if (!(await confirmIdentity(request, reply))) return reply;
    const user = request.authUser!;
    await withTransaction(async (client) => {
      await removeTwoFactor(user.id, client);
      await writeAudit({ actorUserId: user.id, action: "auth.two_factor_disabled", entityType: "user", entityId: user.id, ipAddress: request.ip }, client);
    });
    return { success: true };
  });
}
