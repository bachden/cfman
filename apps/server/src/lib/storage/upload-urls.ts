import { getPublicBaseUrl } from "../app-settings.js";
import { pool } from "../database.js";
import { createOpaqueToken, hashToken } from "../security.js";
import { fileStorage } from "./index.js";
import { requireStoragePath } from "./paths.js";
import { StorageError } from "./types.js";

export const DEFAULT_UPLOAD_URL_SECONDS = 60 * 60;
export const MAX_UPLOAD_URL_SECONDS = 24 * 60 * 60;

export type UploadGrant = { folder: string; overwrite: boolean; createdBy: string };

// Points at cfman rather than at the bucket, so the same URL works with either
// storage driver and an upload still meets the operator's size limit and the
// audit log.
export async function createUploadUrl(input: {
  folder: string;
  overwrite: boolean;
  expiresInSeconds: number;
  userId: string;
  mcpTokenId?: string | undefined;
}): Promise<{ uploadUrl: string; folder: string; overwrite: boolean; expiresAt: string }> {
  const folder = requireStoragePath(input.folder);
  if ((await fileStorage().stat(folder))?.kind === "file") throw new StorageError(`${folder} is a file, not a folder`, 409);
  const token = createOpaqueToken();
  await pool.query("DELETE FROM file_upload_urls WHERE expires_at <= now()");
  // Never outlives the MCP token it was requested with.
  const created = await pool.query(
    `INSERT INTO file_upload_urls(token_hash, folder, overwrite, created_by, mcp_token_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, LEAST(now() + make_interval(secs => $6), (SELECT t.expires_at FROM mcp_tokens t WHERE t.id = $5)))
     RETURNING expires_at`,
    [hashToken(token), folder, input.overwrite, input.userId, input.mcpTokenId ?? null, input.expiresInSeconds]
  );
  return {
    // The trailing slash is what makes `curl -T file <url>` append the file's
    // own name.
    uploadUrl: `${await getPublicBaseUrl()}/api/public/uploads/${token}/`,
    folder,
    overwrite: input.overwrite,
    expiresAt: (created.rows[0].expires_at as Date).toISOString()
  };
}

export async function findUploadGrant(token: string): Promise<UploadGrant | null> {
  const result = await pool.query(
    `SELECT folder, overwrite, created_by AS "createdBy"
       FROM file_upload_urls
      WHERE token_hash = $1 AND expires_at > now()`,
    [hashToken(token)]
  );
  return result.rows[0] ?? null;
}
