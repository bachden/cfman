import type { PoolClient } from "pg";
import type { AuthUser } from "../types.js";
import { pool } from "./database.js";

export function isStaff(user: Pick<AuthUser, "role">): boolean {
  return user.role === "staff";
}

export async function canReachTunnel(user: AuthUser, tunnelId: string): Promise<boolean> {
  if (!isStaff(user)) return true;
  const result = await pool.query(
    "SELECT 1 FROM staff_tunnel_access WHERE user_id = $1 AND tunnel_id::text = lower($2)",
    [user.id, tunnelId]
  );
  return Boolean(result.rowCount);
}

export async function canReachAnyTunnel(user: AuthUser): Promise<boolean> {
  if (!isStaff(user)) return true;
  const result = await pool.query("SELECT 1 FROM staff_tunnel_access WHERE user_id = $1 LIMIT 1", [user.id]);
  return Boolean(result.rowCount);
}

// An SQL condition that holds for the tunnels the user may see. `column` is the
// tunnel id in that query.
export function tunnelAccessCondition(values: unknown[], column: string, user: AuthUser): string {
  if (!isStaff(user)) return "TRUE";
  values.push(user.id);
  return `EXISTS (SELECT 1 FROM staff_tunnel_access access WHERE access.tunnel_id = ${column} AND access.user_id = $${values.length})`;
}

export function appendTunnelAccess(conditions: string[], values: unknown[], column: string, user: AuthUser): void {
  if (isStaff(user)) conditions.push(tunnelAccessCondition(values, column, user));
}

export async function replaceTunnelAccess(client: PoolClient, userId: string, tunnelIds: string[], grantedBy: string): Promise<void> {
  await client.query("DELETE FROM staff_tunnel_access WHERE user_id = $1 AND NOT (tunnel_id = ANY($2::uuid[]))", [userId, tunnelIds]);
  await client.query(
    `INSERT INTO staff_tunnel_access(user_id, tunnel_id, granted_by)
     SELECT $1, t.id, $3 FROM tunnels t WHERE t.id = ANY($2::uuid[])
     ON CONFLICT DO NOTHING`,
    [userId, tunnelIds, grantedBy]
  );
}
