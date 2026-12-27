import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";

const storageRoot = await mkdtemp(join(tmpdir(), "cfman-users-"));
process.env.FILE_STORAGE_DRIVER = "local";
process.env.FILE_STORAGE_LOCAL_PATH = storageRoot;

const host = "localhost";
const PASSWORD = "a-long-password";
let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let seedRootUser: (typeof import("../src/lib/database.js"))["seedRootUser"];
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
let sharedTunnel = "";
let hiddenTunnel = "";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
function call(as: string, method: Method, url: string, payload?: object) {
  return app.inject({ method, url, headers: { host, cookie: cookies[as] ?? "" }, ...(payload ? { payload } : {}) });
}

// Logged in through the database rather than the API, whose login route is
// rate limited.
async function signIn(name: string) {
  const { hashToken } = await import("../src/lib/security.js");
  const token = `${name}-${Math.random()}`;
  await pool.query("INSERT INTO sessions(user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [ids[name], hashToken(token)]);
  cookies[name] = `cfman_session=${token}`;
}

async function addUser(as: string, name: string, role: string) {
  const created = await call(as, "POST", "/api/users", { username: name, password: PASSWORD, role });
  assert.equal(created.statusCode, 201, created.body);
  ids[name] = created.json().id;
  await signIn(name);
}

before(async () => {
  const database = await import("../src/lib/database.js");
  pool = database.pool;
  seedRootUser = database.seedRootUser;
  await database.runMigrations();
  await pool.query("TRUNCATE users, audit_logs, enrollments, tunnels, zones, cloudflare_accounts, sessions RESTART IDENTITY CASCADE");
  await seedRootUser();
  ids.root = (await pool.query("SELECT id FROM users")).rows[0].id;
  const { buildApp } = await import("../src/app.js");
  app = await buildApp();
  await signIn("root");
  const account = await pool.query("INSERT INTO cloudflare_accounts(name, provider_mode, status) VALUES ('users-test', 'mock', 'active') RETURNING id");
  const zone = await pool.query("INSERT INTO zones(account_id, name) VALUES ($1, 'users-test.example') RETURNING id", [account.rows[0].id]);
  const addTunnel = async (tenant: string, code: string) => (await pool.query(
    `INSERT INTO tunnels(tenant_code, tunnel_code, display_name, account_id, zone_id, hostname)
     VALUES ($1, $2, $2, $3, $4, $2 || '.users-test.example') RETURNING id`,
    [tenant, code, account.rows[0].id, zone.rows[0].id]
  )).rows[0].id as string;
  sharedTunnel = await addTunnel("acme", "shared");
  hiddenTunnel = await addTunnel("secret-tenant", "hidden");
});

after(async () => {
  await app?.close();
  await pool?.end();
  await rm(storageRoot, { recursive: true, force: true });
});

test("root starts as the owner and is the only one who can add administrators", async () => {
  assert.equal((await call("root", "GET", "/api/auth/me")).json().user.role, "owner");
  await addUser("root", "alice", "admin");
  await addUser("alice", "sam", "staff");

  assert.equal((await call("alice", "POST", "/api/users", { username: "bob", password: PASSWORD, role: "admin" })).statusCode, 403);
  assert.equal((await call("alice", "PATCH", `/api/users/${ids.sam}/role`, { role: "admin" })).statusCode, 403);
  assert.equal((await call("root", "POST", "/api/users", { username: "bob", password: PASSWORD, role: "owner" })).statusCode, 400);
  assert.equal((await call("root", "POST", "/api/users", { username: "ROOT", password: PASSWORD, role: "staff" })).statusCode, 409);
});

test("an admin manages staff but neither admins nor the owner", async () => {
  await addUser("root", "carol", "admin");
  for (const target of ["carol", "alice", "root"]) {
    assert.equal((await call("alice", "DELETE", `/api/users/${ids[target]}`)).statusCode, 403, target);
    assert.equal((await call("alice", "POST", `/api/users/${ids[target]}/reset-password`, { password: PASSWORD })).statusCode, 403, target);
  }
  assert.equal((await call("root", "DELETE", `/api/users/${ids.root}`)).statusCode, 403, "the owner cannot be deleted");
  assert.equal((await call("alice", "POST", "/api/users/transfer-ownership", { userId: ids.alice, password: PASSWORD })).statusCode, 400);
  assert.equal((await call("alice", "POST", "/api/users/transfer-ownership", { userId: ids.carol, password: PASSWORD })).statusCode, 403);
  assert.equal((await call("alice", "POST", `/api/users/${ids.sam}/reset-password`, { password: PASSWORD })).statusCode, 200);
  assert.equal((await call("sam", "GET", "/api/auth/me")).statusCode, 401, "a reset signs the user out");
  await signIn("sam");
});

test("staff see and use only the tunnels they were given", async () => {
  assert.deepEqual((await call("sam", "GET", "/api/tunnels")).json().tunnels, []);
  assert.equal((await call("sam", "GET", `/api/tunnels/${sharedTunnel}`)).statusCode, 404);

  assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnels: [{ tunnelId: sharedTunnel, level: "full" }] })).statusCode, 200);
  const list = (await call("sam", "GET", "/api/tunnels")).json();
  assert.deepEqual(list.tunnels.map((tunnel: { id: string }) => tunnel.id), [sharedTunnel]);
  assert.equal(list.pagination.total, 1);
  assert.deepEqual((await call("sam", "GET", "/api/tunnels/tenant-codes")).json().tenantCodes, ["acme"]);
  assert.equal((await call("sam", "GET", `/api/tunnels/${sharedTunnel}`)).statusCode, 200);

  const run = { inlineScript: "id", name: "id" };
  assert.equal((await call("sam", "POST", `/api/tunnels/${hiddenTunnel}/commands/execute`, run)).statusCode, 404);
  // 409: past the access check, stopped only because nothing is enrolled.
  assert.equal((await call("sam", "POST", `/api/tunnels/${sharedTunnel}/commands/execute`, run)).statusCode, 409);
  assert.equal((await call("sam", "GET", `/api/tunnels/${hiddenTunnel}/remote-files`)).statusCode, 404);
  assert.equal((await call("sam", "POST", "/api/tunnels/refresh", { tunnelIds: [sharedTunnel, hiddenTunnel] })).statusCode, 404);
});

test("staff cannot add or delete tunnels, nor administer cfman", async () => {
  const denied: Array<[Method, string]> = [
    ["POST", "/api/tunnels"],
    ["DELETE", `/api/tunnels/${sharedTunnel}`],
    ["GET", "/api/users"], ["GET", "/api/accounts"], ["GET", "/api/audit"], ["GET", "/api/dashboard"],
    ["GET", "/api/automation/rules"], ["PATCH", "/api/settings/mcp"], ["PUT", "/api/settings/file-storage"]
  ];
  for (const [method, url] of denied) {
    const response = await call("sam", method, url, method === "GET" ? undefined : {});
    assert.equal(response.statusCode, 403, `${method} ${url}: ${response.body}`);
  }
  const settings = (await call("sam", "GET", "/api/settings")).json().settings;
  assert.deepEqual(Object.keys(settings).sort(), ["branding", "configured", "executionVariables", "fileStorage", "mcp", "publicBaseUrl", "secretVariables"]);
});

test("staff run and see a script only on the tunnels they were given", async () => {
  const definition = { name: "Uptime", platform: "unix", language: "bash", content: "uptime" };
  const created = await call("root", "POST", "/api/scripts", definition);
  assert.equal(created.statusCode, 201, created.body);
  const { id, versionId } = created.json();

  // Nothing is enrolled, so every target is recorded as never run.
  const bulk = (as: string, tunnelIds: string[]) => call(as, "POST", `/api/scripts/${id}/bulk-execute`, { scriptVersionId: versionId, name: `by ${as}`, tunnelIds });
  assert.equal((await bulk("sam", [sharedTunnel, hiddenTunnel])).statusCode, 404);
  assert.equal((await bulk("sam", [sharedTunnel])).statusCode, 202);
  const mixed = await bulk("root", [sharedTunnel, hiddenTunnel]);
  const hidden = await bulk("root", [hiddenTunnel]);
  assert.equal(mixed.json().selectedCount, 2);
  await pool.query(
    `INSERT INTO tunnel_command_executions(tunnel_id, script_version_id, script, timeout_ms, script_type, script_name, status)
     SELECT t.id, $1, 'uptime', 1000, 'managed', 'Uptime', 'succeeded' FROM tunnels t`,
    [versionId]
  );

  type History = { history: Array<{ kind: string; run?: { name: string; selectedCount: number }; execution?: { tunnelId: string } }>; summary: { total: number }; pagination: { total: number } };
  const history = async (as: string, search = "") => (await call(as, "GET", `/api/scripts/${id}/execution-history?search=${search}`)).json() as History;
  const own = await history("sam");
  assert.deepEqual(own.history.map((item) => item.run?.selectedCount ?? item.execution?.tunnelId), [sharedTunnel, 1, 1]);
  assert.equal(own.summary.total, 3);
  assert.equal(own.pagination.total, 3);
  assert.equal((await history("sam", "secret-tenant")).pagination.total, 0, "a search must not reveal a hidden tunnel");
  assert.equal((await history("root", "secret-tenant")).pagination.total, 3);
  assert.equal((await history("root")).summary.total, 6);

  const executions = (await call("sam", "GET", `/api/scripts/${id}/executions`)).json();
  assert.deepEqual(executions.executions.map((item: { tunnelId: string }) => item.tunnelId), [sharedTunnel]);
  const runs = async (as: string) => (await call(as, "GET", `/api/scripts/${id}/bulk-executions`)).json();
  assert.deepEqual((await runs("sam")).runs.map((run: { selectedCount: number }) => run.selectedCount), [1, 1]);
  assert.equal((await runs("sam")).pagination.total, 2);
  assert.equal((await runs("root")).pagination.total, 3);
  const detail = (await call("sam", "GET", `/api/scripts/${id}/bulk-executions/${mixed.json().bulkExecutionId}`)).json();
  assert.deepEqual(detail.executions.map((item: { tunnelId: string }) => item.tunnelId), [sharedTunnel]);
  assert.equal(detail.summary.total, 1);
  assert.equal((await call("sam", "GET", `/api/scripts/${id}/bulk-executions/${hidden.json().bulkExecutionId}`)).statusCode, 404);
  for (const [as, total] of [["sam", 3], ["root", 6]] as const) {
    assert.equal((await call(as, "GET", `/api/scripts/${id}`)).json().script.executionStats.total, total);
    assert.equal((await call(as, "GET", "/api/scripts?search=Uptime")).json().scripts[0].executionStats.total, total);
  }

  const inline = async (tunnelId: string) => (await pool.query(
    `INSERT INTO tunnel_command_executions(tunnel_id, script, timeout_ms, script_type, script_name, script_platform, script_language, status)
     VALUES ($1, 'id', 1000, 'inline', 'Who', 'unix', 'bash', 'succeeded') RETURNING id`,
    [tunnelId]
  )).rows[0].id as string;
  const save = async (tunnelId: string) => call("sam", "POST", `/api/tunnels/${tunnelId}/commands/executions/${await inline(tunnelId)}/save-script`, {});
  assert.equal((await save(sharedTunnel)).statusCode, 201);
  assert.equal((await save(hiddenTunnel)).statusCode, 404);

  assert.equal((await app.inject({ method: "GET", url: "/api/scripts", headers: { host } })).statusCode, 401);
});

test("the level on a tunnel decides how far staff may go on it", async () => {
  const grant = (level: string, more: object[] = []) => call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnels: [{ tunnelId: sharedTunnel, level }, ...more] });
  const { id: scriptId, versionId } = (await call("root", "POST", "/api/scripts", { name: "Levels", platform: "unix", language: "bash", content: "id" })).json();
  const draft = (await call("sam", "POST", `/api/scripts/${scriptId}/versions`, { content: "whoami" })).json().versionId;
  await pool.query("INSERT INTO enrollments(tunnel_id, token_hash, platform, status, expires_at) VALUES ($1, 'level-test', 'unix', 'installed', now())", [sharedTunnel]);
  await pool.query("UPDATE tunnels SET ssh_url = 'https://ssh.example', execution_variables = '{\"SITE\":\"1\"}' WHERE id = $1", [sharedTunnel]);
  const running = async (by: string) => (await pool.query(
    "INSERT INTO tunnel_command_executions(tunnel_id, script, timeout_ms, script_type, script_name, status, requested_by) VALUES ($1, 'id', 1000, 'inline', 'Run', 'running', $2) RETURNING id",
    [sharedTunnel, ids[by]]
  )).rows[0].id as string;
  const own = await running("sam");
  const other = await running("root");
  const base = `/api/tunnels/${sharedTunnel}`;
  // 409 is past every access check: the tunnel has no command agent.
  const expected: Array<[string, Method, string, object | undefined, Record<"view" | "operate" | "full", number>]> = [
    ["read", "GET", base, undefined, { view: 200, operate: 200, full: 200 }],
    ["history", "GET", `${base}/command-executions`, undefined, { view: 200, operate: 200, full: 200 }],
    ["variables", "POST", `${base}/execution-variables/resolve`, {}, { view: 403, operate: 200, full: 200 }],
    ["approved script", "POST", `${base}/commands/execute`, { scriptVersionId: versionId }, { view: 403, operate: 409, full: 409 }],
    ["inline script", "POST", `${base}/commands/execute`, { inlineScript: "id", name: "id" }, { view: 403, operate: 403, full: 409 }],
    ["bulk run", "POST", `/api/scripts/${scriptId}/bulk-execute`, { scriptVersionId: versionId, name: "levels", tunnelIds: [sharedTunnel] }, { view: 403, operate: 202, full: 202 }],
    ["cancel own", "POST", `${base}/command-executions/${own}/cancel`, undefined, { view: 403, operate: 409, full: 409 }],
    ["cancel another's", "POST", `${base}/command-executions/${other}/cancel`, undefined, { view: 403, operate: 403, full: 409 }],
    ["upload", "POST", `${base}/remote-files/uploads`, { folder: "/tmp", name: "a", size: 1 }, { view: 403, operate: 403, full: 409 }],
    ["reconfigure", "PUT", `${base}/connectivity`, {}, { view: 403, operate: 403, full: 400 }],
    ["enrollment history", "GET", `${base}/enrollments`, undefined, { view: 403, operate: 403, full: 200 }],
    ["unenroll", "POST", `${base}/enrollments/${ids.sam}/unenroll`, {}, { view: 403, operate: 403, full: 404 }],
    ["other zones", "GET", `${base}/zones`, undefined, { view: 403, operate: 403, full: 200 }],
    ["enable remote desktop", "POST", `${base}/rdp/enable`, undefined, { view: 403, operate: 403, full: 409 }],
    ["delete preflight", "GET", `${base}/delete-preflight`, undefined, { view: 403, operate: 403, full: 403 }],
    ["delete", "DELETE", base, {}, { view: 403, operate: 403, full: 403 }]
  ];
  for (const level of ["view", "operate", "full"] as const) {
    assert.equal((await grant(level)).statusCode, 200);
    for (const [what, method, url, body, codes] of expected) {
      const response = await call("sam", method, url, body);
      assert.equal(response.statusCode, codes[level], `${what} with ${level}: ${response.body}`);
    }
    const tunnel = (await call("sam", "GET", base)).json().tunnel;
    const listed = (await call("sam", "GET", "/api/tunnels")).json().tunnels[0];
    for (const seen of [tunnel, listed]) {
      assert.equal(seen.accessLevel, level);
      assert.equal(seen.sshUrl, level === "full" ? "https://ssh.example" : null);
      assert.deepEqual(seen.executionVariables, level === "view" ? {} : { SITE: "1" });
    }
    assert.equal("executionVariables" in (await call("sam", "GET", "/api/settings")).json().settings, level !== "view");
    assert.equal((await call("sam", "GET", "/api/tunnels?minAccess=operate")).json().tunnels.length, level === "view" ? 0 : 1);
    assert.equal((await call("sam", "GET", `${base}/command-executions/${other}/logs`)).json().canCancel, level === "full");
    assert.equal((await call("sam", "GET", `${base}/command-executions/${own}/logs`)).json().canCancel, level !== "view");
    // Their own unapproved text is as good as an inline script.
    const tried = await call("sam", "POST", `${base}/commands/execute`, { scriptVersionId: draft });
    assert.match(tried.json().error, level === "view" ? /Operate access/ : level === "operate" ? /not approved/ : /No command agent/);
  }

  // Selecting everything only targets what may be operated.
  await grant("view", [{ tunnelId: hiddenTunnel, level: "operate" }]);
  await pool.query("INSERT INTO enrollments(tunnel_id, token_hash, platform, status, expires_at) VALUES ($1, 'level-test-2', 'unix', 'installed', now())", [hiddenTunnel]);
  const all = await call("sam", "POST", `/api/scripts/${scriptId}/bulk-execute`, { scriptVersionId: versionId, name: "all", selectAll: true });
  assert.equal(all.json().selectedCount, 1, all.body);
  assert.equal((await grant("owner")).statusCode, 400);
  assert.equal((await grant("view", [{ tunnelId: sharedTunnel, level: "full" }])).statusCode, 400);
  const users = (await call("root", "GET", "/api/users")).json().users as Array<{ username: string; tunnels: Array<{ tunnelId: string; level: string }> }>;
  assert.deepEqual(new Set(users.find((user) => user.username === "sam")!.tunnels.map((item) => item.level)), new Set(["view", "operate"]));

  await grant("full");
  await pool.query("DELETE FROM enrollments WHERE token_hash LIKE 'level-test%'");
  await pool.query("DELETE FROM managed_scripts WHERE id = $1", [scriptId]);
});

test("a secret variable reaches a script but not staff", async () => {
  const base = `/api/tunnels/${sharedTunnel}`;
  const secret = "hunter2-hunter2";
  await pool.query("INSERT INTO enrollments(tunnel_id, token_hash, platform, status, expires_at) VALUES ($1, 'secret-test', 'unix', 'installed', now())", [sharedTunnel]);
  assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnels: [{ tunnelId: sharedTunnel, level: "full" }] })).statusCode, 200);
  // A run from before the variable was marked.
  const [older] = (await pool.query(
    `INSERT INTO tunnel_command_executions(tunnel_id, script, timeout_ms, script_type, script_name, status, environment_variables, argument_sources)
     VALUES ($1, 'x', 1000, 'inline', 'Older', 'succeeded', $2, '{"A":{"origin":"custom"},"B":{"origin":"custom"}}') RETURNING id`,
    [sharedTunnel, { A: `pw=${secret}`, B: "plain" }]
  )).rows;
  const saved = await call("root", "PUT", "/api/settings/execution-variables", { variables: { DB_PASS: secret, DB_URL: "db://${DB_PASS}@host", SITE_NAME: "main" }, secrets: ["db_pass"] });
  assert.deepEqual(saved.json().secrets, ["DB_PASS"]);

  const resolve = async (as: string) => (await call(as, "POST", `${base}/execution-variables/resolve`, {})).json();
  const seen = await resolve("sam");
  assert.deepEqual([seen.availableVariables.DB_PASS, seen.availableVariables.DB_URL, seen.availableVariables.SITE_NAME], ["", "", "main"]);
  assert.deepEqual(seen.secrets.sort(), ["DB_PASS", "DB_URL"]);
  assert.equal((await resolve("root")).availableVariables.DB_URL, `db://${secret}@host`);
  for (const url of ["/api/settings", "/api/tunnels", base, `${base}/command-executions`]) {
    const response = await call("sam", "GET", url);
    assert.equal(response.statusCode, 200);
    assert.ok(!response.body.includes(secret), url);
  }
  const history = (await pool.query("SELECT environment_variables FROM tunnel_command_executions WHERE id = $1", [older.id])).rows[0].environment_variables;
  assert.deepEqual(history, { A: "••••••", B: "plain" });

  const definition = { name: "Backup", platform: "unix", language: "bash", content: "backup", arguments: [{ name: "PASS", defaultValue: "$DB_PASS" }, { name: "SITE" }] };
  const { id, versionId } = (await call("root", "POST", "/api/scripts", definition)).json();
  const bulk = (as: string, argumentBindings: object) => call(as, "POST", `/api/scripts/${id}/bulk-execute`, { scriptVersionId: versionId, name: "backup", tunnelIds: [sharedTunnel], argumentBindings });
  for (const binding of [{ type: "variable", variable: "db_pass" }, { type: "variable", variable: "DB_URL" }, { type: "custom", value: "x${DB_PASS}" }]) {
    const refused = await bulk("sam", { SITE: binding });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().error, /secret variable/);
    assert.equal((await bulk("root", { SITE: binding })).statusCode, 202);
  }
  const allowed = await bulk("sam", { SITE: { type: "variable", variable: "SITE_NAME" }, PASS: { type: "custom", value: "$DB_PASS" } });
  assert.equal(allowed.statusCode, 202, allowed.body);
  const recorded = (await pool.query("SELECT environment_variables FROM tunnel_command_executions WHERE bulk_execution_id = $1", [allowed.json().bulkExecutionId])).rows[0].environment_variables;
  assert.equal(recorded.PASS, "••••••");
  assert.equal(recorded.SITE, "main");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM tunnel_command_executions WHERE environment_variables::text LIKE $1", [`%${secret}%`])).rows[0].n, 0);

  // Their own text is not approved, so its defaults are theirs too.
  const { encryptSecret } = await import("../src/lib/security.js");
  await pool.query("INSERT INTO tunnel_command_agents(tunnel_id, token_encrypted) VALUES ($1, $2)", [sharedTunnel, encryptSecret("agent")]);
  await pool.query(
    `WITH p AS (INSERT INTO tunnel_publications(tunnel_id, hostname) VALUES ($1, 'agent.invalid') RETURNING id)
     INSERT INTO tunnel_routes(publication_id, path, service_url, route_kind) SELECT id, '/', 'http://localhost', 'command_agent' FROM p`,
    [sharedTunnel]
  );
  const inline = await call("sam", "POST", `${base}/commands/execute`, { inlineScript: "echo $P", name: "peek", arguments: [{ name: "P", defaultValue: "$DB_PASS" }] });
  assert.match(inline.json().error, /secret variable/);
  const draft = (await call("sam", "POST", `/api/scripts/${id}/versions`, { content: "echo $PASS" , arguments: definition.arguments })).json().versionId;
  assert.match((await call("sam", "POST", `${base}/commands/execute`, { scriptVersionId: draft })).json().error, /secret variable/);

  // A client that does not know about secrets keeps the marks.
  const kept = await call("root", "PUT", "/api/settings/execution-variables", { variables: { DB_PASS: secret } });
  assert.deepEqual(kept.json().secrets, ["DB_PASS"]);
  const tunnelScope = await call("root", "PUT", `${base}/execution-variables`, { variables: { KEY: secret }, secrets: ["KEY", "GONE"] });
  assert.deepEqual(tunnelScope.json().secrets, ["KEY"]);
  assert.deepEqual((await call("sam", "GET", base)).json().tunnel.executionVariables, { KEY: "" });
  await call("root", "PUT", "/api/settings/execution-variables", { variables: {} });
  await call("root", "PUT", `${base}/execution-variables`, { variables: {} });
  await pool.query("DELETE FROM tunnel_command_agents WHERE tunnel_id = $1", [sharedTunnel]);
  await pool.query("DELETE FROM tunnel_publications WHERE tunnel_id = $1", [sharedTunnel]);
  await pool.query("DELETE FROM enrollments WHERE token_hash = 'secret-test'");
  await pool.query("DELETE FROM managed_scripts WHERE id = $1", [id]);
});

test("what staff change in the script library waits for an administrator", async () => {
  const definition = { name: "Cleanup", platform: "unix", language: "bash", content: "echo one" };
  const { id, versionId } = (await call("root", "POST", "/api/scripts", definition)).json();
  const read = async () => (await call("sam", "GET", `/api/scripts/${id}`)).json().script;
  const review = (as: string, path: string, decision: string, note = "") => call(as, "POST", `/api/scripts/${id}/${path}/review`, { decision, note });
  const bulk = (as: string, scriptVersionId: string) => call(as, "POST", `/api/scripts/${id}/bulk-execute`, { scriptVersionId, name: "run", tunnelIds: [sharedTunnel] });
  const { createAutomationContext } = await import("../src/lib/automation/context.js");
  const automationGet = (reference: string) => createAutomationContext({ requestedBy: null, automationRunId: null, deadlineAt: Date.now() + 10_000 }).call("getScript", [reference]);
  const automationSees = async () => (await automationGet("Cleanup")) as { script: { latestVersionId: string | null } };

  const submitted = await call("sam", "POST", `/api/scripts/${id}/versions`, { content: "echo two" });
  assert.equal(submitted.json().reviewStatus, "pending");
  const pendingId = submitted.json().versionId as string;
  assert.equal((await read()).latestVersionId, versionId, "the approved version stays in use");
  assert.equal((await automationSees()).script.latestVersionId, versionId);
  for (const as of ["sam", "root"]) assert.equal((await bulk(as, pendingId)).statusCode, 409, `bulk by ${as}`);

  // The enrollment is checked before the version, so there has to be one.
  await pool.query("INSERT INTO enrollments(tunnel_id, token_hash, platform, status, expires_at) VALUES ($1, 'review-test', 'linux', 'installed', now())", [sharedTunnel]);
  const run = async (as: string) => (await call(as, "POST", `/api/tunnels/${sharedTunnel}/commands/execute`, { scriptVersionId: pendingId })).json().error as string;
  assert.match(await run("root"), /not approved/);
  assert.match(await run("sam"), /No command agent/);
  const { executeScriptOnTunnel } = await import("../src/lib/script-execution.js");
  await assert.rejects(executeScriptOnTunnel({ tunnelId: sharedTunnel, scriptVersionId: pendingId, requestedBy: ids.sam!, requestedVia: "automation" }), /not approved/);
  await pool.query("DELETE FROM enrollments WHERE token_hash = 'review-test'");

  assert.equal((await review("sam", `versions/${pendingId}`, "approve")).statusCode, 403);
  assert.equal((await call("root", "PATCH", "/api/settings/mcp", { enabled: true })).statusCode, 200);
  const token = await issueToken("alice", "reviewer");
  assert.equal((await token.use("POST", `/api/scripts/${id}/versions/${pendingId}/review`, { decision: "approve" })).statusCode, 401, "no token may approve");
  assert.equal((await token.use("GET", "/api/scripts/reviews")).json().reviews.length, 2, "with the inline run saved earlier");
  assert.equal((await call("sam", "GET", "/api/scripts/reviews")).statusCode, 403);
  assert.equal((await review("alice", `versions/${pendingId}`, "reject")).statusCode, 400, "a rejection needs a reason");
  assert.equal((await review("alice", `versions/${pendingId}`, "approve")).statusCode, 200);
  assert.equal((await review("alice", `versions/${pendingId}`, "reject", "late")).statusCode, 409);
  assert.equal((await automationSees()).script.latestVersionId, pendingId);
  assert.equal((await bulk("sam", pendingId)).statusCode, 202);

  const older = (await call("sam", "POST", `/api/scripts/${id}/versions`, { content: "echo three" })).json().versionId;
  assert.equal((await call("alice", "POST", `/api/scripts/${id}/versions`, { content: "echo four" })).json().reviewStatus, "approved");
  assert.equal((await review("alice", `versions/${older}`, "approve")).statusCode, 409, "a newer version is in use");
  assert.equal((await review("alice", `versions/${older}`, "reject", "superseded")).statusCode, 200);
  assert.equal((await read()).versions.find((version: { id: string }) => version.id === older).reviewNote, "superseded");

  // Details: an unchanged save asks for nothing, a second edit replaces the first.
  const patch = (body: object) => call("sam", "PATCH", `/api/scripts/${id}`, body);
  assert.equal((await patch({ name: "Cleanup" })).statusCode, 200);
  const first = await patch({ name: "Wipe" });
  assert.equal(first.statusCode, 202);
  const second = await patch({ name: "Tidy" });
  assert.equal((await review("alice", `requests/${first.json().requestId}`, "approve")).statusCode, 409);
  assert.equal((await read()).name, "Cleanup");
  assert.equal((await review("alice", `requests/${second.json().requestId}`, "approve")).statusCode, 200);
  assert.equal((await read()).name, "Tidy");

  const history = async () => Number((await pool.query("SELECT count(*) FROM tunnel_command_executions WHERE script_name = 'Cleanup'")).rows[0].count);
  const before = await history();
  assert.ok(before > 0);
  const archive = await call("sam", "DELETE", `/api/scripts/${id}`);
  assert.equal(archive.statusCode, 202);
  assert.equal((await read()).archivedAt, null);
  assert.equal((await review("alice", `requests/${archive.json().requestId}`, "approve")).statusCode, 200);
  assert.notEqual((await read()).archivedAt, null);
  assert.equal(await history(), before);
  await assert.rejects(async () => automationGet(id), /No script matches/);
  assert.equal((await bulk("root", pendingId)).statusCode, 409);
  assert.equal((await call("root", "POST", `/api/scripts/${id}/versions`, { content: "echo five" })).statusCode, 409);

  // The name is free again, until the archived script wants it back.
  const own = await call("sam", "POST", "/api/scripts", { ...definition, name: "Tidy" });
  assert.equal(own.statusCode, 201, own.body);
  assert.equal((await call("sam", "GET", "/api/scripts?name=Tidy")).json().scripts[0].latestVersionId, null);
  assert.equal((await call("sam", "POST", `/api/scripts/${id}/restore`)).statusCode, 403);
  assert.equal((await call("alice", "POST", `/api/scripts/${id}/restore`)).statusCode, 409);
  // Nothing in it was approved, so its author needs nobody to change or drop it.
  assert.equal((await call("sam", "PATCH", `/api/scripts/${own.json().id}`, { description: "mine" })).statusCode, 200);
  assert.equal((await call("sam", "DELETE", `/api/scripts/${own.json().id}`)).statusCode, 200);
  assert.equal((await call("alice", "POST", `/api/scripts/${id}/restore`)).statusCode, 200);
  assert.equal((await read()).archivedAt, null);
});

test("a pending change is announced, and whoever asked can take it back", async (t) => {
  const { encryptChannelSecrets } = await import("../src/lib/notifications.js");
  const channel = (await pool.query(
    "INSERT INTO notification_channels(key, name, type, config, secrets) VALUES ('ops', 'Ops', 'telegram', $1, $2) RETURNING id",
    [{ chatId: "1", parseMode: "markdown", disableNotification: false }, encryptChannelSecrets({ botToken: "0000000000:test" })]
  )).rows[0].id;
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body).text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });
  const settled = async (count: number) => {
    for (let tries = 0; sent.length < count && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.length, count, sent.join("\n"));
  };
  assert.equal((await call("sam", "PUT", "/api/settings/review-channel", { channelId: channel })).statusCode, 403);
  assert.equal((await call("root", "PUT", "/api/settings/review-channel", { channelId: channel })).statusCode, 200);
  assert.equal((await call("root", "GET", "/api/settings")).json().settings.reviewChannelId, channel);

  const { id } = (await call("root", "POST", "/api/scripts", { name: "Disk-check", platform: "unix", language: "bash", content: "df" })).json();
  const version = (await call("sam", "POST", `/api/scripts/${id}/versions`, { content: "df -h" })).json().versionId;
  await settled(1);
  assert.match(sent[0]!, /^sam asks to add version 2 to "Disk\\-check"/);
  const archive = (await call("sam", "DELETE", `/api/scripts/${id}`)).json().requestId;
  await call("sam", "DELETE", `/api/scripts/${id}`);
  const update = (await call("sam", "PATCH", `/api/scripts/${id}`, { description: "x" })).json().requestId;
  await settled(3);

  assert.equal((await call("root", "POST", `/api/scripts/${id}/versions/${version}/withdraw`)).statusCode, 403);
  for (const path of [`versions/${version}`, `requests/${archive}`, `requests/${update}`]) {
    assert.equal((await call("sam", "POST", `/api/scripts/${id}/${path}/withdraw`)).statusCode, 200, path);
    assert.equal((await call("sam", "POST", `/api/scripts/${id}/${path}/withdraw`)).statusCode, 409, path);
    assert.equal((await call("root", "POST", `/api/scripts/${id}/${path}/review`, { decision: "approve" })).statusCode, 409, path);
  }
  assert.ok(!(await call("root", "GET", "/api/scripts/reviews")).json().reviews.some((item: { scriptId: string }) => item.scriptId === id));
  assert.deepEqual((await call("sam", "GET", `/api/scripts/${id}`)).json().script.requests, []);
  assert.equal((await call("sam", "POST", `/api/scripts/${id}/versions`, { content: "df -i" })).json().version, 3);
  await settled(4);
  await call("root", "PUT", "/api/settings/review-channel", { channelId: null });
  await pool.query("DELETE FROM managed_scripts WHERE id = $1", [id]);
});

test("staff read the whole file store and change only the folders they were given", async () => {
  const permissions = (folders: string[]) => call("alice", "PUT", `/api/users/${ids.sam}/permissions`, { maintain: false, viewAutomation: false, folders });
  assert.equal((await call("root", "POST", "/api/files/data", { path: "team/reports/page.html", content: "<script></script>" })).statusCode, 201);
  assert.deepEqual((await call("sam", "GET", "/api/files?path=team/reports")).json().entries.map((entry: { path: string }) => entry.path), ["team/reports/page.html"]);
  const page = await call("sam", "GET", "/api/files/content?path=team/reports/page.html");
  assert.equal(page.headers["content-security-policy"], "sandbox", "a stored page must not run with the viewer's session");

  const write = (path: string) => call("sam", "POST", "/api/files/data", { path, content: "x" });
  const put = (path: string) => app.inject({ method: "PUT", url: `/api/files/content?path=${path}`, headers: { host, cookie: cookies.sam ?? "", "content-type": "text/plain" }, payload: "x" });
  const move = (from: string, to: string) => call("sam", "POST", "/api/files/move", { from, to });
  assert.equal((await write("staff/sam/a.txt")).statusCode, 201);
  assert.equal((await put("staff/sam/b.txt")).statusCode, 201);
  for (const refused of [
    await write("team/reports/page.html"), await put("team/x.txt"), await write("staff/samuel/x.txt"), await write("staff/sam/../../team/x.txt"),
    await call("sam", "POST", "/api/files/folders", { path: "other" }), await call("sam", "POST", "/api/files/upload-urls", { folder: "team" }),
    await call("sam", "DELETE", "/api/files?path=team&recursive=true"), await move("team/reports", "staff/sam/reports"), await move("staff/sam/a.txt", "team/a.txt"),
    await call("sam", "DELETE", "/api/files?path=staff/sam&recursive=true"), await call("sam", "PUT", `/api/users/${ids.sam}/permissions`, { maintain: true, viewAutomation: true, folders: [""] })
  ]) assert.ok([400, 403].includes(refused.statusCode), refused.body);

  assert.equal((await permissions(["/team/reports/"])).statusCode, 200);
  assert.deepEqual((await call("sam", "GET", "/api/auth/me")).json().user.permissions, { maintain: false, viewAutomation: false, folders: ["staff/sam", "team/reports"] });
  assert.equal((await call("sam", "GET", "/api/files?path=team")).json().writable, false);
  assert.equal((await call("sam", "GET", "/api/files?path=team/reports")).json().writable, true);
  assert.equal((await move("staff/sam/a.txt", "team/reports/a.txt")).statusCode, 200);
  assert.equal((await call("sam", "DELETE", "/api/files?path=team/reports&recursive=true")).statusCode, 403, "the given folder itself stays");
  const upload = (await call("sam", "POST", "/api/files/upload-urls", { folder: "team/reports" })).json().uploadUrl as string;
  const send = (name: string) => app.inject({ method: "PUT", url: `${new URL(upload).pathname}${name}`, headers: { host }, payload: "x" });
  assert.equal((await send("one.txt")).statusCode, 201);
  assert.equal((await permissions([])).statusCode, 200);
  assert.equal((await send("two.txt")).statusCode, 403, "an upload URL ends with the folder it was made for");

  assert.equal((await permissions([""])).statusCode, 200);
  assert.equal((await move("team/reports", "team/archive")).statusCode, 200);
  assert.equal((await call("sam", "DELETE", "/api/files?path=team&recursive=true")).statusCode, 200);
  await permissions([]);
  assert.equal((await app.inject({ method: "GET", url: "/api/files", headers: { host } })).statusCode, 401);
});

test("Full access is everything on that tunnel but deleting it", async () => {
  const base = `/api/tunnels/${sharedTunnel}`;
  assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnels: [{ tunnelId: sharedTunnel, level: "full" }] })).statusCode, 200);
  const account = (await pool.query("SELECT account_id, zone_id FROM tunnels WHERE id = $1", [sharedTunnel])).rows[0];
  const addZone = async (accountId: string, name: string) => (await pool.query("INSERT INTO zones(account_id, name) VALUES ($1, $2) RETURNING id", [accountId, name])).rows[0].id as string;
  const sibling = await addZone(account.account_id, "sibling.example");
  const elsewhere = (await pool.query("INSERT INTO cloudflare_accounts(name, provider_mode, status) VALUES ('elsewhere', 'mock', 'active') RETURNING id")).rows[0].id as string;
  const foreign = await addZone(elsewhere, "foreign.example");

  // As after an unenrollment, which is when the zone can change.
  await pool.query("DELETE FROM enrollments WHERE tunnel_id = $1", [sharedTunnel]);
  await pool.query("UPDATE tunnels SET cf_tunnel_id = null WHERE id = $1", [sharedTunnel]);
  const connectivity = { publications: [{ suffix: "", routes: [{ path: "/", serviceUrl: "http://localhost:8080" }] }] };
  assert.equal((await call("sam", "PUT", `${base}/connectivity`, connectivity)).statusCode, 200);
  assert.equal((await call("sam", "PUT", `/api/tunnels/${hiddenTunnel}/connectivity`, connectivity)).statusCode, 404);
  const route = (await call("sam", "GET", base)).json().tunnel.publications[0].routes[0];
  assert.equal((await call("sam", "PATCH", `${base}/routes/${route.id}/waf`, { enabled: true, allowedIps: ["203.0.113.7"] })).statusCode, 200);

  const zones = (await call("sam", "GET", `${base}/zones`)).json().zones as Array<{ id: string }>;
  assert.deepEqual(zones.map((zone) => zone.id), [sibling]);
  assert.ok((await call("alice", "GET", `${base}/zones`)).json().zones.some((zone: { id: string }) => zone.id === foreign));
  assert.equal((await call("sam", "PATCH", `${base}/zone`, { zoneId: foreign })).statusCode, 403);
  assert.equal((await call("sam", "PATCH", `${base}/zone`, { zoneId: sibling })).statusCode, 200);
  assert.equal((await call("alice", "PATCH", `${base}/zone`, { zoneId: account.zone_id })).statusCode, 200);

  const issued = await call("sam", "POST", `${base}/enrollments`, {});
  assert.equal(issued.statusCode, 201, issued.body);
  const enrollment = `${base}/enrollments/${issued.json().id}`;
  assert.match((await call("sam", "GET", `${enrollment}/install-script`)).json().shell, /install\.sh$/);
  await pool.query("UPDATE enrollments SET status = 'installed', platform = 'linux', installed_at = now(), claimed_at = now() WHERE id = $1", [issued.json().id]);
  assert.equal((await call("sam", "PUT", `/api/tunnels/${hiddenTunnel}/enrollments/${issued.json().id}/execution-variables`, { variables: {} })).statusCode, 404);
  const unenroll = await call("sam", "POST", `${enrollment}/unenroll`, {});
  assert.equal(unenroll.statusCode, 200, unenroll.body);
  assert.match(unenroll.json().urls.shell, /unenroll\.sh/);

  // Secrets stay secret, and survive being saved by someone who cannot see them.
  for (const [url, table, id] of [[base, "tunnels", sharedTunnel], [enrollment, "enrollments", issued.json().id]] as const) {
    const save = async (as: string, body: object) => {
      const response = await call(as, "PUT", `${url}/execution-variables`, body);
      assert.equal(response.statusCode, 200, response.body);
      assert.ok(as === "alice" || !response.body.includes("hunter2"), "the answer does not show it either");
      return (await pool.query(`SELECT execution_variables AS variables, secret_variables AS secrets FROM ${table} WHERE id = $1`, [id])).rows[0];
    };
    await save("alice", { variables: { DB_PASS: "hunter2-long", PORT: "1" }, secrets: ["DB_PASS"] });
    assert.ok(!(await call("sam", "GET", `${base}/enrollments`)).body.includes("hunter2"));
    assert.ok(!(await call("sam", "GET", base)).body.includes("hunter2"));
    assert.deepEqual(await save("sam", { variables: { DB_PASS: "", PORT: "2" }, secrets: [] }), { variables: { DB_PASS: "hunter2-long", PORT: "2" }, secrets: ["DB_PASS"] });
    await save("sam", { variables: { DB_PASS: "", COPY: "$DB_PASS" } });
    assert.ok(!(await call("sam", "POST", `${base}/execution-variables/resolve`, {})).body.includes("hunter2"), "nor through another variable");
    assert.deepEqual(await save("sam", { variables: { DB_PASS: "new" }, secrets: [] }), { variables: { DB_PASS: "new" }, secrets: ["DB_PASS"] });
    await save("alice", { variables: {}, secrets: [] });
  }
  assert.equal((await call("sam", "DELETE", base, { confirmName: "shared", force: true })).statusCode, 403);
  assert.equal((await pool.query("SELECT 1 FROM tunnels WHERE id = $1", [sharedTunnel])).rowCount, 1);
});

test("maintenance and automation are opened to staff one at a time", async () => {
  const base = `/api/tunnels/${sharedTunnel}`;
  const set = async (maintain: boolean, viewAutomation: boolean, level: string) => {
    assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/permissions`, { maintain, viewAutomation, folders: [] })).statusCode, 200);
    assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnels: [{ tunnelId: sharedTunnel, level }] })).statusCode, 200);
  };
  const maintenance: Array<[Method, string, object | undefined, number]> = [
    ["GET", `${base}/upgrades`, undefined, 200], ["POST", `${base}/upgrades`, { component: "command_agent" }, 409], ["POST", `${base}/diagnose`, undefined, 404],
    ["POST", `${base}/rdp/retry`, undefined, 409], ["POST", "/api/tunnels/upgrades/bulk", { component: "command_agent", tunnelIds: [sharedTunnel] }, 202]
  ];
  await pool.query("DELETE FROM enrollments WHERE tunnel_id = $1", [sharedTunnel]);
  for (const [maintain, level, allowed] of [[false, "operate", false], [true, "view", false], [true, "operate", true], [false, "full", true]] as const) {
    await set(maintain, false, level);
    for (const [method, url, body, code] of maintenance) {
      const response = await call("sam", method, url, body);
      assert.equal(response.statusCode, allowed ? code : 403, `${method} ${url} at ${level}: ${response.body}`);
    }
  }
  assert.equal((await call("sam", "POST", "/api/tunnels/upgrades/bulk", { component: "command_agent", tunnelIds: [sharedTunnel, hiddenTunnel] })).statusCode, 404);
  assert.equal((await call("sam", "POST", `/api/tunnels/${hiddenTunnel}/diagnose`)).statusCode, 404);
  assert.equal((await call("sam", "GET", "/api/automation/rules")).statusCode, 403);
  await set(false, true, "view");
  assert.equal((await call("sam", "GET", "/api/automation/rules")).statusCode, 200);
  for (const [method, url] of [["POST", "/api/automation/rules"], ["PATCH", `/api/automation/rules/${ids.sam}`], ["POST", `/api/automation/rules/${ids.sam}/run`], ["GET", "/api/notifications/channels"]] as Array<[Method, string]>) {
    assert.equal((await call("sam", method, url, method === "GET" ? undefined : {})).statusCode, 403, url);
  }
  await set(false, false, "view");
});

const bearer = (token: string) => (method: Method, url: string, payload?: object) =>
  app.inject({ method, url, headers: { host, authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });

async function issueToken(as: string, name: string, expiresAt?: string) {
  const issued = await call(as, "POST", "/api/mcp-tokens", { name, ...(expiresAt ? { expiresAt } : {}) });
  assert.equal(issued.statusCode, 201, issued.body);
  return { id: issued.json().mcpToken.id as string, use: bearer(issued.json().token) };
}

test("an MCP token has the rights of its user and follows their role", async () => {
  await call("root", "PATCH", "/api/settings/mcp", { enabled: true });
  const staff = await issueToken("sam", "laptop");
  const tunnels = await staff.use("GET", "/api/tunnels");
  assert.deepEqual(tunnels.json().tunnels.map((tunnel: { id: string }) => tunnel.id), [sharedTunnel]);
  assert.equal((await staff.use("GET", `/api/tunnels/${hiddenTunnel}`)).statusCode, 404);
  assert.equal((await staff.use("GET", "/api/accounts")).statusCode, 403);
  assert.equal((await staff.use("PATCH", "/api/settings/mcp", { enabled: false })).statusCode, 401);

  const admin = await issueToken("carol", "laptop");
  assert.equal((await admin.use("GET", "/api/accounts")).statusCode, 200);
  assert.equal((await admin.use("GET", "/api/users")).statusCode, 401, "no token may manage users");
  assert.equal((await call("root", "PATCH", `/api/users/${ids.carol}/role`, { role: "staff" })).statusCode, 200);
  assert.equal((await admin.use("GET", "/api/accounts")).statusCode, 403);
  assert.deepEqual((await admin.use("GET", "/api/tunnels")).json().tunnels, []);

  assert.equal((await call("root", "DELETE", `/api/users/${ids.carol}`)).statusCode, 200);
  assert.equal((await admin.use("GET", "/api/tunnels")).statusCode, 401);
  assert.equal((await call("carol", "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await staff.use("GET", "/api/tunnels")).statusCode, 200);
  const audit = (await call("root", "GET", "/api/audit")).json().entries;
  assert.equal(audit.find((entry: { action: string; username: string }) => entry.action === "mcp_token.created" && entry.username === "carol")?.username, "carol");
});

test("users manage only their own MCP tokens, from a browser", async () => {
  const own = await issueToken("sam", "short", new Date(Date.now() + 60_000).toISOString());
  assert.equal((await own.use("GET", "/api/mcp-tokens")).statusCode, 401);
  assert.equal((await own.use("POST", "/api/mcp-tokens", { name: "minted" })).statusCode, 401);
  assert.equal((await call("sam", "POST", "/api/mcp-tokens", { name: "SHORT" })).statusCode, 409);
  assert.equal((await call("sam", "POST", "/api/mcp-tokens", { name: "past", expiresAt: "2020-01-01T00:00:00Z" })).statusCode, 400);
  assert.equal((await call("sam", "POST", "/api/mcp-tokens", { name: "local", expiresAt: "2099-01-01T00:00" })).statusCode, 400, "an expiry needs a timezone");

  const listed = await call("sam", "GET", "/api/mcp-tokens");
  assert.deepEqual(listed.json().tokens.map((token: { name: string }) => token.name), ["short", "laptop"]);
  assert.equal(listed.body.includes("token_hash") || listed.body.includes("tokenHash"), false);
  assert.deepEqual((await call("root", "GET", "/api/mcp-tokens")).json().tokens, []);
  assert.equal((await call("root", "DELETE", `/api/mcp-tokens/${own.id}`)).statusCode, 404);

  assert.equal((await own.use("GET", "/api/tunnels")).statusCode, 200);
  await pool.query("UPDATE mcp_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [own.id]);
  assert.equal((await own.use("GET", "/api/tunnels")).statusCode, 401);

  const beforeReset = await issueToken("sam", "before reset");
  assert.equal((await call("root", "POST", `/api/users/${ids.sam}/reset-password`, { password: PASSWORD })).statusCode, 200);
  assert.equal((await beforeReset.use("GET", "/api/tunnels")).statusCode, 401);
  await signIn("sam");
});

test("transferring ownership needs the password and leaves the old owner an admin", async () => {
  const transfer = (password: string) => call("root", "POST", "/api/users/transfer-ownership", { userId: ids.sam, password });
  assert.equal((await transfer("wrong-password")).statusCode, 400);
  assert.equal((await transfer("12345678")).statusCode, 200);
  assert.equal((await call("root", "GET", "/api/auth/me")).json().user.role, "admin");
  assert.equal((await call("sam", "GET", "/api/auth/me")).json().user.role, "owner");
  assert.equal((await pool.query("SELECT 1 FROM staff_tunnel_access")).rowCount, 0);
  assert.equal((await transfer("12345678")).statusCode, 403);

  assert.equal((await call("sam", "DELETE", `/api/users/${ids.root}`)).statusCode, 200);
  await seedRootUser();
  assert.deepEqual((await pool.query("SELECT username FROM users WHERE username = 'root'")).rows, [], "a deleted root does not come back");
});
