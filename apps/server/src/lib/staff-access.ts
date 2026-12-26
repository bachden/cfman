import type { PoolClient } from "pg";
import type { AuthUser } from "../types.js";
import { pool } from "./database.js";
import { staffRdpUrl } from "./remote-access.js";
import { withoutSecretValues } from "./secret-variables.js";

/**
 * How far a staff member may go on a tunnel, each level including the ones
 * before it. "view" reads its state and what ran on it. "operate" runs
 * approved scripts. "full" runs anything and moves files, both of which happen
 * as SYSTEM or root, so it is control of the machine.
 */
export const ACCESS_LEVELS = ["view", "operate", "full"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
export type TunnelGrant = { tunnelId: string; level: AccessLevel };

const atLeast = (level: AccessLevel): string[] => ACCESS_LEVELS.slice(ACCESS_LEVELS.indexOf(level));

export function allows(actual: AccessLevel | null, needed: AccessLevel): boolean {
  return actual !== null && atLeast(needed).includes(actual);
}

export function isStaff(user: Pick<AuthUser, "role">): boolean {
  return user.role === "staff";
}

/** The user's level on each of these tunnels; one they cannot reach is missing. */
export async function tunnelAccessLevels(user: AuthUser, tunnelIds: string[]): Promise<Map<string, AccessLevel>> {
  const ids = tunnelIds.map((id) => id.toLowerCase());
  if (!isStaff(user)) return new Map(ids.map((id) => [id, "full"]));
  const result = await pool.query(
    "SELECT tunnel_id::text AS id, level FROM staff_tunnel_access WHERE user_id = $1 AND tunnel_id::text = ANY($2::text[])",
    [user.id, ids]
  );
  return new Map(result.rows.map((row) => [row.id as string, row.level as AccessLevel]));
}

export async function tunnelAccessLevel(user: AuthUser, tunnelId: string): Promise<AccessLevel | null> {
  return (await tunnelAccessLevels(user, [tunnelId])).get(tunnelId.toLowerCase()) ?? null;
}

export async function canOperateAnyTunnel(user: AuthUser): Promise<boolean> {
  if (!isStaff(user)) return true;
  const result = await pool.query("SELECT 1 FROM staff_tunnel_access WHERE user_id = $1 AND level = ANY($2::text[]) LIMIT 1", [user.id, atLeast("operate")]);
  return Boolean(result.rowCount);
}

// An SQL condition that holds for the tunnels the user has at least this level
// on. `column` is the tunnel id in that query.
export function tunnelAccessCondition(values: unknown[], column: string, user: AuthUser, level: AccessLevel = "view"): string {
  if (!isStaff(user)) return "TRUE";
  values.push(user.id, atLeast(level));
  return `EXISTS (SELECT 1 FROM staff_tunnel_access access WHERE access.tunnel_id = ${column} AND access.user_id = $${values.length - 1} AND access.level = ANY($${values.length}::text[]))`;
}

export function appendTunnelAccess(conditions: string[], values: unknown[], column: string, user: AuthUser, level: AccessLevel = "view"): void {
  if (isStaff(user)) conditions.push(tunnelAccessCondition(values, column, user, level));
}

// Variables are there to be used in a run, so viewing alone does not show
// them, and the secret ones only give their name.
function staffVariables(owner: Record<string, any>, level: AccessLevel) {
  if (!allows(level, "operate")) return { executionVariables: {}, secretVariables: [] };
  return { executionVariables: withoutSecretValues(owner.executionVariables ?? {}, owner.secretVariables ?? []) };
}

/** The tunnel as its reader may see it, saying which level that is. */
export function limitTunnel<T extends Record<string, any>>(tunnel: T, level: AccessLevel, user: Pick<AuthUser, "role" | "email">) {
  if (!isStaff(user)) return { ...tunnel, accessLevel: level };
  // Remote desktop has an address of its own for staff whom cfman lets in.
  const { rdpStaffHostname, rdpUrl } = tunnel;
  return {
    ...tunnel,
    rdpStaffHostname: null,
    ...(user.email && rdpStaffHostname && rdpUrl ? { rdpUrl: staffRdpUrl(rdpUrl, rdpStaffHostname) } : {}),
    accessLevel: level,
    ...staffVariables(tunnel, level),
    ...(tunnel.enrollments ? { enrollments: tunnel.enrollments.map((enrollment: Record<string, any>) => ({ ...enrollment, ...staffVariables(enrollment, level) })) } : {}),
    ...(allows(level, "full") ? {} : { rdpUrl: null, sshUrl: null })
  };
}

export async function replaceTunnelAccess(client: PoolClient, userId: string, grants: TunnelGrant[], grantedBy: string): Promise<void> {
  const tunnelIds = grants.map((grant) => grant.tunnelId);
  await client.query("DELETE FROM staff_tunnel_access WHERE user_id = $1 AND NOT (tunnel_id = ANY($2::uuid[]))", [userId, tunnelIds]);
  await client.query(
    `INSERT INTO staff_tunnel_access(user_id, tunnel_id, level, granted_by)
     SELECT $1, t.id, g.level, $4
       FROM unnest($2::uuid[], $3::text[]) AS g(tunnel_id, level) JOIN tunnels t ON t.id = g.tunnel_id
     ON CONFLICT (user_id, tunnel_id) DO UPDATE SET level = EXCLUDED.level, granted_by = EXCLUDED.granted_by
      WHERE staff_tunnel_access.level <> EXCLUDED.level`,
    [userId, tunnelIds, grants.map((grant) => grant.level), grantedBy]
  );
}
