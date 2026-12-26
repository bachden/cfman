import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { AuthUser } from "../types.js";
import { pool } from "./database.js";
import { isStaff, replaceTunnelAccess } from "./staff-access.js";
import { isPathWithin, requireStoragePath, storageSlug } from "./storage/paths.js";
import { StorageError } from "./storage/types.js";

const STAFF_FOLDER = "staff";

export type StaffPermissions = {
  /** Retry RDP and SSH, diagnose, and upgrade, on tunnels they can operate. */
  maintain: boolean;
  /** Read automation rules and what they did, on every tunnel. */
  viewAutomation: boolean;
  /** Folders of the file store they may change, their own first. "" is all of it. */
  folders: string[];
};

/** Where a staff member may always write. It comes into being with the first file. */
export function ownFolder(username: string): string {
  return `${STAFF_FOLDER}/${storageSlug(username.toLowerCase(), (input) => createHash("sha256").update(input).digest("hex"))}`;
}

export async function permissionsOf(user: Pick<AuthUser, "id" | "role">): Promise<StaffPermissions> {
  if (!isStaff(user)) return { maintain: true, viewAutomation: true, folders: [""] };
  // The role is read again: an upload URL outlives the request that made it.
  const row = (await pool.query("SELECT username, role, may_maintain, may_view_automation, file_folders FROM users WHERE id = $1", [user.id])).rows[0];
  if (!row) return { maintain: false, viewAutomation: false, folders: [] };
  return { maintain: row.may_maintain, viewAutomation: row.may_view_automation, folders: [ownFolder(row.username), ...row.file_folders] };
}

export function mayWriteIn(folders: string[], path: string): boolean {
  return folders.some((folder) => isPathWithin(folder, path));
}

/**
 * Refuses a path outside the folders the user may change. A folder they were
 * given is itself out of reach for a move or delete, which `replaces` says.
 */
export async function assertMayWrite(user: Pick<AuthUser, "id" | "role">, rawPath: string, replaces = false): Promise<void> {
  if (!isStaff(user)) return;
  const path = requireStoragePath(rawPath);
  const { folders } = await permissionsOf(user);
  if (!mayWriteIn(folders, path)) {
    throw new StorageError(`You can read ${path} but not change it. You can write in ${folders.map((folder) => `${folder}/`).join(", ")}; ask an administrator for another folder`, 403);
  }
  if (replaces && folders.includes(path)) throw new StorageError(`${path} was given to you as a whole and cannot be moved or deleted`, 403);
}

export async function saveStaffPermissions(client: PoolClient, userId: string, permissions: StaffPermissions): Promise<void> {
  await client.query(
    "UPDATE users SET may_maintain = $1, may_view_automation = $2, file_folders = $3, updated_at = now() WHERE id = $4",
    [permissions.maintain, permissions.viewAutomation, permissions.folders, userId]
  );
}

// Tunnels, permissions and email are there for staff only, and do not outlive
// the role.
export async function clearStaffGrants(client: PoolClient, userId: string, actorId: string): Promise<void> {
  await replaceTunnelAccess(client, userId, [], actorId);
  await saveStaffPermissions(client, userId, { maintain: false, viewAutomation: false, folders: [] });
  await client.query("UPDATE users SET email = null WHERE id = $1", [userId]);
}
