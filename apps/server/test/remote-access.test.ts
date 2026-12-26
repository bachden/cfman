import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";

// Cloudflare Access as far as cfman uses it: what is stored, and who gets in.
type Policy = { id: string; name: string; include: Array<{ email: { email: string } }>; connection_rules: Record<string, { usernames?: string[] }> };
type Application = { id: string; type: string; domain: string; policies: Array<{ id: string }>; target_criteria?: Array<{ target_attributes: { hostname: string[] } }> };
const policies = new Map<string, Policy>();
const applications = new Map<string, Application>();
const dns = new Map<string, { id: string; name: string }>();
const revoked: string[] = [];
let refuse: RegExp | null = null;
let gatewayReady = true;
let sequence = 0;

const realFetch = globalThis.fetch;
const reply = (result: unknown, status = 200) => new Response(JSON.stringify({ success: status < 400, errors: status < 400 ? [] : [{ code: 1, message: "refused" }], messages: [], result }), { status, headers: { "Content-Type": "application/json" } });

async function cloudflare(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname !== "api.cloudflare.com") return new Response("", { status: gatewayReady ? 302 : 530 });
  const method = init?.method ?? "GET";
  const path = url.pathname.replace(/^\/client\/v4/, "");
  if (refuse?.test(`${method} ${path}`)) return reply(null, 403);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const revoke = /\/access\/apps\/([^/]+)\/revoke_tokens$/.exec(path);
  if (revoke) {
    revoked.push(revoke[1]!);
    return reply(null);
  }
  const match = /\/(?:access\/)?(policies|apps|dns_records)(?:\/([^/]+))?$/.exec(path);
  assert.ok(match, `unexpected request: ${method} ${path}`);
  const store = { policies, apps: applications, dns_records: dns }[match[1] as "policies" | "apps" | "dns_records"] as Map<string, any>;
  const id = match[2];
  if (method === "GET") return reply([...store.values()].filter((item) => !url.searchParams.get("name") || item.name === url.searchParams.get("name")));
  if (id && !store.has(id)) return reply(null, 404);
  if (method === "DELETE") {
    if (match[1] === "policies" && [...applications.values()].some((app) => app.policies.some((policy) => policy.id === id))) return reply(null, 409);
    store.delete(id!);
    return reply(null);
  }
  const saved = { ...body, id: id ?? `${match[1]}-${++sequence}` };
  store.set(saved.id, saved);
  return reply(saved);
}

const admitted = (application: Application | undefined) => (application?.policies ?? []).flatMap(({ id }) => policies.get(id)!.include.map((entry) => entry.email.email)).sort();

let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let sync: () => Promise<void>;
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
const tunnels = { windows: "", linux: "", other: "" };

function call(as: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) {
  return app.inject({ method, url, headers: { host: "localhost", cookie: cookies[as] ?? "" }, ...(payload ? { payload } : {}) });
}

async function grant(name: string, level: string, tunnelIds: string[]) {
  const response = await call("root", "PUT", `/api/users/${ids[name]}/access`, { tunnels: tunnelIds.map((tunnelId) => ({ tunnelId, level })) });
  assert.equal(response.statusCode, 200, response.body);
  await sync();
}

async function signIn(name: string) {
  const { hashToken } = await import("../src/lib/security.js");
  await pool.query("INSERT INTO sessions(user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [ids[name], hashToken(name)]);
  cookies[name] = `cfman_session=${name}`;
}

const pending = async () => (await call("root", "GET", "/api/users")).json().pendingRemoteAccess as Array<{ tunnelId: string; error: string | null }>;
const rdpApp = () => [...applications.values()].find((item) => item.type === "rdp");
const sshApp = () => applications.get("ssh-app");

before(async () => {
  globalThis.fetch = cloudflare as typeof fetch;
  const database = await import("../src/lib/database.js");
  pool = database.pool;
  await database.runMigrations();
  await pool.query("TRUNCATE users, audit_logs, enrollments, tunnels, zones, cloudflare_accounts, sessions RESTART IDENTITY CASCADE");
  await database.seedRootUser();
  ids.root = (await pool.query("SELECT id FROM users")).rows[0].id;
  app = await (await import("../src/app.js")).buildApp();
  const { syncRemoteAccess } = await import("../src/lib/remote-access.js");
  // Twice: a run may have looked just before the change it is asked about.
  sync = async () => { await syncRemoteAccess({ now: true }); await syncRemoteAccess({ now: true }); };
  await signIn("root");

  policies.set("ssh-operators", { id: "ssh-operators", name: "cfman SSH operators", include: [{ email: { email: "ops@example.com" } }], connection_rules: { ssh: { usernames: ["root", "deploy"] } } });
  applications.set("ssh-app", { id: "ssh-app", type: "ssh", domain: "ssh.remote.example", policies: [{ id: "ssh-operators" }] });
  const { encryptSecret } = await import("../src/lib/security.js");
  const account = (await pool.query(
    `INSERT INTO cloudflare_accounts(name, provider_mode, status, cf_account_id, api_token_encrypted, rdp_allowed_emails, ssh_access_policy_id)
     VALUES ('remote-test', 'live', 'active', 'cf-account', $1, ARRAY['ops@example.com'], 'ssh-operators') RETURNING id`, [encryptSecret("token")]
  )).rows[0].id;
  const zone = (await pool.query("INSERT INTO zones(account_id, name, cf_zone_id, rdp_hostname) VALUES ($1, 'remote.example', 'cf-zone', 'rdp.remote.example') RETURNING id", [account])).rows[0].id;
  for (const code of ["windows", "linux", "other"] as const) {
    tunnels[code] = (await pool.query(
      `INSERT INTO tunnels(tenant_code, tunnel_code, display_name, account_id, zone_id, hostname) VALUES ('acme', $1, $1, $2, $3, $1 || '.remote.example') RETURNING id`,
      [code, account, zone]
    )).rows[0].id;
  }
  await pool.query("UPDATE tunnels SET rdp_status = 'ready', rdp_target_id = 'target', rdp_target_hostname = 'tunnel-windows', rdp_url = 'https://rdp.remote.example/rdp/vnet/10.0.0.5/3389' WHERE id = $1", [tunnels.windows]);
  await pool.query("UPDATE tunnels SET ssh_status = 'ready', ssh_access_app_id = 'ssh-app', ssh_username = 'deploy', ssh_url = 'https://ssh.remote.example' WHERE id = $1", [tunnels.linux]);
  const publication = (await pool.query("INSERT INTO tunnel_publications(tunnel_id, suffix, hostname) VALUES ($1, 'ssh', 'ssh.remote.example') RETURNING id", [tunnels.linux])).rows[0].id;
  await pool.query("INSERT INTO tunnel_routes(publication_id, path, service_url) VALUES ($1, '/', 'ssh://localhost:22')", [publication]);

  for (const [name, email] of [["sam", "Sam@Example.com"], ["kim", undefined]] as const) {
    const created = await call("root", "POST", "/api/users", { username: name, password: "a-long-password", role: "staff", ...(email ? { email } : {}) });
    assert.equal(created.statusCode, 201, created.body);
    ids[name] = created.json().id;
    await signIn(name);
  }
});

after(async () => {
  await app?.close();
  await sync?.();
  await pool?.end();
  globalThis.fetch = realFetch;
});

test("an email belongs to one staff member and only an administrator sets it", async () => {
  assert.equal((await call("root", "PUT", `/api/users/${ids.kim}/email`, { email: "SAM@example.com" })).statusCode, 409);
  assert.equal((await call("root", "PUT", `/api/users/${ids.kim}/email`, { email: "nonsense" })).statusCode, 400);
  assert.equal((await call("sam", "PUT", `/api/users/${ids.sam}/email`, { email: "x@example.com" })).statusCode, 403);
  assert.equal((await call("root", "POST", "/api/users", { username: "adm", password: "a-long-password", role: "admin", email: "adm@example.com" })).statusCode, 400);
});

test("Full access, and nothing below it, lets staff in to that tunnel alone", async () => {
  await grant("sam", "operate", [tunnels.windows, tunnels.linux]);
  assert.equal(rdpApp(), undefined);
  assert.deepEqual(admitted(sshApp()), ["ops@example.com"]);

  await grant("sam", "full", [tunnels.windows, tunnels.linux, tunnels.other]);
  assert.deepEqual(await pending(), []);
  assert.deepEqual(admitted(rdpApp()), ["sam@example.com"]);
  assert.deepEqual(rdpApp()!.target_criteria![0]!.target_attributes.hostname, ["tunnel-windows"]);
  assert.deepEqual([...dns.values()].map((record) => record.name), [rdpApp()!.domain]);
  assert.deepEqual(admitted(sshApp()), ["ops@example.com", "sam@example.com"]);
  assert.deepEqual([...policies.values()].find((policy) => policy.name.startsWith("cfman SSH staff"))!.connection_rules.ssh!.usernames, ["deploy"]);

  const seen = async (as: string) => (await call(as, "GET", `/api/tunnels/${tunnels.windows}`)).json().tunnel;
  assert.equal((await seen("sam")).rdpUrl, `https://${rdpApp()!.domain}/rdp/vnet/10.0.0.5/3389`);
  assert.equal((await seen("root")).rdpUrl, "https://rdp.remote.example/rdp/vnet/10.0.0.5/3389");
  await grant("kim", "full", [tunnels.windows]);
  assert.equal((await seen("kim")).rdpUrl, "https://rdp.remote.example/rdp/vnet/10.0.0.5/3389", "without an email the staff address would refuse them");
});

test("provisioning browser SSH again keeps staff in", async () => {
  const { provisionBrowserSsh } = await import("../src/lib/ssh.js");
  await pool.query("UPDATE tunnels SET cf_tunnel_id = 'cf-tunnel', ssh_username = 'admin' WHERE id = $1", [tunnels.linux]);
  assert.deepEqual(await provisionBrowserSsh(tunnels.linux), { ready: true, url: "https://ssh.remote.example" });
  assert.deepEqual(admitted(sshApp()), ["ops@example.com", "sam@example.com"]);
  await sync();
  assert.deepEqual([...policies.values()].find((policy) => policy.name.startsWith("cfman SSH staff"))!.connection_rules.ssh!.usernames, ["admin"]);
});

test("taking access away is retried until Cloudflare has done it", async () => {
  assert.equal((await call("root", "PUT", `/api/users/${ids.kim}/email`, { email: "kim@example.com" })).statusCode, 200);
  await sync();
  assert.deepEqual(admitted(rdpApp()), ["kim@example.com", "sam@example.com"]);

  refuse = /^(PUT|POST|DELETE) .*\/access\//;
  await grant("sam", "view", [tunnels.windows, tunnels.linux]);
  assert.deepEqual((await pending()).map((item) => [item.tunnelId, Boolean(item.error)]).sort(), [[tunnels.windows, true], [tunnels.linux, true]].sort());
  // Giving it back meanwhile leaves nothing to guess about: it is written again.
  await grant("sam", "full", [tunnels.windows]);
  assert.equal((await pending()).length, 2);
  await grant("sam", "view", [tunnels.windows, tunnels.linux]);

  refuse = null;
  revoked.length = 0;
  await sync();
  assert.deepEqual(await pending(), []);
  assert.deepEqual(admitted(rdpApp()), ["kim@example.com"]);
  assert.deepEqual(admitted(sshApp()), ["ops@example.com"]);
  assert.deepEqual([...new Set(revoked)].sort(), [rdpApp()!.id, "ssh-app"].sort(), "open sessions end as well");
});

test("a refused session revocation is recorded but does not hold up the change", async () => {
  refuse = /revoke_tokens$/;
  await grant("sam", "full", [tunnels.linux]);
  await grant("sam", "view", [tunnels.linux]);
  refuse = null;
  assert.deepEqual(await pending(), []);
  const audit = await pool.query("SELECT details FROM audit_logs WHERE action = 'tunnel.staff_remote_access_updated' ORDER BY created_at DESC LIMIT 1");
  assert.deepEqual(audit.rows[0].details, { ssh: { staff: [], sessionsEnded: false } });
});

test("staff are not sent to an address that does not answer yet", async () => {
  await grant("kim", "view", []);
  assert.equal(rdpApp(), undefined);
  assert.equal(dns.size, 0);
  gatewayReady = false;
  // Not over the API, so that the gateway is waited for only once.
  await pool.query("INSERT INTO staff_tunnel_access(user_id, tunnel_id, level) VALUES ($1, $2, 'full')", [ids.kim, tunnels.windows]);
  const { syncRemoteAccess } = await import("../src/lib/remote-access.js");
  await syncRemoteAccess();
  gatewayReady = true;
  const url = async () => (await call("kim", "GET", `/api/tunnels/${tunnels.windows}`)).json().tunnel.rdpUrl as string;
  assert.match((await pending())[0]!.error!, /530/);
  assert.match(await url(), /^https:\/\/rdp\.remote\.example\//);
  await syncRemoteAccess();
  assert.equal((await pending()).length, 1, "a failure is not repeated right away");
  await sync();
  assert.deepEqual(await pending(), []);
  assert.ok((await url()).startsWith(`https://${rdpApp()!.domain}/`));
});

test("deleting a user, promoting them, or deleting the tunnel leaves nobody and nothing behind", async () => {
  await grant("sam", "full", [tunnels.windows, tunnels.linux]);
  await grant("kim", "full", [tunnels.windows, tunnels.linux]);
  assert.equal((await call("root", "DELETE", `/api/users/${ids.kim}`)).statusCode, 200);
  await sync();
  assert.deepEqual(admitted(rdpApp()), ["sam@example.com"]);
  assert.equal((await call("root", "PATCH", `/api/users/${ids.sam}/role`, { role: "admin" })).statusCode, 200);
  await sync();
  assert.equal(rdpApp(), undefined);
  assert.deepEqual([...policies.keys()], ["ssh-operators"]);

  assert.equal((await call("root", "PATCH", `/api/users/${ids.sam}/role`, { role: "staff" })).statusCode, 200);
  assert.equal((await call("root", "PUT", `/api/users/${ids.sam}/email`, { email: "sam@example.com" })).statusCode, 200);
  await grant("sam", "full", [tunnels.windows, tunnels.linux]);
  assert.equal(policies.size, 3);
  await pool.query("UPDATE tunnels SET cf_tunnel_id = null, rdp_target_id = null WHERE id = ANY($1::uuid[])", [[tunnels.windows, tunnels.linux]]);
  for (const [id, name] of [[tunnels.windows, "windows"], [tunnels.linux, "linux"]]) {
    const response = await call("root", "DELETE", `/api/tunnels/${id}`, { confirmName: name, force: true, ignoreCloudflareCleanupErrors: true });
    assert.equal(response.statusCode, 204, response.body);
  }
  await sync();
  assert.deepEqual([...policies.keys()], ["ssh-operators"]);
  assert.equal(applications.size, 0);
  assert.equal(dns.size, 0);
});
