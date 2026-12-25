import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";

// A schema of its own: node:test runs the test files concurrently.
process.env.DATABASE_SCHEMA = "test_remote_files";

// The machine is real here: the script cfman would hand to the command agent
// is run by /bin/sh, and talks to cfman over HTTP like an enrolled one.
const storage = await mkdtemp(join(tmpdir(), "cfman-remote-storage-"));
process.env.FILE_STORAGE_DRIVER = "local";
process.env.FILE_STORAGE_LOCAL_PATH = storage;
const machine = await realpath(await mkdtemp(join(tmpdir(), "cfman-machine-")));
const AGENT_HOST = "agent.remote-files-test.example";
const realFetch = globalThis.fetch;
let agentOnline = true;

let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let origin = "";
let cookie = "";
let tunnelId = "";

before(async () => {
  const database = await import("../src/lib/database.js");
  pool = database.pool;
  await database.runMigrations();
  await database.seedRootUser();
  await pool.query("TRUNCATE mcp_tokens, audit_logs, enrollments, tunnels, zones, cloudflare_accounts, sessions RESTART IDENTITY CASCADE");
  const { buildApp } = await import("../src/app.js");
  app = await buildApp();
  await app.listen({ host: "127.0.0.1", port: 0 });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { setPublicBaseUrl } = await import("../src/lib/app-settings.js");
  const user = await pool.query("SELECT id FROM users WHERE username = 'root'");
  await setPublicBaseUrl(origin, user.rows[0].id);

  const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: { host: "localhost" }, payload: { username: "root", password: "12345678" } });
  cookie = login.headers["set-cookie"]!.toString().split(";")[0]!;
  const account = await pool.query("INSERT INTO cloudflare_accounts(name, provider_mode, status) VALUES ('remote-files', 'mock', 'active') RETURNING id");
  const zone = await pool.query("INSERT INTO zones(account_id, name) VALUES ($1, 'remote-files-test.example') RETURNING id", [account.rows[0].id]);
  const tunnel = await pool.query(
    `INSERT INTO tunnels(tenant_code, tunnel_code, display_name, account_id, zone_id, hostname)
     VALUES ('t', 'remote', 'Remote', $1, $2, $3) RETURNING id`,
    [account.rows[0].id, zone.rows[0].id, AGENT_HOST]
  );
  tunnelId = tunnel.rows[0].id;
  const publication = await pool.query("INSERT INTO tunnel_publications(tunnel_id, hostname) VALUES ($1, $2) RETURNING id", [tunnelId, AGENT_HOST]);
  await pool.query(
    "INSERT INTO tunnel_routes(publication_id, path, service_url, route_kind) VALUES ($1, '/agent', 'http://127.0.0.1:47831', 'command_agent')",
    [publication.rows[0].id]
  );
  await pool.query(
    "INSERT INTO enrollments(tunnel_id, token_hash, expires_at, status, platform, installed_at) VALUES ($1, 'x', now() + interval '1 day', 'installed', 'linux', now())",
    [tunnelId]
  );
  const { ensureCommandAgentToken } = await import("../src/lib/command-agent.js");
  await ensureCommandAgentToken(pool, tunnelId);

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : input).hostname !== AGENT_HOST) return realFetch(input, init);
    if (!agentOnline) return Response.json({ error: "Agent is offline" }, { status: 530 });
    const { script } = JSON.parse(String(init!.body)) as { script: string };
    spawn("/bin/sh", ["-c", script], { stdio: "ignore" });
    return Response.json({ scheduled: true }, { status: 202 });
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await app?.close();
  await pool?.end();
  await rm(machine, { recursive: true, force: true });
  await rm(storage, { recursive: true, force: true });
});

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await realFetch(origin + path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
}
const put = async (path: string, offset: number, body: Uint8Array): Promise<{ status: number; body: any }> => {
  const response = await realFetch(`${origin}${path}/content?offset=${offset}`, { method: "PUT", headers: { "content-type": "application/json" }, body: body as BodyInit });
  return { status: response.status, body: await response.json() };
};
const upload = (input: Record<string, unknown>) => call("POST", `/api/tunnels/${tunnelId}/remote-files/uploads`, input);
const download = (path: string) => call("POST", `/api/tunnels/${tunnelId}/remote-files/downloads`, { path });
async function eventually<T>(read: () => Promise<T | undefined | false>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for the expected state");
}

test("~ is the home folder of the user the agent runs as", async () => {
  const listing = await call("GET", `/api/tunnels/${tunnelId}/remote-files?path=~`);
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  assert.equal(listing.body.path, userInfo().homedir);
  assert.equal((await call("GET", `/api/tunnels/${tunnelId}/remote-files`)).body.path, "/");
});

test("a folder on the machine is listed, and needs a signed-in operator", async () => {
  const folder = join(machine, "listing");
  await mkdir(join(folder, "sub"), { recursive: true });
  await writeFile(join(folder, "báo cáo 'q1'.txt"), "hello");
  await writeFile(join(folder, ".env"), "");
  await chmod(join(folder, "báo cáo 'q1'.txt"), 0o640);
  await chmod(join(folder, "sub"), 0o755);
  const listing = await call("GET", `/api/tunnels/${tunnelId}/remote-files?path=${encodeURIComponent(folder)}`);
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  assert.equal(listing.body.path, folder);
  assert.equal(listing.body.parent, machine);
  assert.equal(listing.body.separator, "/");
  const file = listing.body.entries.find((entry: { kind: string; hidden: boolean }) => entry.kind === "file" && !entry.hidden);
  assert.deepEqual(listing.body.entries.filter((entry: { hidden: boolean }) => entry.hidden).map((entry: { name: string }) => entry.name), [".env"]);
  assert.equal(file.name.normalize("NFC"), "báo cáo 'q1'.txt");
  assert.equal(file.size, 5);
  assert.equal(file.mode, "-rw-r-----");
  assert.equal(listing.body.entries.find((entry: { name: string }) => entry.name === "sub").mode, "drwxr-xr-x");
  assert.ok(Math.abs(Date.parse(file.modifiedAt) - Date.now()) < 60_000);
  assert.ok(listing.body.entries.some((entry: { name: string; kind: string }) => entry.name === "sub" && entry.kind === "folder"));

  const missing = await call("GET", `/api/tunnels/${tunnelId}/remote-files?path=${encodeURIComponent(join(machine, "nope"))}`);
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /No such file/);
  assert.equal((await realFetch(`${origin}/api/tunnels/${tunnelId}/remote-files`)).status, 401);
  // Internal programs are not executions.
  assert.equal((await pool.query("SELECT 1 FROM tunnel_command_executions")).rowCount, 0);
});

test("a path is never interpreted as code", async () => {
  const name = "$(touch pwned)`touch pwned`'\"; CFMAN_PROGRAM";
  await writeFile(join(machine, name), "safe");
  const prepared = await download(join(machine, name));
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  assert.equal(await (await realFetch(origin + prepared.body.path)).text(), "safe");
  assert.equal((await readdir(machine)).includes("pwned"), false);
});

test("a file larger than one request is downloaded intact, once", async () => {
  const content = randomBytes(30 * 1024 * 1024 + 7);
  await writeFile(join(machine, "big.bin"), content);
  const prepared = await download(join(machine, "big.bin"));
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  assert.equal(prepared.body.size, content.length);
  const response = await realFetch(prepared.body.url);
  assert.equal(response.headers.get("content-length"), String(content.length));
  assert.match(response.headers.get("content-disposition")!, /big\.bin/);
  assert.equal(sha(new Uint8Array(await response.arrayBuffer())), sha(content));
  assert.equal((await realFetch(prepared.body.url)).status, 409);
  const audit = await eventually(async () => (await pool.query("SELECT details FROM audit_logs WHERE action = 'tunnel.remote_file_downloaded' AND details->>'path' LIKE '%big.bin'")).rows[0]);
  assert.equal(audit.details.status, "succeeded");
  assert.equal(audit.details.transferred, content.length);
});

test("empty files travel both ways", async () => {
  await writeFile(join(machine, "empty"), "");
  const prepared = await download(join(machine, "empty"));
  assert.equal(await (await realFetch(origin + prepared.body.path)).text(), "");
  const sent = await upload({ folder: machine, name: "empty-sent", size: 0 });
  await eventually(async () => (await call("GET", sent.body.path)).body.done);
  assert.equal((await stat(join(machine, "empty-sent"))).size, 0);
});

test("a folder or a missing file is refused before a download starts", async () => {
  assert.match((await download(machine)).body.error, /Not a regular file/);
  assert.match((await download(join(machine, "absent"))).body.error, /No such file/);
});

test("an upload in several requests lands whole, and only then under its name", async () => {
  const content = randomBytes(5 * 1024 * 1024);
  const prepared = await upload({ folder: machine, name: "sent.bin", size: content.length });
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  const half = await put(prepared.body.path, 0, content.subarray(0, 3_000_000));
  assert.equal(half.body.received, 3_000_000);
  assert.equal((await readdir(machine)).includes("sent.bin"), false);
  assert.equal((await put(prepared.body.path, 10, content.subarray(10, 20))).status, 409, "bytes already passed on cannot be sent again");
  const last = await put(prepared.body.path, 3_000_000, content.subarray(3_000_000));
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.done, true);
  assert.equal(last.body.path, join(machine, "sent.bin"));
  assert.equal(sha(await readFile(join(machine, "sent.bin"))), sha(content));
});

test("an upload resumes after a request that broke off", async () => {
  const content = randomBytes(4 * 1024 * 1024);
  const prepared = await upload({ folder: machine, name: "resumed.bin", size: content.length });
  await new Promise<void>((resolve) => {
    const broken = httpRequest(`${origin}${prepared.body.path}/content?offset=0`, { method: "PUT", headers: { "content-length": content.length } });
    broken.on("error", () => resolve());
    broken.write(content.subarray(0, 1_500_000), () => setTimeout(() => broken.destroy(), 100));
    broken.on("close", () => resolve());
  });
  const state = await eventually(async () => { const { body } = await call("GET", prepared.body.path); return body.received > 0 && body; });
  assert.ok(state.received <= 1_500_000);
  const rest = await eventually(async () => { const result = await put(prepared.body.path, state.received, content.subarray(state.received)); return result.status === 200 && result; });
  assert.equal(rest.body.done, true);
  assert.equal(sha(await readFile(join(machine, "resumed.bin"))), sha(content));
});

test("an existing file is only replaced on request, and keeps its mode", async () => {
  const target = join(machine, "config.ini");
  await writeFile(target, "old");
  await chmod(target, 0o640);
  const refused = await upload({ folder: machine, name: "config.ini", size: 3 });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Already exists/);
  const prepared = await upload({ folder: machine, name: "config.ini", size: 3, overwrite: true });
  assert.equal((await put(prepared.body.path, 0, Buffer.from("new"))).body.done, true);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal((await stat(target)).mode & 0o777, 0o640);
});

test("cancelling an upload leaves nothing behind", async () => {
  const folder = join(machine, "cancelled");
  await mkdir(folder);
  const prepared = await upload({ folder, name: "x.bin", size: 1_000_000 });
  await put(prepared.body.path, 0, randomBytes(1000));
  assert.equal((await readdir(folder)).length, 1);
  await call("DELETE", prepared.body.path);
  await eventually(async () => (await readdir(folder)).length === 0);
  assert.equal((await call("GET", prepared.body.path)).status, 410);
});

test("a slow download holds the machine back instead of filling memory", async () => {
  const size = 80 * 1024 * 1024;
  await writeFile(join(machine, "slow.bin"), Buffer.alloc(size, 7));
  const prepared = await download(join(machine, "slow.bin"));
  const { relayForClient } = await import("../src/lib/remote-files/relay.js");
  const relay = relayForClient(prepared.body.path.split("/").at(-2)!);
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    httpRequest(origin + prepared.body.path, resolve).on("error", reject).end();
  });
  response.pause();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const paused = relay.received;
  assert.ok(paused < 30 * 1024 * 1024, `${paused} bytes were taken in while nobody was reading`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(relay.received, paused);
  response.destroy();
  await eventually(async () => relay.outcome);
  assert.equal(relay.outcome!.ok, false);
});

test("a name that would leave the folder, and an unreachable agent, are refused", async () => {
  for (const name of ["../x", "a/b", "a\\b", ".."]) assert.equal((await upload({ folder: machine, name, size: 1 })).status, 400, name);
  assert.equal((await realFetch(`${origin}/api/public/remote-files/transfers/nope`)).status, 404);
  agentOnline = false;
  const offline = await call("GET", `/api/tunnels/${tunnelId}/remote-files`);
  agentOnline = true;
  assert.equal(offline.status, 409);
  assert.match(offline.body.error, /offline/);
});

test("a stored file is streamed to the machine by cfman itself", async () => {
  const sendStored = (input: Record<string, unknown>) => call("POST", `/api/tunnels/${tunnelId}/remote-files/uploads/from-storage`, input);
  const content = randomBytes(12 * 1024 * 1024 + 3);
  await mkdir(join(storage, "installers"));
  await writeFile(join(storage, "installers", "bộ cài.bin"), content);
  await writeFile(join(storage, "nothing"), "");
  const prepared = await sendStored({ path: "installers/bộ cài.bin", folder: machine });
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  assert.equal(prepared.body.size, content.length);
  const state = await eventually(async () => { const { body } = await call("GET", prepared.body.path); return body.done && body; });
  assert.equal(state.path, join(machine, "bộ cài.bin"));
  assert.equal(sha(await readFile(join(machine, "bộ cài.bin"))), sha(content));
  const audit = await eventually(async () => (await pool.query("SELECT details FROM audit_logs WHERE details->>'storagePath' = 'installers/bộ cài.bin'")).rows[0]);
  assert.equal(audit.details.status, "succeeded");

  const empty = await sendStored({ path: "nothing", folder: machine });
  await eventually(async () => (await call("GET", empty.body.path)).body.done);
  assert.equal((await stat(join(machine, "nothing"))).size, 0);

  const again = await sendStored({ path: "installers/bộ cài.bin", folder: machine });
  assert.match(again.body.error, /Already exists/);
  assert.equal((await sendStored({ path: "absent", folder: machine })).status, 404);
  assert.equal((await sendStored({ path: "installers", folder: machine })).status, 400);
  assert.equal((await sendStored({ path: "../x", folder: machine })).status, 400);
});

test("paths with accents work for browsing, downloading and sending", async () => {
  const folder = join(machine, "Tài liệu");
  await mkdir(folder);
  await writeFile(join(folder, "hợp đồng.txt"), "nội dung");
  const listing = await call("GET", `/api/tunnels/${tunnelId}/remote-files?path=${encodeURIComponent(folder)}`);
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  assert.equal(listing.body.entries.length, 1);
  const prepared = await download(join(folder, "hợp đồng.txt"));
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  assert.equal(await (await realFetch(origin + prepared.body.path)).text(), "nội dung");
  const sent = await upload({ folder, name: "bản sao.txt", size: 2 });
  assert.equal((await put(sent.body.path, 0, Buffer.from("ok"))).body.done, true, JSON.stringify(sent.body));
  assert.equal(await readFile(join(folder, "bản sao.txt"), "utf8"), "ok");
});

test("a preview takes only the start of a large file", async () => {
  await writeFile(join(machine, "app.log"), "0123456789".repeat(1000));
  const request = (limit: number) => call("POST", `/api/tunnels/${tunnelId}/remote-files/downloads`, { path: join(machine, "app.log"), limit });
  const part = await request(25);
  assert.equal(part.body.size, 25, JSON.stringify(part.body));
  assert.equal(part.body.fileSize, 10_000);
  assert.equal(await (await realFetch(origin + part.body.path)).text(), "0123456789012345678901234");
  const whole = await request(1_000_000);
  assert.equal(whole.body.size, 10_000);
  assert.equal((await (await realFetch(origin + whole.body.path)).text()).length, 10_000);
  assert.equal((await request(0)).status, 400);
});

test("a machine that hangs up as soon as it has every byte is not a failure", async () => {
  // The race shows once in some tens of transfers, hence the repetition.
  await writeFile(join(storage, "repeat.bin"), randomBytes(3 * 1024 * 1024));
  for (let round = 0; round < 30; round += 1) {
    const prepared = await call("POST", `/api/tunnels/${tunnelId}/remote-files/uploads/from-storage`, { path: "repeat.bin", folder: machine, overwrite: true });
    assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
    await eventually(async () => {
      const { status, body } = await call("GET", prepared.body.path);
      assert.equal(status, 200, `round ${round}: ${JSON.stringify(body)}`);
      return body.done;
    });
  }
});

test("the upload command from the MCP tool gets a large file past a proxy that limits and drops requests", async () => {
  // Enabling shows the token only the first time, and the schema outlives a run.
  await call("PATCH", "/api/settings/mcp", { enabled: true });
  const issued = await call("POST", "/api/mcp-tokens", { name: "remote files" });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const tool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const response = await realFetch(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${issued.body.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    });
    const { result } = await response.json() as any;
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent.data;
  };

  const limit = 10 * 1024 * 1024;
  let refused = 0;
  let accepted = 0;
  const proxy = createServer((request, response) => {
    if (Number(request.headers["content-length"] ?? 0) > limit) {
      refused += 1;
      request.resume();
      request.on("end", () => response.writeHead(413).end("<html>too large</html>"));
      return;
    }
    const upstream = httpRequest(`${origin}${request.url}`, { method: request.method, headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    if (request.method === "PUT" && (accepted += 1) === 2) {
      // Part of this request goes through before the line breaks.
      let passed = 0;
      request.on("data", (chunk: Buffer) => { passed += chunk.length; upstream.write(chunk); if (passed > 1_000_000) { upstream.destroy(); request.destroy(); } });
      return;
    }
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) => { proxy.listen(0, "127.0.0.1", resolve); });
  try {
    const content = randomBytes(33 * 1024 * 1024 + 5);
    const source = join(storage, "it's large.bin");
    await writeFile(source, content);
    const prepared = await tool("cfman_create_remote_upload", { tunnelId, folder: machine, name: "via mcp.bin", size: content.length });
    const command = prepared.command
      .replaceAll(origin, `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)
      .replace("PATH_TO_FILE", source.replaceAll("'", "'\\''"));
    const run = await new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn("/bin/sh", ["-c", command]);
      let output = "";
      child.stdout.on("data", (data) => { output += data; });
      child.stderr.on("data", (data) => { output += data; });
      child.on("close", (code) => resolve({ code, output }));
    });
    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /"done":true/);
    assert.ok(refused > 0 && accepted > 3, `${refused} refused, ${accepted} accepted`);
    assert.equal(sha(await readFile(join(machine, "via mcp.bin"))), sha(content));

    const listing = await tool("cfman_list_remote_files", { tunnelId, path: machine });
    assert.ok(listing.entries.some((entry: { name: string }) => entry.name === "via mcp.bin"));
    const fetched = await tool("cfman_create_remote_download", { tunnelId, path: join(machine, "via mcp.bin") });
    assert.equal(sha(new Uint8Array(await (await realFetch(fetched.url)).arrayBuffer())), sha(content));
  } finally {
    proxy.close();
  }
});
