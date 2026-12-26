import type { PoolClient } from "pg";
import type { AuthUser } from "../types.js";
import { writeAudit } from "./audit.js";
import { getPublicBaseUrl, getReviewChannelId } from "./app-settings.js";
import { withTransaction } from "./database.js";
import { escapeForChannel, getChannelById, sendChannelMessage } from "./notifications.js";
import { isStaff } from "./staff-access.js";

export type ScriptDetails = {
  name: string;
  language: "powershell" | "bash" | "sh";
  description: string;
  defaultTimeoutMs: number;
};
export type ReviewDecision = { decision: "approve" | "reject"; note: string };

/** Carries a statusCode, which the app's error handler answers with. */
export class ScriptReviewError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

/** The version automation, bulk runs, and everyone but its author get. */
export const latestApprovedVersionJoin = (columns: string) => `LEFT JOIN LATERAL (
  SELECT ${columns} FROM managed_script_versions v
   WHERE v.script_id = s.id AND v.review_status = 'approved'
   ORDER BY v.version DESC LIMIT 1
) latest ON TRUE`;

/** How a version starts out: an administrator's own needs nobody else's approval. */
export function initialReview(user: AuthUser): { status: "approved" | "pending"; reviewedBy: string | null; reviewedAt: Date | null } {
  return isStaff(user)
    ? { status: "pending", reviewedBy: null, reviewedAt: null }
    : { status: "approved", reviewedBy: user.id, reviewedAt: new Date() };
}

// Never fails the change itself: a message that could not be sent is in the
// channel's log, and the request waits on the Scripts page either way.
export async function announceReview(user: AuthUser, request: string, scriptName: string): Promise<void> {
  if (!isStaff(user)) return;
  try {
    const channelId = await getReviewChannelId();
    const channel = channelId ? await getChannelById(channelId) : null;
    if (!channel?.enabled) return;
    const text = `${user.username} asks to ${request} "${scriptName}". Waiting for approval: ${await getPublicBaseUrl()}/scripts`;
    await sendChannelMessage({ channel, body: escapeForChannel(channel, text), requestedBy: user.id, requestedVia: user.sessionId === null ? "mcp" : "web" });
  } catch {
    // Recorded by sendChannelMessage.
  }
}

type LockedScript = ScriptDetails & { id: string; platform: "windows" | "unix"; createdBy: string | null; archivedAt: Date | null; inUse: boolean };

// Every change to a script takes this lock first, so a review never crosses
// an edit or an archive.
export async function lockScript(client: PoolClient, id: string): Promise<LockedScript> {
  const result = await client.query(
    `SELECT s.id, s.name, s.platform, s.language, s.description, s.default_timeout_ms AS "defaultTimeoutMs",
            s.created_by AS "createdBy", s.archived_at AS "archivedAt"
       FROM managed_scripts s WHERE s.id = $1 FOR UPDATE`,
    [id]
  );
  if (!result.rowCount) throw new ScriptReviewError(404, "Script not found");
  const approved = await client.query("SELECT 1 FROM managed_script_versions WHERE script_id = $1 AND review_status = 'approved' LIMIT 1", [id]);
  return { ...result.rows[0], inUse: Boolean(approved.rowCount) } as LockedScript;
}

export async function lockActiveScript(client: PoolClient, id: string): Promise<LockedScript> {
  const script = await lockScript(client, id);
  if (script.archivedAt) throw new ScriptReviewError(409, "This script is archived. Restore it first");
  return script;
}

// Staff change a script directly only while it is their own and nothing in it
// was ever approved, so nobody can be depending on it.
function mayChangeDirectly(user: AuthUser, script: LockedScript): boolean {
  return !isStaff(user) || (script.createdBy === user.id && !script.inUse);
}

async function applyDetails(client: PoolClient, id: string, changes: Partial<ScriptDetails>): Promise<void> {
  await client.query(
    `UPDATE managed_scripts
        SET name = COALESCE($1, name), language = COALESCE($2, language),
            description = COALESCE($3, description), default_timeout_ms = COALESCE($4, default_timeout_ms),
            updated_at = now()
      WHERE id = $5`,
    [changes.name ?? null, changes.language ?? null, changes.description ?? null, changes.defaultTimeoutMs ?? null, id]
  );
}

// Requests still open on an archived script would come back to life with it.
async function applyArchive(client: PoolClient, script: LockedScript, user: AuthUser): Promise<void> {
  await client.query("UPDATE managed_scripts SET archived_at = now(), archived_by = $2, updated_at = now() WHERE id = $1", [script.id, user.id]);
  await client.query("UPDATE managed_script_requests SET status = 'replaced' WHERE script_id = $1 AND status = 'pending'", [script.id]);
  await writeAudit({ actorUserId: user.id, action: "script.archived", entityType: "script", entityId: script.id, details: { name: script.name } }, client);
}

async function openRequest(client: PoolClient, script: LockedScript, user: AuthUser, kind: "update" | "archive", changes: Partial<ScriptDetails>): Promise<{ requestId: string; isNew: boolean }> {
  const pending = await client.query(
    "SELECT id, requested_by FROM managed_script_requests WHERE script_id = $1 AND kind = $2 AND status = 'pending'",
    [script.id, kind]
  );
  if (pending.rowCount) {
    if (pending.rows[0].requested_by !== user.id) throw new ScriptReviewError(409, "Another user's request on this script is still waiting for an administrator");
    if (kind === "archive") return { requestId: pending.rows[0].id, isNew: false };
    // A new row rather than an edit: an administrator looking at the old one
    // must not approve something they have not seen.
    await client.query("UPDATE managed_script_requests SET status = 'replaced' WHERE id = $1", [pending.rows[0].id]);
  }
  const inserted = await client.query(
    "INSERT INTO managed_script_requests(script_id, kind, changes, requested_by) VALUES ($1, $2, $3, $4) RETURNING id",
    [script.id, kind, changes, user.id]
  );
  await writeAudit({ actorUserId: user.id, action: `script.${kind}_requested`, entityType: "script", entityId: script.id, details: { name: script.name, ...(kind === "update" ? { changes } : {}) } }, client);
  return { requestId: inserted.rows[0].id, isNew: true };
}

export async function updateScriptDetails(user: AuthUser, id: string, body: { [Key in keyof ScriptDetails]?: ScriptDetails[Key] | undefined }, validate: (platform: "windows" | "unix", language: ScriptDetails["language"]) => string | null) {
  let announced = "";
  const result = await withTransaction(async (client) => {
    const script = await lockActiveScript(client, id);
    const languageError = validate(script.platform, body.language ?? script.language);
    if (languageError) throw new ScriptReviewError(400, languageError);
    const changes = Object.fromEntries(Object.entries(body).filter(([key, value]) => value !== undefined && value !== script[key as keyof ScriptDetails])) as Partial<ScriptDetails>;
    if (!Object.keys(changes).length) return { success: true, pendingReview: false };
    if (!mayChangeDirectly(user, script)) {
      const { requestId } = await openRequest(client, script, user, "update", changes);
      announced = script.name;
      return { success: true, pendingReview: true, requestId };
    }
    await applyDetails(client, id, changes);
    await writeAudit({ actorUserId: user.id, action: "script.updated", entityType: "script", entityId: id, details: changes }, client);
    return { success: true, pendingReview: false };
  });
  if (announced) void announceReview(user, "change the details of", announced);
  return result;
}

export async function archiveScript(user: AuthUser, id: string) {
  let announced = "";
  const outcome = await withTransaction(async (client) => {
    const script = await lockActiveScript(client, id);
    const result = { success: true, scriptId: id, scriptName: script.name };
    if (!mayChangeDirectly(user, script)) {
      const { requestId, isNew } = await openRequest(client, script, user, "archive", {});
      if (isNew) announced = script.name;
      return { ...result, archived: false, pendingReview: true, requestId };
    }
    await applyArchive(client, script, user);
    return { ...result, archived: true, pendingReview: false };
  });
  if (announced) void announceReview(user, "archive", announced);
  return outcome;
}

export async function restoreScript(user: AuthUser, id: string) {
  return withTransaction(async (client) => {
    const script = await lockScript(client, id);
    if (!script.archivedAt) throw new ScriptReviewError(409, "This script is not archived");
    const taken = await client.query("SELECT 1 FROM managed_scripts WHERE name = $1 AND platform = $2 AND archived_at IS NULL", [script.name, script.platform]);
    if (taken.rowCount) throw new ScriptReviewError(409, `Another ${script.platform} script is now named "${script.name}". Rename that one first`);
    await client.query("UPDATE managed_scripts SET archived_at = NULL, archived_by = NULL, updated_at = now() WHERE id = $1", [id]);
    await writeAudit({ actorUserId: user.id, action: "script.restored", entityType: "script", entityId: id, details: { name: script.name } }, client);
    return { success: true };
  });
}

export async function reviewVersion(user: AuthUser, scriptId: string, versionId: string, review: ReviewDecision) {
  return withTransaction(async (client) => {
    const script = await lockActiveScript(client, scriptId);
    const found = await client.query("SELECT version, review_status FROM managed_script_versions WHERE id = $1 AND script_id = $2", [versionId, scriptId]);
    const version = found.rows[0];
    if (!version) throw new ScriptReviewError(404, "Script version not found");
    if (version.review_status !== "pending") throw new ScriptReviewError(409, `Version ${version.version} was already ${version.review_status}`);
    if (review.decision === "approve") {
      // It would be approved and still never run, because a newer one is used.
      const newer = await client.query("SELECT max(version) AS version FROM managed_script_versions WHERE script_id = $1 AND review_status = 'approved' AND version > $2", [scriptId, version.version]);
      if (newer.rows[0].version) throw new ScriptReviewError(409, `Version ${newer.rows[0].version} is already in use and newer. Reject this one, or save its content as a new version`);
    }
    const status = review.decision === "approve" ? "approved" : "rejected";
    await client.query(
      "UPDATE managed_script_versions SET review_status = $1, reviewed_by = $2, reviewed_at = now(), review_note = $3 WHERE id = $4",
      [status, user.id, review.note, versionId]
    );
    await client.query("UPDATE managed_scripts SET updated_at = now() WHERE id = $1", [scriptId]);
    await writeAudit({ actorUserId: user.id, action: `script.version_${status}`, entityType: "script", entityId: scriptId, details: { name: script.name, version: version.version, note: review.note } }, client);
    return { success: true, status };
  });
}

export async function reviewRequest(user: AuthUser, scriptId: string, requestId: string, review: ReviewDecision) {
  return withTransaction(async (client) => {
    const script = await lockActiveScript(client, scriptId);
    const found = await client.query("SELECT kind, changes, status FROM managed_script_requests WHERE id = $1 AND script_id = $2", [requestId, scriptId]);
    const request = found.rows[0];
    if (!request) throw new ScriptReviewError(404, "Request not found");
    if (request.status !== "pending") throw new ScriptReviewError(409, request.status === "replaced" ? "This request was replaced by a newer one" : `This request was already ${request.status}`);
    const status = review.decision === "approve" ? "approved" : "rejected";
    await client.query(
      "UPDATE managed_script_requests SET status = $1, reviewed_by = $2, reviewed_at = now(), review_note = $3 WHERE id = $4",
      [status, user.id, review.note, requestId]
    );
    await writeAudit({ actorUserId: user.id, action: `script.${request.kind}_${status}`, entityType: "script", entityId: scriptId, details: { name: script.name, note: review.note, ...(request.kind === "update" ? { changes: request.changes } : {}) } }, client);
    if (status === "approved") {
      if (request.kind === "archive") await applyArchive(client, script, user);
      else await applyDetails(client, scriptId, request.changes as Partial<ScriptDetails>);
    }
    return { success: true, status };
  });
}

export async function withdrawVersion(user: AuthUser, scriptId: string, versionId: string) {
  return withTransaction(async (client) => {
    const script = await lockActiveScript(client, scriptId);
    const version = (await client.query("SELECT version, review_status, created_by FROM managed_script_versions WHERE id = $1 AND script_id = $2", [versionId, scriptId])).rows[0];
    if (!version) throw new ScriptReviewError(404, "Script version not found");
    if (version.created_by !== user.id) throw new ScriptReviewError(403, "Only whoever added this version can withdraw it");
    if (version.review_status !== "pending") throw new ScriptReviewError(409, `Version ${version.version} was already ${version.review_status}`);
    await client.query("UPDATE managed_script_versions SET review_status = 'withdrawn' WHERE id = $1", [versionId]);
    await writeAudit({ actorUserId: user.id, action: "script.version_withdrawn", entityType: "script", entityId: scriptId, details: { name: script.name, version: version.version } }, client);
    return { success: true, status: "withdrawn" };
  });
}

export async function withdrawRequest(user: AuthUser, scriptId: string, requestId: string) {
  return withTransaction(async (client) => {
    const script = await lockActiveScript(client, scriptId);
    const request = (await client.query("SELECT kind, status, requested_by FROM managed_script_requests WHERE id = $1 AND script_id = $2", [requestId, scriptId])).rows[0];
    if (!request) throw new ScriptReviewError(404, "Request not found");
    if (request.requested_by !== user.id) throw new ScriptReviewError(403, "Only whoever made this request can withdraw it");
    if (request.status !== "pending") throw new ScriptReviewError(409, `This request was already ${request.status}`);
    await client.query("UPDATE managed_script_requests SET status = 'withdrawn' WHERE id = $1", [requestId]);
    await writeAudit({ actorUserId: user.id, action: `script.${request.kind}_withdrawn`, entityType: "script", entityId: scriptId, details: { name: script.name } }, client);
    return { success: true, status: "withdrawn" };
  });
}
