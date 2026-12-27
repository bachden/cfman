import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { getPublicBaseUrl } from "./app-settings.js";
import { pool } from "./database.js";
import { createOpaqueToken, hashToken } from "./security.js";
import { authenticateMcpToken } from "./mcp-access.js";
import { RESOURCE_METADATA_PATH } from "./mcp-oauth.js";
import { SSO_USER_ALLOWED } from "./sso.js";
import { permissionsOf } from "./staff-permissions.js";
import { allows, isStaff, tunnelAccessLevel, type AccessLevel } from "./staff-access.js";

export const SESSION_COOKIE = "cfman_session";

export function sessionCookieOptions(expiresAt?: Date) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "strict" as const,
    secure: config.NODE_ENV === "production",
    ...(expiresAt ? { expires: expiresAt } : {})
  };
}

export async function createSession(
  userId: string,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const token = createOpaqueToken();
  const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 60 * 60 * 1000);
  await pool.query(
    `INSERT INTO sessions(user_id, token_hash, expires_at, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, hashToken(token), expiresAt, request.ip, request.headers["user-agent"] ?? null]
  );
  reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(expiresAt));
}

export async function requireSessionAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = request.cookies[SESSION_COOKIE];
  if (!token) {
    await reply.code(401).send({ error: "Authentication required" });
    return;
  }
  const result = await pool.query(
    `SELECT u.id, u.username, u.role, u.email, u.must_change_password, u.sso_subject IS NOT NULL AS sso, s.id AS session_id
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND ${SSO_USER_ALLOWED}`,
    [hashToken(token)]
  );
  const row = result.rows[0];
  if (!row) {
    reply.clearCookie(SESSION_COOKIE, sessionCookieOptions());
    await reply.code(401).send({ error: "Session expired" });
    return;
  }
  request.authUser = {
    id: row.id,
    username: row.username,
    role: row.role,
    mustChangePassword: row.must_change_password,
    sso: row.sso,
    email: row.email,
    sessionId: row.session_id
  };
  void pool.query("UPDATE sessions SET last_seen_at = now() WHERE id = $1", [row.session_id]);
}

// Tells a client where to begin connecting through OAuth.
async function challenge(reply: FastifyReply, error?: string): Promise<void> {
  reply.header("WWW-Authenticate", `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${await getPublicBaseUrl()}${RESOURCE_METADATA_PATH}"`);
}

export async function requireMcpAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authorization = request.headers.authorization;
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) {
    await challenge(reply);
    await reply.code(401).send({ error: "MCP bearer token required" });
    return;
  }
  const user = await authenticateMcpToken(token);
  if (!user) {
    await challenge(reply, "invalid_token");
    await reply.code(401).send({ error: "MCP is disabled, or the bearer token is invalid or expired" });
    return;
  }
  request.authUser = { ...user, sessionId: null };
}

/** Any signed-in user, staff included: the route itself has to limit what staff get. */
export async function requireUser(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.headers.authorization?.startsWith("Bearer ")) {
    return requireMcpAuth(request, reply);
  }
  return requireSessionAuth(request, reply);
}

async function refuseStaff(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.authUser && isStaff(request.authUser)) {
    await reply.code(403).send({ error: "Only an administrator can do this" });
  }
}

/** Owner or admin. The default for a route: staff access is always opted into. */
export async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireUser(request, reply);
  if (!reply.sent) await refuseStaff(request, reply);
}

/** Owner or admin in a browser. An MCP token is refused: it must not be able to mint credentials. */
export async function requireAdminSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireSessionAuth(request, reply);
  if (!reply.sent) await refuseStaff(request, reply);
}

/** The owner in a browser, for what decides who gets in. */
export async function requireOwnerSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireSessionAuth(request, reply);
  if (!reply.sent && request.authUser?.role !== "owner") await reply.code(403).send({ error: "Only the owner can do this" });
}

/** Owner, admin, or a staff member with at least this level on the tunnel named in the path. */
export function requireTunnelAccess(needed: AccessLevel) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await requireUser(request, reply);
    if (reply.sent || !request.authUser) return;
    const params = request.params as { id?: string; tunnelId?: string };
    const level = await tunnelAccessLevel(request.authUser, params.tunnelId ?? params.id ?? "");
    if (!level) await reply.code(404).send({ error: "Tunnel not found" });
    else if (!allows(level, needed)) await reply.code(403).send({ error: accessError(needed) });
  };
}

/** Owner, admin, or staff who may read automation. */
export async function requireAutomationView(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireUser(request, reply);
  if (reply.sent || !request.authUser) return;
  if (!(await permissionsOf(request.authUser)).viewAutomation) await reply.code(403).send({ error: "Only an administrator can do this" });
}

/** Owner, admin, or staff who have Full access to the tunnel in the path, or Operate and the maintenance permission. */
export async function requireMaintenance(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireTunnelAccess("operate")(request, reply);
  if (reply.sent || !request.authUser) return;
  const { id = "" } = request.params as { id?: string };
  if (await tunnelAccessLevel(request.authUser, id) !== "full" && !(await permissionsOf(request.authUser)).maintain) await reply.code(403).send({ error: MAINTENANCE_ERROR });
}

export const MAINTENANCE_ERROR = "This needs Full access to the tunnel, or Operate access and the maintenance permission. Ask an administrator";
export const accessError = (needed: AccessLevel) => `This needs ${needed === "full" ? "Full" : "Operate"} access to the tunnel. Ask an administrator`;
