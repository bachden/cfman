import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { writeAudit } from "../lib/audit.js";
import { requireAdminSession } from "../lib/auth.js";
import { pool, withTransaction } from "../lib/database.js";
import { ACCESS_LEVELS, replaceTunnelAccess } from "../lib/staff-access.js";
import { pendingRemoteAccess, remoteAccessChanged } from "../lib/remote-access.js";
import { clearStaffGrants, ownFolder, saveStaffPermissions } from "../lib/staff-permissions.js";
import { normalizeStoragePath } from "../lib/storage/paths.js";
import { usernameSchema } from "../lib/usernames.js";
import { removeTwoFactor } from "../lib/two-factor.js";
import type { AuthUser, UserRole } from "../types.js";

const newPassword = z.string().min(10).max(200);
const assignableRole = z.enum(["admin", "staff"]);
const email = z.string().trim().toLowerCase().email().max(254);
const createSchema = z.object({ username: usernameSchema, password: newPassword, role: assignableRole, email: email.optional() })
  .refine((body) => !body.email || body.role === "staff", "An email is only used for staff");
const accessSchema = z.object({
  tunnels: z.array(z.object({ tunnelId: z.string().uuid().toLowerCase(), level: z.enum(ACCESS_LEVELS) })).max(5_000)
    .refine((grants) => new Set(grants.map((grant) => grant.tunnelId)).size === grants.length, "A tunnel can only be listed once")
});
const permissionsSchema = z.object({
  maintain: z.boolean(),
  viewAutomation: z.boolean(),
  folders: z.array(z.string().max(2_000)).max(100).transform((folders) => {
    const paths = [...new Set(folders.map(normalizeStoragePath))];
    // The whole store makes any other folder redundant.
    return paths.includes("") ? [""] : paths;
  })
});
const userParams = z.object({ id: z.string().uuid() });

class UserError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

type TargetUser = { id: string; username: string; role: UserRole; sso: boolean };

// Admins manage staff; only the owner manages admins; nobody manages the
// owner. The actor is read again inside the transaction, because ownership may
// have moved since the request was authenticated.
async function lockManagedUser(client: PoolClient, actor: AuthUser, targetId: string): Promise<TargetUser> {
  const rows = await client.query(
    "SELECT id, username, role, sso_subject IS NOT NULL AS sso FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    [[actor.id, targetId]]
  );
  const target = rows.rows.find((row) => row.id === targetId.toLowerCase()) as TargetUser | undefined;
  const actorRole = (rows.rows.find((row) => row.id === actor.id) as TargetUser | undefined)?.role;
  if (!target) throw new UserError(404, "User not found");
  if (target.role === "owner") throw new UserError(403, "The owner account can only be changed by transferring ownership");
  if (target.role === "admin" && actorRole !== "owner") throw new UserError(403, "Only the owner can manage administrators");
  if (actorRole !== "owner" && actorRole !== "admin") throw new UserError(403, "Only an administrator can do this");
  return target;
}

async function lockStaff(client: PoolClient, actor: AuthUser, targetId: string): Promise<TargetUser> {
  const target = await lockManagedUser(client, actor, targetId);
  if (target.role !== "staff") throw new UserError(409, `${target.username} is an administrator and already reaches every tunnel`);
  return target;
}

async function assertEmailFree(client: PoolClient, address: string, userId: string | null): Promise<void> {
  const taken = (await client.query("SELECT username FROM users WHERE lower(email) = $1 AND id IS DISTINCT FROM $2", [address, userId])).rows[0];
  if (taken) throw new UserError(409, `${address} already belongs to ${taken.username}`);
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: requireAdminSession };

  app.get("/api/users", guard, async () => {
    const result = await pool.query(
      `SELECT u.id, u.username, u.role, u.email, u.must_change_password AS "mustChangePassword", u.sso_subject IS NOT NULL AS sso, u.created_at AS "createdAt",
              EXISTS (SELECT 1 FROM user_two_factor f WHERE f.user_id = u.id AND f.enabled_at IS NOT NULL) AS "twoFactorEnabled",
              (SELECT max(l.created_at) FROM audit_logs l WHERE l.actor_user_id = u.id AND l.action = 'auth.login') AS "lastLoginAt",
              COALESCE((SELECT jsonb_agg(jsonb_build_object('tunnelId', a.tunnel_id, 'level', a.level)) FROM staff_tunnel_access a WHERE a.user_id = u.id), '[]'::jsonb) AS "tunnels",
              jsonb_build_object('maintain', u.may_maintain, 'viewAutomation', u.may_view_automation, 'folders', u.file_folders) AS permissions,
              COALESCE((SELECT jsonb_agg(c.name ORDER BY c.name) FROM cloudflare_accounts c
                         WHERE EXISTS (SELECT 1 FROM unnest(c.rdp_allowed_emails) allowed WHERE lower(allowed) = lower(u.email))), '[]'::jsonb) AS "operatorOf"
         FROM users u
        ORDER BY array_position(ARRAY['owner', 'admin', 'staff'], u.role), lower(u.username)`
    );
    return { users: result.rows.map((user) => ({ ...user, ownFolder: ownFolder(user.username) })), pendingRemoteAccess: await pendingRemoteAccess() };
  });

  app.post("/api/users", guard, async (request, reply) => {
    const body = createSchema.parse(request.body);
    const actor = request.authUser!;
    if (body.role === "admin" && actor.role !== "owner") throw new UserError(403, "Only the owner can add an administrator");
    const passwordHash = await bcrypt.hash(body.password, 12);
    const id = await withTransaction(async (client) => {
      if (body.email) await assertEmailFree(client, body.email, null);
      const created = await client.query(
        `INSERT INTO users(username, password_hash, must_change_password, role, email) VALUES ($1, $2, true, $3, $4)
         ON CONFLICT DO NOTHING RETURNING id`,
        [body.username, passwordHash, body.role, body.email ?? null]
      );
      if (!created.rowCount) throw new UserError(409, `The username ${body.username} is already taken`);
      await writeAudit({ actorUserId: actor.id, action: "user.created", entityType: "user", entityId: created.rows[0].id, details: { username: body.username, role: body.role }, ipAddress: request.ip }, client);
      return created.rows[0].id as string;
    });
    return reply.code(201).send({ id });
  });

  app.patch("/api/users/:id/role", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    const { role } = z.object({ role: assignableRole }).parse(request.body);
    const actor = request.authUser!;
    if (actor.role !== "owner") throw new UserError(403, "Only the owner can add or remove administrators");
    await withTransaction(async (client) => {
      const target = await lockManagedUser(client, actor, id);
      if (target.sso) throw new UserError(409, `${target.username} signs in with Keycloak. Change their role there; it applies here the next time they sign in`);
      if (target.role === role) return;
      await client.query("UPDATE users SET role = $1, updated_at = now() WHERE id = $2", [role, id]);
      await clearStaffGrants(client, id, actor.id);
      await writeAudit({ actorUserId: actor.id, action: "user.role_changed", entityType: "user", entityId: id, details: { username: target.username, from: target.role, to: role }, ipAddress: request.ip }, client);
    });
    remoteAccessChanged();
    return { success: true };
  });

  app.post("/api/users/:id/reset-password", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    const { password } = z.object({ password: newPassword }).parse(request.body);
    const passwordHash = await bcrypt.hash(password, 12);
    await withTransaction(async (client) => {
      const target = await lockManagedUser(client, request.authUser!, id);
      if (target.sso) throw new UserError(409, `${target.username} signs in with Keycloak. Reset their password there`);
      await client.query("UPDATE users SET password_hash = $1, must_change_password = true, updated_at = now() WHERE id = $2", [passwordHash, id]);
      // Whoever knew the old password may also have made themselves a token.
      await client.query("DELETE FROM sessions WHERE user_id = $1", [id]);
      await client.query("DELETE FROM mcp_tokens WHERE user_id = $1", [id]);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.password_reset", entityType: "user", entityId: id, details: { username: target.username }, ipAddress: request.ip }, client);
    });
    return { success: true };
  });

  // For somebody who lost both their authenticator app and their backup codes.
  app.post("/api/users/:id/reset-two-factor", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    await withTransaction(async (client) => {
      const target = await lockManagedUser(client, request.authUser!, id);
      if (!(await removeTwoFactor(id, client))) throw new UserError(409, `${target.username} does not use two-factor authentication`);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.two_factor_reset", entityType: "user", entityId: id, details: { username: target.username }, ipAddress: request.ip }, client);
    });
    return { success: true };
  });

  app.delete("/api/users/:id", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    await withTransaction(async (client) => {
      const target = await lockManagedUser(client, request.authUser!, id);
      await client.query("UPDATE audit_logs SET actor_username = $1 WHERE actor_user_id = $2", [target.username, id]);
      await client.query("DELETE FROM users WHERE id = $1", [id]);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.deleted", entityType: "user", entityId: id, details: { username: target.username, role: target.role }, ipAddress: request.ip }, client);
    });
    remoteAccessChanged();
    return { success: true };
  });

  // The password is asked for again: this cannot be undone by whoever does it.
  app.post("/api/users/transfer-ownership", {
    ...guard,
    config: { rateLimit: { max: 8, timeWindow: "1 minute" } }
  }, async (request) => {
    const body = z.object({ userId: z.string().uuid(), password: z.string().min(1).max(200) }).parse(request.body);
    const actor = request.authUser!;
    if (body.userId.toLowerCase() === actor.id) throw new UserError(400, "You already own this instance");
    await withTransaction(async (client) => {
      const owner = (await client.query("SELECT id, password_hash FROM users WHERE id = $1 AND role = 'owner' FOR UPDATE", [actor.id])).rows[0];
      if (!owner) throw new UserError(403, "Only the owner can transfer ownership");
      if (!(await bcrypt.compare(body.password, owner.password_hash as string))) throw new UserError(400, "The password is incorrect");
      const target = (await client.query("SELECT id, username, role, sso_subject IS NOT NULL AS sso FROM users WHERE id = $1 FOR UPDATE", [body.userId])).rows[0] as TargetUser | undefined;
      if (!target) throw new UserError(404, "User not found");
      if (target.sso) throw new UserError(409, `${target.username} signs in with Keycloak, and the owner has to be a user created in cfman`);
      // In this order: the database allows one owner at any moment.
      await client.query("UPDATE users SET role = 'admin', updated_at = now() WHERE id = $1", [actor.id]);
      await client.query("UPDATE users SET role = 'owner', updated_at = now() WHERE id = $1", [target.id]);
      await clearStaffGrants(client, target.id, actor.id);
      await writeAudit({ actorUserId: actor.id, action: "user.ownership_transferred", entityType: "user", entityId: target.id, details: { from: actor.username, to: target.username, previousRole: target.role }, ipAddress: request.ip }, client);
    });
    remoteAccessChanged();
    return { success: true };
  });

  app.put("/api/users/:id/permissions", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    const permissions = permissionsSchema.parse(request.body);
    await withTransaction(async (client) => {
      const target = await lockStaff(client, request.authUser!, id);
      await saveStaffPermissions(client, id, permissions);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.permissions_updated", entityType: "user", entityId: id, details: { username: target.username, ...permissions }, ipAddress: request.ip }, client);
    });
    return { success: true };
  });

  app.put("/api/users/:id/email", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    const body = z.object({ email: email.nullable() }).parse(request.body);
    await withTransaction(async (client) => {
      const target = await lockStaff(client, request.authUser!, id);
      if (body.email) await assertEmailFree(client, body.email, id);
      await client.query("UPDATE users SET email = $1, updated_at = now() WHERE id = $2", [body.email, id]);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.email_updated", entityType: "user", entityId: id, details: { username: target.username, email: body.email }, ipAddress: request.ip }, client);
    });
    remoteAccessChanged();
    return { success: true };
  });

  app.put("/api/users/:id/access", guard, async (request) => {
    const { id } = userParams.parse(request.params);
    const body = accessSchema.parse(request.body);
    await withTransaction(async (client) => {
      const target = await lockStaff(client, request.authUser!, id);
      await replaceTunnelAccess(client, id, body.tunnels, request.authUser!.id);
      await writeAudit({ actorUserId: request.authUser!.id, action: "user.access_updated", entityType: "user", entityId: id, details: { username: target.username, tunnels: body.tunnels }, ipAddress: request.ip }, client);
    });
    remoteAccessChanged();
    return { success: true };
  });
}
