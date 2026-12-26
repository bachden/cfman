import { writeAudit } from "./audit.js";
import { CloudflareClient } from "./cloudflare.js";
import { pool } from "./database.js";
import { checkBrowserRdpGateway } from "./monitor.js";
import { withTunnelCloudflareLock } from "./provisioning.js";
import { decryptSecret } from "./security.js";
import { findSshRouteHostname } from "./ssh.js";

// Cloudflare Access is brought in line with staff_tunnel_access by comparing
// the two, not by acting on each change: whatever changed a grant, an email, a
// role or a user, and whether or not cfman was restarted or Cloudflare was out
// of reach since, the difference is still there to be found.
const TUNNELS_WITH_WANTED = `
  FROM tunnels s
  JOIN cloudflare_accounts a ON a.id = s.account_id
  JOIN zones z ON z.id = s.zone_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(array_agg(lower(u.email) ORDER BY lower(u.email)), '{}') AS emails
      FROM staff_tunnel_access x JOIN users u ON u.id = x.user_id
     WHERE x.tunnel_id = s.id AND x.level = 'full' AND u.role = 'staff' AND u.email IS NOT NULL
  ) staff
  CROSS JOIN LATERAL (
    SELECT CASE WHEN s.rdp_target_id IS NOT NULL AND s.rdp_url IS NOT NULL THEN staff.emails ELSE '{}' END AS rdp,
           CASE WHEN s.ssh_access_app_id IS NOT NULL AND a.ssh_access_policy_id IS NOT NULL THEN staff.emails ELSE '{}' END AS ssh
  ) wanted`;
const OUT_OF_SYNC = "(s.rdp_staff_emails IS DISTINCT FROM wanted.rdp OR s.ssh_staff_emails IS DISTINCT FROM wanted.ssh)";
const RETRY_AFTER = "5 minutes";

export type StaffRdpResources = { rdp_staff_app_id: string | null; rdp_staff_policy_id: string | null; rdp_staff_dns_record_id: string | null };

type SyncRow = StaffRdpResources & {
  id: string;
  display_name: string;
  tenant_code: string;
  tunnel_code: string;
  account_row_id: string;
  provider_mode: "live" | "mock";
  cf_account_id: string | null;
  api_token_encrypted: string | null;
  cf_zone_id: string | null;
  zone_name: string;
  rdp_url: string | null;
  rdp_target_hostname: string | null;
  rdp_staff_hostname: string | null;
  rdp_staff_emails: string[] | null;
  ssh_staff_emails: string[] | null;
  ssh_access_app_id: string | null;
  ssh_access_policy_id: string | null;
  ssh_staff_policy_id: string | null;
  ssh_username: string | null;
  wanted_rdp: string[];
  wanted_ssh: string[];
};

class TunnelGone extends Error {}

const sameEmails = (left: string[] | null, right: string[]) => left !== null && left.join("\n") === right.join("\n");
// An unknown earlier state counts as wider: it may have let somebody in.
const isNarrower = (before: string[] | null, after: string[]) => before === null || before.some((email) => !after.includes(email));

/** The same gateway address, on the hostname that lets this tunnel's staff in. */
export function staffRdpUrl(rdpUrl: string, staffHostname: string): string {
  const url = new URL(rdpUrl);
  url.hostname = staffHostname;
  return url.toString();
}

/** Removes from Cloudflare what lets staff in to a tunnel's remote desktop. */
export async function removeStaffRdp(client: CloudflareClient, cfZoneId: string | null, row: StaffRdpResources): Promise<void> {
  // A policy that an application still uses cannot be deleted.
  if (row.rdp_staff_app_id) await client.deleteAccessApplication(row.rdp_staff_app_id);
  if (row.rdp_staff_policy_id) await client.deleteAccessPolicy(row.rdp_staff_policy_id);
  if (row.rdp_staff_dns_record_id) await client.deleteDnsRecord(cfZoneId ?? "mock-zone", row.rdp_staff_dns_record_id);
}

async function save(row: SyncRow, changes: Partial<SyncRow>): Promise<void> {
  Object.assign(row, changes);
  const names = Object.keys(changes);
  const result = await pool.query(
    `UPDATE tunnels SET ${names.map((name, index) => `${name} = $${index + 2}`).join(", ")}, updated_at = now() WHERE id = $1`,
    [row.id, ...Object.values(changes)]
  );
  if (!result.rowCount) throw new TunnelGone("The tunnel was deleted");
}

/** Resolves to whether sessions that are already open were ended too. */
async function syncRdp(client: CloudflareClient, row: SyncRow): Promise<boolean | null> {
  const emails = row.wanted_rdp;
  const narrower = isNarrower(row.rdp_staff_emails, emails);
  await save(row, { rdp_staff_emails: null });
  let revoked: boolean | null = null;
  if (!emails.length) {
    if (row.rdp_staff_app_id) revoked = await client.revokeAccessSessions(row.rdp_staff_app_id);
    await removeStaffRdp(client, row.cf_zone_id, row);
    await save(row, { rdp_staff_app_id: null, rdp_staff_policy_id: null, rdp_staff_dns_record_id: null, rdp_staff_hostname: null, rdp_staff_emails: [] });
    return revoked;
  }
  const name = `cfman RDP staff ${row.id}`;
  const hostname = `rdp-${row.id.replaceAll("-", "").slice(0, 12)}.${row.zone_name}`;
  await save(row, { rdp_staff_policy_id: (await client.ensureRdpAccessPolicy(row.rdp_staff_policy_id, emails, name)).id });
  await save(row, { rdp_staff_dns_record_id: (await client.ensureBrowserRdpDnsRecord(row.cf_zone_id ?? "mock-zone", hostname)).id });
  const application = await client.ensureBrowserRdpApplication({
    existingId: row.rdp_staff_app_id,
    name: `cfman RDP ${row.display_name}`,
    domain: hostname,
    policyId: row.rdp_staff_policy_id!,
    targetHostnames: [row.rdp_target_hostname!]
  });
  await save(row, { rdp_staff_app_id: application.id });
  if (narrower) revoked = await client.revokeAccessSessions(application.id);
  if (row.rdp_staff_hostname !== hostname && row.provider_mode === "live") {
    const gateway = await checkBrowserRdpGateway(staffRdpUrl(row.rdp_url!, hostname));
    if (!gateway.reachable) throw new Error(gateway.error ?? "The remote desktop address for staff is not ready");
  }
  await save(row, { rdp_staff_hostname: hostname, rdp_staff_emails: emails });
  return revoked;
}

async function syncSsh(client: CloudflareClient, row: SyncRow): Promise<boolean | null> {
  const emails = row.wanted_ssh;
  const narrower = isNarrower(row.ssh_staff_emails, emails);
  await save(row, { ssh_staff_emails: null });
  if (emails.length) {
    const policy = await client.ensureSshAccessPolicy(row.ssh_staff_policy_id, emails, row.ssh_username ? [row.ssh_username] : [], `cfman SSH staff ${row.id}`);
    await save(row, { ssh_staff_policy_id: policy.id });
  }
  const hostname = await findSshRouteHostname(row.id);
  if (row.ssh_access_app_id && row.ssh_access_policy_id && hostname) {
    await client.ensureBrowserSshApplication({
      existingId: row.ssh_access_app_id,
      name: `cfman SSH ${row.tenant_code}-${row.tunnel_code}`,
      domain: hostname,
      policyIds: [row.ssh_access_policy_id, ...(emails.length ? [row.ssh_staff_policy_id!] : [])]
    });
  }
  if (!emails.length && row.ssh_staff_policy_id) {
    await client.deleteAccessPolicy(row.ssh_staff_policy_id);
    await save(row, { ssh_staff_policy_id: null });
  }
  // This also signs the account's operators out of this tunnel; they can sign in again.
  const revoked = narrower && row.ssh_access_app_id ? await client.revokeAccessSessions(row.ssh_access_app_id) : null;
  await save(row, { ssh_staff_emails: emails });
  return revoked;
}

async function syncTunnel(tunnelId: string): Promise<void> {
  await withTunnelCloudflareLock(tunnelId, async (lockClient) => {
    // Provisioning browser SSH writes the same application under this lock.
    const account = (await pool.query("SELECT account_id FROM tunnels WHERE id = $1", [tunnelId])).rows[0];
    if (!account) return;
    const sshLock = `cfman:ssh-account:${account.account_id}`;
    await lockClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [sshLock]);
    let client: CloudflareClient | undefined;
    let row: SyncRow | undefined;
    try {
      row = (await pool.query(
        `SELECT s.id, s.display_name, s.tenant_code, s.tunnel_code, s.rdp_url, s.rdp_target_hostname, s.rdp_staff_hostname, s.rdp_staff_emails, s.ssh_staff_emails,
                s.rdp_staff_app_id, s.rdp_staff_policy_id, s.rdp_staff_dns_record_id,
                s.ssh_access_app_id, s.ssh_staff_policy_id, s.ssh_username, a.ssh_access_policy_id,
                a.id AS account_row_id, a.provider_mode, a.cf_account_id, a.api_token_encrypted,
                z.cf_zone_id, z.name AS zone_name, wanted.rdp AS wanted_rdp, wanted.ssh AS wanted_ssh
           ${TUNNELS_WITH_WANTED}
          WHERE s.id = $1 AND ${OUT_OF_SYNC}`,
        [tunnelId]
      )).rows[0] as SyncRow | undefined;
      if (!row) return;
      client = new CloudflareClient(
        row.cf_account_id ?? row.account_row_id,
        row.api_token_encrypted ? decryptSecret(row.api_token_encrypted) : "mock",
        row.provider_mode
      );
      const details: Record<string, unknown> = {};
      if (!sameEmails(row.rdp_staff_emails, row.wanted_rdp)) {
        const sessionsEnded = await syncRdp(client, row);
        details.remoteDesktop = { staff: row.wanted_rdp, ...(sessionsEnded === null ? {} : { sessionsEnded }) };
      }
      if (!sameEmails(row.ssh_staff_emails, row.wanted_ssh)) {
        const sessionsEnded = await syncSsh(client, row);
        details.ssh = { staff: row.wanted_ssh, ...(sessionsEnded === null ? {} : { sessionsEnded }) };
      }
      await pool.query("UPDATE tunnels SET remote_access_error = null, remote_access_retry_at = null WHERE id = $1", [tunnelId]);
      await writeAudit({ action: "tunnel.staff_remote_access_updated", entityType: "tunnel", entityId: tunnelId, details });
    } catch (error) {
      if (error instanceof TunnelGone && client && row) {
        // Deleted meanwhile, without what was only just created.
        await removeStaffRdp(client, row.cf_zone_id, row);
        if (row.ssh_access_app_id) await client.deleteAccessApplication(row.ssh_access_app_id);
        if (row.ssh_staff_policy_id) await client.deleteAccessPolicy(row.ssh_staff_policy_id);
        return;
      }
      throw error;
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [sshLock]).catch(() => undefined);
    }
  });
}

const attempted = new Set<string>();
let retryNow = false;
let running: Promise<void> | null = null;

async function syncAll(): Promise<void> {
  for (;;) {
    // Looked up again after every tunnel, access to take away first, so that
    // it does not wait behind a long list of tunnels being opened.
    const next = (await pool.query(
      `SELECT s.id ${TUNNELS_WITH_WANTED}
        WHERE ${OUT_OF_SYNC} AND NOT (s.id = ANY($1::uuid[]))
          AND ($2 OR s.remote_access_retry_at IS NULL OR s.remote_access_retry_at <= now())
        ORDER BY COALESCE(s.rdp_staff_emails <@ wanted.rdp AND s.ssh_staff_emails <@ wanted.ssh, false), s.id
        LIMIT 1`,
      [[...attempted], retryNow]
    )).rows[0];
    if (!next) return;
    attempted.add(next.id);
    try {
      await syncTunnel(next.id);
    } catch (error) {
      await pool.query(
        `UPDATE tunnels SET remote_access_error = $1, remote_access_retry_at = now() + interval '${RETRY_AFTER}' WHERE id = $2`,
        [error instanceof Error ? error.message : String(error), next.id]
      );
    }
  }
}

/**
 * Lets in through Cloudflare Access exactly the staff who have Full access.
 * With `now`, tunnels that recently failed are tried again as well.
 */
export function syncRemoteAccess({ now = false } = {}): Promise<void> {
  if (now) {
    retryNow = true;
    attempted.clear();
  }
  running ??= syncAll().finally(() => {
    running = null;
    retryNow = false;
    attempted.clear();
  });
  return running;
}

/** For after a change to who may reach what: the request does not wait for Cloudflare. */
export function remoteAccessChanged(): void {
  void syncRemoteAccess({ now: true }).catch(() => undefined);
}

export function scheduleRemoteAccessSync(intervalMs = 30 * 1000): void {
  setInterval(() => void syncRemoteAccess().catch(() => undefined), intervalMs).unref();
}

/** Tunnels on which Cloudflare does not match cfman yet. */
export async function pendingRemoteAccess(): Promise<Array<{ tunnelId: string; displayName: string; error: string | null }>> {
  return (await pool.query(
    `SELECT s.id AS "tunnelId", s.display_name AS "displayName", s.remote_access_error AS error ${TUNNELS_WITH_WANTED}
      WHERE ${OUT_OF_SYNC} ORDER BY s.display_name`
  )).rows;
}
