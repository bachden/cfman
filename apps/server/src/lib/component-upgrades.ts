import { config } from "../config.js";
import { commandAgentVersion } from "./agent-programs.js";
import { getPublicBaseUrl } from "./app-settings.js";
import { writeAudit } from "./audit.js";
import { CloudflaredReleaseError, cloudflaredVersionNumber, compareCloudflaredVersions, resolveCloudflaredRelease, type CloudflaredRelease } from "./cloudflared-release.js";
import { dispatchUntrackedScript, ensureCommandAgentToken, getCommandAgentConfig } from "./command-agent.js";
import { pool } from "./database.js";
import { createOpaqueToken, hashToken } from "./security.js";
import { upgradeLauncher, upgradeScript } from "./upgrade-scripts.js";

export const UPGRADE_COMPONENTS = ["command_agent", "cloudflared"] as const;
export type UpgradeComponent = (typeof UPGRADE_COMPONENTS)[number];
type Platform = "windows" | "unix";

// Covers a slow download plus both waits for the tunnel, before and after a
// rollback. An upgrade nobody reported on by then is given up on.
const UPGRADE_LIFETIME_MS = 20 * 60 * 1000;

// The launcher's only job is to download the upgrade script, which takes
// seconds. Waiting out the whole lifetime for one that never did is wasted:
// the machine holds its single upgrade slot the entire time, and the tab for
// the other component reads "upgrade in progress" with nothing running.
const LAUNCH_GRACE_MS = 3 * 60 * 1000;

export class UpgradeError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

export type ComponentVersion = { version: string | null; target: string; outdated: boolean | null };

/** `outdated` is null when the installed version is not known. */
export function describeComponents(input: {
  platform: Platform | null;
  agentVersion: string | null;
  cloudflaredVersion: string | null;
}): { commandAgent: ComponentVersion; cloudflared: ComponentVersion } | null {
  if (!input.platform) return null;
  const agentTarget = commandAgentVersion(input.platform);
  const cloudflared = cloudflaredVersionNumber(input.cloudflaredVersion);
  return {
    // An agent that never reported a version is older than version reporting.
    commandAgent: { version: input.agentVersion, target: agentTarget, outdated: input.agentVersion !== agentTarget },
    cloudflared: {
      version: cloudflared,
      target: config.CLOUDFLARED_VERSION,
      outdated: cloudflared ? compareCloudflaredVersions(cloudflared, config.CLOUDFLARED_VERSION) < 0 : null
    }
  };
}

/**
 * Gives up on an upgrade whose script the machine never fetched.
 *
 * The launcher reports its own failures, but over the same public base URL it
 * just failed to download from - a machine that cannot reach this server
 * cannot tell it so either, and the upgrade would sit 'scheduled' until its
 * lifetime ran out. Not fetching the script is the one failure this server
 * can see by itself, so it is the one that must not wait.
 */
export async function expireUnlaunchedUpgrades(): Promise<void> {
  const baseUrl = await getPublicBaseUrl();
  await pool.query(
    `UPDATE tunnel_component_upgrades
        SET status = 'timed_out', finished_at = now(), error = $2
      WHERE status = 'scheduled' AND started_at IS NULL
        AND created_at <= now() - ($1 || ' milliseconds')::interval`,
    [String(LAUNCH_GRACE_MS), `The machine never fetched the upgrade script. Check that it can reach ${baseUrl}.`]
  );
}

export async function expireStaleUpgrades(): Promise<void> {
  await pool.query(
    `UPDATE tunnel_component_upgrades
        SET status = 'timed_out', finished_at = now(),
            error = 'The machine did not report a result in time. Check that it is online before trying again.'
      WHERE status IN ('scheduled', 'running') AND expires_at <= now()`
  );
}

export type StartedUpgrade = { upgradeId: string; component: UpgradeComponent; fromVersion: string | null; targetVersion: string; status: "scheduled" };

export async function startUpgrade(input: {
  tunnelId: string;
  component: UpgradeComponent;
  version?: string | undefined;
  force?: boolean | undefined;
  requestedBy: string;
}): Promise<StartedUpgrade> {
  await expireStaleUpgrades();
  const found = await pool.query(
    `SELECT s.id, s.cloudflared_version, e.id AS enrollment_id, e.platform,
            (SELECT agent_version FROM tunnel_command_agents WHERE tunnel_id = s.id) AS agent_version
       FROM tunnels s
       LEFT JOIN LATERAL (
         SELECT id, CASE WHEN platform = 'windows' THEN 'windows' ELSE 'unix' END AS platform
           FROM enrollments
          WHERE tunnel_id = s.id AND platform IS NOT NULL AND status IN ('ready', 'installed')
            AND unenrolled_at IS NULL AND deleted_at IS NULL
          ORDER BY COALESCE(installed_at, claimed_at, created_at) DESC
          LIMIT 1
       ) e ON TRUE
      WHERE s.id = $1`,
    [input.tunnelId]
  );
  const tunnel = found.rows[0];
  if (!tunnel) throw new UpgradeError(404, "Tunnel not found");
  if (!tunnel.enrollment_id) throw new UpgradeError(409, "This tunnel has no active enrollment");
  const agent = await getCommandAgentConfig(input.tunnelId);
  if (!agent) throw new UpgradeError(409, "No command agent route is configured for this tunnel");
  const platform = tunnel.platform as Platform;

  let targetVersion: string;
  let fromVersion: string | null;
  let release: CloudflaredRelease | null = null;
  if (input.component === "cloudflared") {
    try {
      release = await resolveCloudflaredRelease(input.version);
    } catch (error) {
      if (error instanceof CloudflaredReleaseError) throw new UpgradeError(502, error.message);
      throw error;
    }
    targetVersion = release.version;
    fromVersion = cloudflaredVersionNumber(tunnel.cloudflared_version as string | null);
  } else {
    if (input.version) throw new UpgradeError(400, "The command agent always upgrades to the version this server ships");
    targetVersion = commandAgentVersion(platform);
    fromVersion = tunnel.agent_version as string | null;
    // Restarting the agent takes the scripts it is running down with it.
    const busy = await pool.query(
      "SELECT 1 FROM tunnel_command_executions WHERE tunnel_id = $1 AND status IN ('scheduled', 'running') LIMIT 1",
      [input.tunnelId]
    );
    if (busy.rowCount) throw new UpgradeError(409, "A script is still running on this machine. Upgrade the command agent after it finishes.");
  }
  if (!input.force && fromVersion === targetVersion) {
    throw new UpgradeError(409, `${input.component === "cloudflared" ? "cloudflared" : "The command agent"} is already at version ${targetVersion}`);
  }

  await expireUnlaunchedUpgrades();
  const token = createOpaqueToken();
  const inserted = await pool.query(
    `INSERT INTO tunnel_component_upgrades(
       tunnel_id, enrollment_id, component, platform, from_version, target_version, release, token_hash, expires_at, requested_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (tunnel_id) WHERE status IN ('scheduled', 'running') DO NOTHING
     RETURNING id`,
    [
      input.tunnelId, tunnel.enrollment_id, input.component, platform, fromVersion, targetVersion,
      release ? JSON.stringify(release) : null, hashToken(token), new Date(Date.now() + UPGRADE_LIFETIME_MS), input.requestedBy
    ]
  );
  const upgradeId = inserted.rows[0]?.id as string | undefined;
  if (!upgradeId) throw new UpgradeError(409, "Another upgrade is already running on this machine");
  await writeAudit({
    actorUserId: input.requestedBy,
    action: "tunnel.component_upgrade_requested",
    entityType: "tunnel",
    entityId: input.tunnelId,
    details: { upgradeId, component: input.component, fromVersion, targetVersion }
  });

  try {
    await dispatchUntrackedScript(input.tunnelId, upgradeLauncher({ platform, upgradeId, token, publicBaseUrl: await getPublicBaseUrl() }), 60_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The command agent could not be reached";
    await pool.query(
      `UPDATE tunnel_component_upgrades SET status = 'failed', error = $1, finished_at = now()
        WHERE id = $2 AND status = 'scheduled'`,
      [`The command agent did not accept the upgrade: ${message}`, upgradeId]
    );
    throw new UpgradeError(502, `The command agent did not accept the upgrade: ${message}`);
  }
  return { upgradeId, component: input.component, fromVersion, targetVersion, status: "scheduled" };
}

/** Null once the upgrade is over or its token has expired. */
export async function buildUpgradeScript(token: string): Promise<{ platform: Platform; script: string } | null> {
  const found = await pool.query(
    `SELECT id, tunnel_id, component, platform, target_version, release
       FROM tunnel_component_upgrades
      WHERE token_hash = $1 AND status IN ('scheduled', 'running') AND expires_at > now()`,
    [hashToken(token)]
  );
  const upgrade = found.rows[0];
  if (!upgrade) return null;
  await pool.query(
    "UPDATE tunnel_component_upgrades SET started_at = COALESCE(started_at, now()) WHERE id = $1",
    [upgrade.id]
  );
  const script = upgradeScript({
    platform: upgrade.platform,
    component: upgrade.component,
    upgradeId: upgrade.id,
    token,
    publicBaseUrl: await getPublicBaseUrl(),
    agentToken: await ensureCommandAgentToken(pool, upgrade.tunnel_id),
    targetVersion: upgrade.target_version,
    release: upgrade.release as CloudflaredRelease | null
  });
  return { platform: upgrade.platform, script };
}

/**
 * Calls the machine's agent the way every script reaches it, through
 * Cloudflare and the machine's cloudflared. The machine cannot tell this from
 * the inside: a local process can look healthy while nothing gets through.
 */
export async function probeUpgradingTunnel(token: string): Promise<boolean | null> {
  const found = await pool.query(
    `SELECT tunnel_id FROM tunnel_component_upgrades
      WHERE token_hash = $1 AND status IN ('scheduled', 'running') AND expires_at > now()`,
    [hashToken(token)]
  );
  if (!found.rowCount) return null;
  const agent = await getCommandAgentConfig(found.rows[0].tunnel_id);
  if (!agent) return false;
  try {
    const response = await fetch(`${agent.endpoint.replace(/\/$/, "")}/health`, {
      headers: { "X-Cloudflare-Man-Agent-Token": agent.token },
      signal: AbortSignal.timeout(8_000)
    });
    const payload = await response.json().catch(() => ({})) as { ready?: boolean };
    return response.ok && payload.ready === true;
  } catch {
    return false;
  }
}

export type UpgradeReport = {
  token: string;
  status: "running" | "succeeded" | "rolled_back" | "failed";
  step: string;
  message: string;
};

export async function recordUpgradeReport(report: UpgradeReport): Promise<boolean> {
  const final = report.status !== "running";
  const updated = await pool.query(
    // A late result still replaces the timeout, since it says what really
    // happened to the machine; progress lines no longer matter by then.
    `UPDATE tunnel_component_upgrades
        SET status = $2,
            started_at = COALESCE(started_at, now()),
            finished_at = CASE WHEN $3 THEN now() ELSE finished_at END,
            error = CASE WHEN $2 IN ('failed', 'rolled_back') THEN $5 WHEN $2 = 'succeeded' THEN null ELSE error END,
            events = CASE WHEN jsonb_array_length(events) < 100
              THEN events || jsonb_build_object('at', now(), 'status', $2::text, 'step', $4::text, 'message', $5::text)
              ELSE events END
      WHERE token_hash = $1 AND (status IN ('scheduled', 'running') OR ($3 AND status = 'timed_out'))
      RETURNING id, tunnel_id, component, from_version, target_version, requested_by`,
    [hashToken(report.token), report.status, final, report.step, report.message]
  );
  const upgrade = updated.rows[0];
  if (!upgrade) return false;
  if (!final) return true;
  if (report.status === "succeeded") {
    if (upgrade.component === "cloudflared") {
      await pool.query("UPDATE tunnels SET cloudflared_version = $1, updated_at = now() WHERE id = $2", [upgrade.target_version, upgrade.tunnel_id]);
    } else {
      await pool.query(
        `UPDATE tunnel_command_agents
            SET agent_version = $1, status = 'ready', last_seen_at = now(), last_error = null, updated_at = now()
          WHERE tunnel_id = $2`,
        [upgrade.target_version, upgrade.tunnel_id]
      );
    }
  }
  await writeAudit({
    ...(upgrade.requested_by ? { actorUserId: upgrade.requested_by as string } : {}),
    action: `tunnel.component_upgrade_${report.status}`,
    entityType: "tunnel",
    entityId: upgrade.tunnel_id,
    details: {
      upgradeId: upgrade.id,
      component: upgrade.component,
      fromVersion: upgrade.from_version,
      targetVersion: upgrade.target_version,
      ...(report.status === "succeeded" ? {} : { error: report.message })
    }
  });
  return true;
}

export async function listUpgrades(tunnelId: string, limit: number): Promise<unknown[]> {
  await expireStaleUpgrades();
  const result = await pool.query(
    `SELECT u.id, u.enrollment_id AS "enrollmentId", u.component, u.platform, u.from_version AS "fromVersion",
            u.target_version AS "targetVersion", u.status, u.error, u.events, users.username AS "requestedBy",
            u.created_at AS "createdAt", u.started_at AS "startedAt", u.finished_at AS "finishedAt"
       FROM tunnel_component_upgrades u
       LEFT JOIN users ON users.id = u.requested_by
      WHERE u.tunnel_id = $1
      ORDER BY u.created_at DESC
      LIMIT $2`,
    [tunnelId, limit]
  );
  return result.rows;
}
