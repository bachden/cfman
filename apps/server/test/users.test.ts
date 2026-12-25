import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";

const storageRoot = await mkdtemp(join(tmpdir(), "cfman-users-"));
process.env.DATABASE_SCHEMA = "test_users";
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

  assert.equal((await call("alice", "PUT", `/api/users/${ids.sam}/access`, { tunnelIds: [sharedTunnel] })).statusCode, 200);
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

test("staff cannot add, remove, enroll, or reconfigure even a tunnel they were given", async () => {
  const denied: Array<[Method, string]> = [
    ["POST", "/api/tunnels"],
    ["DELETE", `/api/tunnels/${sharedTunnel}`],
    ["POST", `/api/tunnels/${sharedTunnel}/enrollments`],
    ["PUT", `/api/tunnels/${sharedTunnel}/connectivity`],
    ["PUT", `/api/tunnels/${sharedTunnel}/execution-variables`],
    ["POST", `/api/tunnels/${sharedTunnel}/upgrades`],
    ["GET", "/api/users"], ["GET", "/api/accounts"], ["GET", "/api/audit"], ["GET", "/api/dashboard"],
    ["GET", "/api/automation/rules"], ["POST", "/api/scripts"], ["PATCH", "/api/settings/mcp"], ["POST", "/api/settings/mcp/rotate"], ["PUT", "/api/settings/file-storage"]
  ];
  for (const [method, url] of denied) {
    const response = await call("sam", method, url, method === "GET" ? undefined : {});
    assert.equal(response.statusCode, 403, `${method} ${url}: ${response.body}`);
  }
  const settings = (await call("sam", "GET", "/api/settings")).json().settings;
  assert.deepEqual(Object.keys(settings).sort(), ["branding", "configured", "fileStorage", "publicBaseUrl"]);
});

test("the file store is open to staff like to anyone else", async () => {
  assert.equal((await call("sam", "POST", "/api/files/folders", { path: "team/reports" })).statusCode, 201);
  assert.equal((await call("root", "POST", "/api/files/data", { path: "team/reports/page.html", content: "<script></script>" })).statusCode, 201);
  assert.deepEqual((await call("sam", "GET", "/api/files?path=team/reports")).json().entries.map((entry: { path: string }) => entry.path), ["team/reports/page.html"]);
  const page = await call("sam", "GET", "/api/files/content?path=team/reports/page.html");
  assert.equal(page.headers["content-security-policy"], "sandbox", "a stored page must not run with the viewer's session");
  assert.equal((await call("sam", "POST", "/api/files/move", { from: "team/reports", to: "team/archive" })).statusCode, 200);
  assert.equal((await call("sam", "DELETE", "/api/files?path=team&recursive=true")).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/files", headers: { host } })).statusCode, 401);
});

test("the MCP token works for tools but cannot manage users, and dies with its admin", async () => {
  const enabled = await call("carol", "PATCH", "/api/settings/mcp", { enabled: true });
  const headers = { host, authorization: `Bearer ${enabled.json().token}` };
  assert.equal((await app.inject({ method: "GET", url: "/api/tunnels", headers })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/users", headers })).statusCode, 401);

  assert.equal((await call("root", "DELETE", `/api/users/${ids.carol}`)).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/tunnels", headers })).statusCode, 401);
  assert.equal((await call("carol", "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await call("root", "GET", "/api/settings")).json().settings.mcp.enabled, false);
  const audit = (await call("root", "GET", "/api/audit")).json().entries;
  assert.equal(audit.find((entry: { action: string }) => entry.action === "settings.mcp_access_updated" || entry.action.includes("mcp"))?.username, "carol");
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
