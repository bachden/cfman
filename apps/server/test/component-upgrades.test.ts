import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";

// A schema of its own: node:test runs the test files concurrently.
process.env.DATABASE_SCHEMA = "test_component_upgrades";

const AGENT = "https://agent.upgrades-test.example/agent";
const realFetch = globalThis.fetch;
let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let commandAgentVersion: (typeof import("../src/lib/agent-programs.js"))["commandAgentVersion"];
let cookie = "";
let tunnelId = "";
let enrollmentId = "";
let agentOnline = true;
let launchers: string[] = [];

const asset = (name: string, sha256 = "ab".repeat(32)) => ({ name, url: `https://api.github.test/${name}`, browser_download_url: `https://github.test/${name}`, digest: `sha256:${sha256}` });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

before(async () => {
  const database = await import("../src/lib/database.js");
  ({ commandAgentVersion } = await import("../src/lib/agent-programs.js"));
  pool = database.pool;
  await database.runMigrations();
  await database.seedRootUser();
  await pool.query("TRUNCATE audit_logs, enrollments, tunnels, zones, cloudflare_accounts, sessions RESTART IDENTITY CASCADE");
  const { buildApp } = await import("../src/app.js");
  app = await buildApp();
  await app.ready();
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "root", password: "12345678" } });
  cookie = login.headers["set-cookie"]!.toString().split(";")[0]!;
  const account = await pool.query("INSERT INTO cloudflare_accounts(name, provider_mode, status) VALUES ('upgrades', 'mock', 'active') RETURNING id");
  const zone = await pool.query("INSERT INTO zones(account_id, name) VALUES ($1, 'upgrades-test.example') RETURNING id", [account.rows[0].id]);
  const tunnel = await pool.query(
    `INSERT INTO tunnels(tenant_code, tunnel_code, display_name, account_id, zone_id, hostname)
     VALUES ('t', 'upgrades', 'Upgrades', $1, $2, 'agent.upgrades-test.example') RETURNING id`,
    [account.rows[0].id, zone.rows[0].id]
  );
  tunnelId = tunnel.rows[0].id;
  const publication = await pool.query("INSERT INTO tunnel_publications(tunnel_id, hostname) VALUES ($1, 'agent.upgrades-test.example') RETURNING id", [tunnelId]);
  await pool.query(
    "INSERT INTO tunnel_routes(publication_id, path, service_url, route_kind) VALUES ($1, '/agent', 'http://127.0.0.1:47831', 'command_agent')",
    [publication.rows[0].id]
  );
  const { ensureCommandAgentToken } = await import("../src/lib/command-agent.js");
  await ensureCommandAgentToken(pool, tunnelId);

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === AGENT) {
      if (!agentOnline) return json({ error: "Bad gateway" }, 502);
      const { script } = JSON.parse(String(init?.body));
      launchers.push(script);
      return json({ scheduled: true }, 202);
    }
    if (url === `${AGENT}/health`) return agentOnline ? json({ ready: true }) : json({}, 502);
    if (url.endsWith("/releases/latest") || url.endsWith("/releases/tags/2026.12.2")) {
      return json({ tag_name: "2026.12.2", assets: [asset("cloudflared-windows-amd64.exe"), asset("cloudflared-linux-amd64", "cd".repeat(32)), asset("cloudflared-linux-amd64.deb")] });
    }
    if (url.includes("api.github.com")) return json({}, 404);
    throw new Error(`Unexpected request to ${url}`);
  };
});

beforeEach(async () => {
  agentOnline = true;
  launchers = [];
  await pool.query("DELETE FROM tunnel_component_upgrades");
  await pool.query("DELETE FROM tunnel_command_executions");
  await pool.query("DELETE FROM enrollments");
  await pool.query("UPDATE tunnel_command_agents SET agent_version = null");
  await pool.query("UPDATE tunnels SET cloudflared_version = 'cloudflared version 2026.7.2 (built 2026-07-15T04:01 UTC)'");
  await enroll("windows");
});

after(async () => {
  globalThis.fetch = realFetch;
  if (app) await app.close();
  if (pool) await pool.end();
});

async function enroll(platform: "windows" | "linux") {
  await pool.query("DELETE FROM enrollments");
  const user = await pool.query("SELECT id FROM users LIMIT 1");
  const enrollment = await pool.query(
    `INSERT INTO enrollments(tunnel_id, token_hash, status, platform, expires_at, installed_at, created_by)
     VALUES ($1, md5(random()::text) || md5(random()::text), 'installed', $2, now(), now(), $3) RETURNING id`,
    [tunnelId, platform, user.rows[0].id]
  );
  enrollmentId = enrollment.rows[0].id;
}

const start = (payload: object) => app.inject({ method: "POST", url: `/api/tunnels/${tunnelId}/upgrades`, headers: { cookie }, payload });
const report = (payload: object) => app.inject({ method: "POST", url: "/api/public/upgrades/report", payload });
const detail = async () => (await app.inject({ method: "GET", url: `/api/tunnels/${tunnelId}`, headers: { cookie } })).json().tunnel;
const history = async () => (await app.inject({ method: "GET", url: `/api/tunnels/${tunnelId}/upgrades`, headers: { cookie } })).json().upgrades;
const launchedToken = () => /\/api\/public\/upgrades\/([A-Za-z0-9_-]{30,})\/script/.exec(launchers.at(-1)!)![1]!;

test("shows an agent without a version and an older cloudflared", async () => {
  const { components, cloudflaredVersion } = await detail();
  assert.equal(cloudflaredVersion, "2026.7.2");
  assert.deepEqual(components.commandAgent, { version: null, target: commandAgentVersion("windows"), outdated: true });
  assert.equal(components.cloudflared.version, "2026.7.2");
});

test("upgrades the command agent through a script the machine fetches itself", async () => {
  const started = await start({ component: "command_agent" });
  assert.equal(started.statusCode, 202, started.body);
  assert.match(launchers[0]!, /Register-ScheduledTask -TaskName "CFManUpgrade-/);
  const token = launchedToken();

  const script = await app.inject({ method: "GET", url: `/api/public/upgrades/${token}/script` });
  assert.equal(script.statusCode, 200);
  assert.doesNotMatch(script.body, /[^\x00-\x7f]/, "PowerShell 5.1 would misread anything but ASCII");
  assert.ok(script.body.includes(`$Version = "${commandAgentVersion("windows")}"`));
  assert.match(script.body, /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable/);

  assert.equal((await detail()).hasPendingActivity, true);
  await report({ token, status: "running", step: "install", message: "Replacing the command agent" });
  await report({ token, status: "succeeded", step: "complete", messageBase64: Buffer.from("Đã xong").toString("base64") });
  const after = await detail();
  assert.equal(after.components.commandAgent.outdated, false);
  assert.equal(after.latestUpgrade.status, "succeeded");
  assert.equal(after.hasPendingActivity, false);
  const [upgrade] = await history();
  assert.deepEqual(upgrade.events.map((event: { message: string }) => event.message), ["Replacing the command agent", "Đã xong"]);
  assert.equal((await app.inject({ method: "GET", url: `/api/public/upgrades/${token}/script` })).statusCode, 404, "the link ends with the upgrade");
  assert.equal((await start({ component: "command_agent" })).statusCode, 409, "nothing newer to install");
  assert.equal((await start({ component: "command_agent", force: true })).statusCode, 202);
});

test("resolves the latest cloudflared with its checksum and keeps the version after a rollback", async () => {
  await enroll("linux");
  const started = await start({ component: "cloudflared", version: "latest" });
  assert.equal(started.statusCode, 202, started.body);
  assert.equal(started.json().targetVersion, "2026.12.2");
  assert.equal(started.json().fromVersion, "2026.7.2");
  assert.match(launchers[0]!, /systemd-run --unit="\$LABEL"/);
  const token = launchedToken();
  const script = await app.inject({ method: "GET", url: `/api/public/upgrades/${token}/script` });
  assert.ok(script.body.includes(`linux-amd64) ASSET_URL='https://github.test/cloudflared-linux-amd64'`));
  assert.ok(script.body.includes("cd".repeat(32)));

  const probe = () => app.inject({ method: "POST", url: "/api/public/upgrades/probe", payload: { token } });
  assert.deepEqual((await probe()).json(), { reachable: true });
  agentOnline = false;
  assert.deepEqual((await probe()).json(), { reachable: false });

  await report({ token, status: "rolled_back", step: "rollback", message: "The tunnel did not come back" });
  const after = await detail();
  assert.equal(after.cloudflaredVersion, "2026.7.2");
  assert.equal(after.latestUpgrade.status, "rolled_back");
  assert.equal(after.latestUpgrade.error, "The tunnel did not come back");
  assert.equal((await probe()).statusCode, 404);
});

test("records the new cloudflared version, even when the result arrives after the timeout", async () => {
  await start({ component: "cloudflared", version: "2026.12.2" });
  const token = launchedToken();
  await pool.query("UPDATE tunnel_component_upgrades SET expires_at = now() - interval '1 second'");
  assert.equal((await history())[0].status, "timed_out");
  assert.deepEqual((await report({ token, status: "running", step: "install", message: "late" })).json(), { recorded: false });
  assert.deepEqual((await report({ token, status: "succeeded", step: "complete", message: "done" })).json(), { recorded: true });
  assert.equal((await detail()).cloudflaredVersion, "2026.12.2");
  assert.equal((await history())[0].status, "succeeded");
});

test("refuses upgrades that could not work or would do harm", async () => {
  const unknown = await start({ component: "cloudflared", version: "2020.1.1" });
  assert.equal(unknown.statusCode, 502);
  assert.match(unknown.json().error, /not a published release/);
  assert.equal((await start({ component: "cloudflared", version: "1; reboot" })).statusCode, 400);
  assert.equal((await start({ component: "command_agent", version: "latest" })).statusCode, 400);

  await pool.query("INSERT INTO tunnel_command_executions(tunnel_id, enrollment_id, script, timeout_ms, status, script_type, script_name, script_platform, script_language) VALUES ($1, $2, 'x', 1000, 'running', 'inline', 'x', 'windows', 'powershell')", [tunnelId, enrollmentId]);
  assert.match((await start({ component: "command_agent" })).json().error, /script is still running/);
  await pool.query("DELETE FROM tunnel_command_executions");

  agentOnline = false;
  assert.equal((await start({ component: "command_agent" })).statusCode, 502);
  assert.equal((await history())[0].status, "failed", "an unreachable agent does not block the next try");
  agentOnline = true;
  assert.equal((await start({ component: "command_agent" })).statusCode, 202);
  assert.match((await start({ component: "cloudflared", version: "latest" })).json().error, /Another upgrade/);

  assert.equal((await app.inject({ method: "POST", url: `/api/tunnels/${tunnelId}/upgrades`, payload: { component: "command_agent" } })).statusCode, 401);
});

test("starts upgrades in bulk and reports each machine", async () => {
  const missing = "00000000-0000-4000-8000-000000000000";
  const response = await app.inject({ method: "POST", url: "/api/tunnels/upgrades/bulk", headers: { cookie }, payload: { tunnelIds: [tunnelId, missing, tunnelId], component: "command_agent" } });
  assert.equal(response.statusCode, 202, response.body);
  const body = response.json();
  assert.equal(body.started, 1);
  assert.equal(body.failed, 1);
  assert.equal(body.results.find((item: { tunnelId: string }) => item.tunnelId === missing).error, "Tunnel not found");
  assert.equal(launchers.length, 1);
});

test("an upgrade whose script was never fetched stops blocking the machine", async () => {
  const { expireUnlaunchedUpgrades } = await import("../src/lib/component-upgrades.js");
  assert.equal((await start({ component: "cloudflared", version: "2026.12.2" })).statusCode, 202);
  assert.match((await start({ component: "command_agent" })).json().error, /Another upgrade/);

  await pool.query("UPDATE tunnel_component_upgrades SET created_at = now() - interval '4 minutes'");
  await expireUnlaunchedUpgrades();

  const [abandoned] = await history();
  assert.equal(abandoned.status, "timed_out");
  assert.match(abandoned.error, /never fetched the upgrade script/);
  assert.equal((await start({ component: "command_agent" })).statusCode, 202, "the machine takes a new upgrade");
});

test("an upgrade the machine did fetch keeps its full lifetime", async () => {
  assert.equal((await start({ component: "cloudflared", version: "2026.12.2" })).statusCode, 202);
  const token = launchedToken();
  assert.equal((await app.inject({ method: "GET", url: `/api/public/upgrades/${token}/script` })).statusCode, 200);

  const { expireUnlaunchedUpgrades } = await import("../src/lib/component-upgrades.js");
  await pool.query("UPDATE tunnel_component_upgrades SET created_at = now() - interval '4 minutes'");
  await expireUnlaunchedUpgrades();

  assert.equal((await history())[0].status, "scheduled", "the machine is still working on it");
  assert.deepEqual((await report({ token, status: "succeeded", step: "complete", message: "done" })).json(), { recorded: true });
});
