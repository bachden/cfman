import { permissionsOf } from "../lib/staff-permissions.js";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { writeAudit } from "../lib/audit.js";
import { createSession, requireSessionAuth, requireUser, SESSION_COOKIE, sessionCookieOptions } from "../lib/auth.js";
import { pool, withTransaction } from "../lib/database.js";
import { hashToken } from "../lib/security.js";
import { verifySecondFactor } from "../lib/two-factor.js";

const loginSchema = z.object({
  username: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(200),
  // Sent on a second attempt, once the first has answered twoFactorRequired.
  code: z.string().trim().min(1).max(40).optional()
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(10).max(200)
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/auth/login", { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = loginSchema.parse(request.body);
    const result = await pool.query(
      `SELECT u.id, u.username, u.role, u.password_hash, u.must_change_password, f.enabled_at IS NOT NULL AS two_factor_enabled
         FROM users u
         LEFT JOIN user_two_factor f ON f.user_id = u.id
        WHERE lower(u.username) = lower($1)`,
      [body.username]
    );
    const user = result.rows[0];
    if (!user?.password_hash || !(await bcrypt.compare(body.password, user.password_hash))) {
      await writeAudit({ action: "auth.login_failed", entityType: "user", entityId: body.username, ipAddress: request.ip });
      return reply.code(401).send({ error: "Invalid username or password" });
    }
    let method: "totp" | "backup_code" | undefined;
    if (user.two_factor_enabled) {
      if (!body.code) return { twoFactorRequired: true };
      const check = await verifySecondFactor(user.id, body.code);
      if (!check.ok) {
        await writeAudit({ action: "auth.login_failed", entityType: "user", entityId: user.username, details: { reason: check.locked ? "two_factor_locked" : "two_factor_code" }, ipAddress: request.ip });
        return reply.code(check.locked ? 429 : 401).send({ error: check.error });
      }
      method = check.method;
    }
    await createSession(user.id, request, reply);
    await writeAudit({ actorUserId: user.id, action: "auth.login", entityType: "user", entityId: user.id, ...(method ? { details: { twoFactor: method } } : {}), ipAddress: request.ip });
    return { user: { id: user.id, username: user.username, role: user.role, mustChangePassword: user.must_change_password, sso: false, permissions: await permissionsOf(user) } };
  });

  app.get("/api/auth/me", { preHandler: requireUser }, async (request) => ({
    user: {
      id: request.authUser!.id,
      username: request.authUser!.username,
      role: request.authUser!.role,
      mustChangePassword: request.authUser!.mustChangePassword,
      sso: request.authUser!.sso,
      permissions: await permissionsOf(request.authUser!)
    }
  }));

  app.post("/api/auth/logout", { preHandler: requireSessionAuth }, async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    reply.clearCookie(SESSION_COOKIE, sessionCookieOptions());
    return reply.code(204).send();
  });

  app.post("/api/auth/change-password", { preHandler: requireSessionAuth }, async (request, reply) => {
    if (request.authUser!.sso) return reply.code(409).send({ error: "You sign in with Keycloak. Change your password there" });
    const body = changePasswordSchema.parse(request.body);
    const result = await pool.query("SELECT password_hash FROM users WHERE id = $1", [request.authUser!.id]);
    if (!(await bcrypt.compare(body.currentPassword, result.rows[0].password_hash))) {
      return reply.code(400).send({ error: "Current password is incorrect" });
    }
    if (body.currentPassword === body.newPassword) {
      return reply.code(400).send({ error: "New password must be different" });
    }
    const passwordHash = await bcrypt.hash(body.newPassword, 12);
    await withTransaction(async (client) => {
      await client.query(
        "UPDATE users SET password_hash = $1, must_change_password = false, updated_at = now() WHERE id = $2",
        [passwordHash, request.authUser!.id]
      );
      await client.query("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [request.authUser!.id, request.authUser!.sessionId]);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: "auth.password_changed",
        entityType: "user",
        entityId: request.authUser!.id,
        ipAddress: request.ip
      }, client);
    });
    return { success: true };
  });
}
