import type { Pool, PoolClient } from "pg";
import { pool } from "./database.js";
import type { UserRole } from "../types.js";
import { SSO_USER_ALLOWED } from "./sso.js";
import { createOpaqueToken, hashToken } from "./security.js";

type QueryExecutor = Pick<Pool | PoolClient, "query">;

export type McpToken = {
  id: string;
  name: string;
  /** Null for a connection made through OAuth. */
  tokenHint: string | null;
  oauth: boolean;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
};

const TOKEN_COLUMNS = `id, name, token_hint AS "tokenHint", oauth_client_id IS NOT NULL AS oauth, expires_at AS "expiresAt", last_used_at AS "lastUsedAt", created_at AS "createdAt"`;

export async function isMcpEnabled(executor: QueryExecutor = pool): Promise<boolean> {
  const result = await executor.query("SELECT enabled FROM mcp_access WHERE singleton = true");
  return result.rows[0]?.enabled ?? false;
}

export async function setMcpEnabled(enabled: boolean, userId: string, executor: QueryExecutor = pool): Promise<void> {
  await executor.query(
    `INSERT INTO mcp_access(singleton, enabled, updated_by, updated_at)
     VALUES (true, $1, $2, now())
     ON CONFLICT (singleton) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [enabled, userId]
  );
  if (!enabled) await executor.query("DELETE FROM file_upload_urls");
}

export async function listMcpTokens(userId: string): Promise<McpToken[]> {
  const result = await pool.query(`SELECT ${TOKEN_COLUMNS} FROM mcp_tokens WHERE user_id = $1 ORDER BY created_at DESC, id`, [userId]);
  return result.rows;
}

/** Null when the user already has a token with this name. */
export async function createMcpToken(
  input: { userId: string; name: string; expiresAt: Date | null },
  executor: QueryExecutor = pool
): Promise<{ mcpToken: McpToken; token: string } | null> {
  const token = `cfman_mcp_${createOpaqueToken()}`;
  const result = await executor.query(
    `INSERT INTO mcp_tokens(user_id, name, token_hash, token_hint, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING
     RETURNING ${TOKEN_COLUMNS}`,
    [input.userId, input.name, hashToken(token), `${token.slice(0, 14)}...${token.slice(-6)}`, input.expiresAt]
  );
  return result.rowCount ? { mcpToken: result.rows[0], token } : null;
}

export async function deleteMcpToken(id: string, userId: string, executor: QueryExecutor = pool): Promise<{ name: string } | null> {
  const result = await executor.query("DELETE FROM mcp_tokens WHERE id = $1 AND user_id = $2 RETURNING name", [id, userId]);
  return result.rows[0] ?? null;
}

// The role is read on every request, so a token never keeps rights its user
// has lost.
export async function authenticateMcpToken(token: string): Promise<{
  id: string;
  username: string;
  role: UserRole;
  mustChangePassword: boolean;
  sso: boolean;
  email: string | null;
  mcpTokenId: string;
} | null> {
  const result = await pool.query(
    `SELECT u.id, u.username, u.role, u.email, u.must_change_password AS "mustChangePassword", u.sso_subject IS NOT NULL AS sso, t.id AS "mcpTokenId"
       FROM mcp_tokens t
       JOIN users u ON u.id = t.user_id
       JOIN mcp_access m ON m.singleton = true AND m.enabled = true
      WHERE (t.token_hash = $1
             OR t.id = (SELECT o.mcp_token_id FROM mcp_oauth_tokens o WHERE o.token_hash = $1 AND o.kind = 'access' AND o.expires_at > now()))
        AND (t.expires_at IS NULL OR t.expires_at > now())
        AND ${SSO_USER_ALLOWED}`,
    [hashToken(token)]
  );
  if (!result.rowCount) return null;
  void pool.query("UPDATE mcp_tokens SET last_used_at = now() WHERE id = $1", [result.rows[0].mcpTokenId]);
  return result.rows[0];
}
