import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FastifyInstance } from "fastify";

const CALLBACK = "http://127.0.0.1:7777/callback";
let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let hashToken: (typeof import("../src/lib/security.js"))["hashToken"];
let base = "";
const cookie = "cfman_session=root";

type Reply = { status: number; body: any; headers: Record<string, unknown> };
async function send(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, options: { as?: string; bearer?: string; json?: object; form?: Record<string, string> } = {}): Promise<Reply> {
  const response = await app.inject({
    method, url,
    remoteAddress: `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    headers: {
      host: "localhost",
      ...(options.as ? { cookie: options.as } : {}),
      ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      ...(options.form ? { "content-type": "application/x-www-form-urlencoded" } : {})
    },
    ...(options.json ? { payload: options.json } : options.form ? { payload: new URLSearchParams(options.form).toString() } : {})
  });
  return { status: response.statusCode, body: response.body ? response.json() : null, headers: response.headers };
}

const register = async (redirectUris = [CALLBACK], name = "Test client") =>
  send("POST", "/api/oauth/register", { json: { redirect_uris: redirectUris, client_name: name } });

function authorization(clientId: string, extra: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const request: Record<string, string> = {
    response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", ...extra
  };
  return { verifier, request };
}
const approve = (request: Record<string, string>, as = cookie, yes = true) => send("POST", "/api/oauth/authorize", { as, json: { approve: yes, request } });

async function codeFor(clientId: string, as = cookie) {
  const { verifier, request } = authorization(clientId);
  const answer = await approve(request, as);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return { verifier, code: new URL(answer.body.redirectTo).searchParams.get("code")! };
}
const exchange = (clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) =>
  send("POST", "/api/oauth/token", { form: { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: CALLBACK, ...extra } });
const refresh = (clientId: string, token: string) =>
  send("POST", "/api/oauth/token", { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: token } });

async function connect(as = cookie) {
  const clientId = (await register()).body.client_id as string;
  const { code, verifier } = await codeFor(clientId, as);
  const tokens = await exchange(clientId, code, verifier);
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return { clientId, access: tokens.body.access_token as string, refresh: tokens.body.refresh_token as string };
}
const works = async (token: string) => (await send("GET", "/api/auth/me", { bearer: token })).status === 200;

async function signedIn(username: string, role: string, sso = false): Promise<string> {
  const id = (await pool.query("INSERT INTO users(username, role, password_hash, sso_subject) VALUES ($1, $2, $3, $4) RETURNING id", [username, role, sso ? null : "x", sso ? username : null])).rows[0].id;
  await pool.query("INSERT INTO sessions(user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [id, hashToken(username)]);
  return `cfman_session=${username}`;
}

before(async () => {
  const database = await import("../src/lib/database.js");
  pool = database.pool;
  await database.runMigrations();
  await database.seedRootUser();
  ({ hashToken } = await import("../src/lib/security.js"));
  await pool.query("INSERT INTO sessions(user_id, token_hash, expires_at) SELECT id, $1, now() + interval '1 hour' FROM users", [hashToken("root")]);
  app = await (await import("../src/app.js")).buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  await pool.query("INSERT INTO app_settings(key, value) VALUES ('public_base_url', $1)", [base]);
});

beforeEach(async () => { await pool.query("UPDATE mcp_access SET enabled = true"); });

after(async () => {
  await app?.close();
  await pool?.end();
});

test("a standard MCP client finds its way in from the endpoint alone", async () => {
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let sentTo: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "SDK client", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" },
    clientInformation: () => client,
    saveClientInformation: (value) => { client = value; },
    tokens: () => tokens,
    saveTokens: (value) => { tokens = value; },
    redirectToAuthorization: (url) => { sentTo = url; },
    saveCodeVerifier: (value) => { verifier = value; },
    codeVerifier: () => verifier
  };
  const open = async () => {
    const mcp = new Client({ name: "test", version: "1" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }) as Parameters<typeof mcp.connect>[0]);
    return mcp;
  };
  await assert.rejects(open());
  assert.equal(sentTo?.origin + sentTo!.pathname, `${base}/oauth/authorize`);

  const request = Object.fromEntries(sentTo!.searchParams);
  assert.equal(request.resource, `${base}/mcp`);
  const asked = await send("GET", `/api/oauth/authorize${sentTo!.search}`, { as: cookie });
  assert.deepEqual(asked.body, { clientName: "SDK client", redirectTarget: "127.0.0.1:7777" });
  const back = new URL((await approve(request)).body.redirectTo);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get("iss"), base);
  assert.equal(await auth(provider, { serverUrl: `${base}/mcp`, authorizationCode: back.searchParams.get("code")! }), "AUTHORIZED");

  let mcp = await open();
  const result = await mcp.callTool({ name: "cfman_get_dashboard", arguments: {} });
  assert.ok(!result.isError, JSON.stringify(result.content));
  await mcp.close();

  // Once the access token has run out, it renews it without asking anybody.
  const old = tokens!.access_token;
  await pool.query("UPDATE mcp_oauth_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [hashToken(old)]);
  mcp = await open();
  assert.ok((await mcp.listTools()).tools.length > 10);
  await mcp.close();
  assert.notEqual(tokens!.access_token, old);
});

test("an unauthenticated request says where to begin", async () => {
  const pointer = `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
  assert.equal((await send("POST", "/mcp", { json: {} })).headers["www-authenticate"], `Bearer ${pointer}`);
  assert.equal((await send("POST", "/mcp", { bearer: "wrong", json: {} })).headers["www-authenticate"], `Bearer error="invalid_token", ${pointer}`);
});

test("only safe redirect URIs can be registered, and names are cleaned", async () => {
  for (const uri of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:1/cb", "http://[::1]/cb", "cursor://anysphere.cursor/cb"]) {
    assert.equal((await register([uri])).status, 201, uri);
  }
  for (const uri of ["http://evil.example/cb", "javascript://x/%0aalert(1)", "JavaScript://x", "data://x", "file:///etc/passwd", "https://a.example/#x", "https://u:p@a.example/", "java\nscript://x", "/cb", ""]) {
    const refused = await register([CALLBACK, uri]);
    assert.deepEqual([refused.status, refused.body.error], [400, "invalid_redirect_uri"], uri);
  }
  assert.equal((await register([CALLBACK], "Good\u202e\u0000 name")).body.client_name, "Good name");
});

test("the user is only asked about a request that is in order", async () => {
  const clientId = (await register()).body.client_id;
  const ask = (extra: Record<string, string>, as: string | undefined = cookie) => send("GET", `/api/oauth/authorize?${new URLSearchParams(authorization(clientId, extra).request)}`, as ? { as } : {});
  assert.equal((await ask({})).status, 200);
  assert.equal((await ask({ redirect_uri: "http://127.0.0.1:9999/callback" })).status, 200, "a local client may change ports");
  for (const extra of [
    { redirect_uri: "http://127.0.0.1:7777/other" }, { redirect_uri: "http://localhost:7777/callback" }, { redirect_uri: "https://evil.example/callback" },
    { code_challenge_method: "plain" }, { code_challenge: "" }, { response_type: "token" }, { resource: "https://other.example/mcp" }, { client_id: "00000000-0000-4000-8000-000000000000" }
  ] as Record<string, string>[]) {
    assert.equal((await ask(extra)).status, 400, JSON.stringify(extra));
    assert.equal((await approve(authorization(clientId, extra).request)).status, 400, JSON.stringify(extra));
  }
  assert.equal((await send("POST", "/api/oauth/authorize", { json: { approve: true, request: authorization(clientId).request } })).status, 401);
  const { access } = await connect();
  assert.equal((await send("POST", "/api/oauth/authorize", { bearer: access, json: { approve: true, request: authorization(clientId).request } })).status, 401, "a token cannot approve a client");
  assert.equal((await send("POST", "/api/oauth/authorize", { as: cookie, form: authorization(clientId).request })).status, 415, "nor can a form on another site");

  const denied = new URL((await approve(authorization(clientId).request, cookie, false)).body.redirectTo).searchParams;
  assert.deepEqual([denied.get("error"), denied.get("state"), denied.get("code")], ["access_denied", "s1", null]);
});

test("a code works once, for the client and verifier it was made for", async () => {
  const clientId = (await register()).body.client_id;
  const other = (await register()).body.client_id;
  const first = await codeFor(clientId);
  assert.equal((await exchange(clientId, first.code, first.verifier)).status, 200);
  assert.equal((await exchange(clientId, first.code, first.verifier)).body.error, "invalid_grant");
  const second = await codeFor(clientId);
  assert.equal((await exchange(clientId, second.code, "x".repeat(43))).body.error, "invalid_grant");
  assert.equal((await exchange(clientId, second.code, second.verifier)).body.error, "invalid_grant", "a failed attempt spends it");
  const third = await codeFor(clientId);
  assert.equal((await exchange(other, third.code, third.verifier)).body.error, "invalid_grant");
  const fourth = await codeFor(clientId);
  assert.equal((await exchange(clientId, fourth.code, fourth.verifier, { redirect_uri: "http://127.0.0.1:1/callback" })).body.error, "invalid_grant");
  const late = await codeFor(clientId);
  await pool.query("UPDATE mcp_oauth_codes SET expires_at = now()");
  assert.equal((await exchange(clientId, late.code, late.verifier)).body.error, "invalid_grant");
});

test("refresh tokens rotate, and one used again later closes the connection", async () => {
  const one = await connect();
  const next = await refresh(one.clientId, one.refresh);
  assert.equal(next.status, 200);
  assert.equal(next.headers["cache-control"], "no-store");
  assert.ok(await works(one.access), "requests already under way keep working");
  assert.equal(await works(one.refresh), false, "a refresh token is not an access token");
  assert.equal((await refresh(one.clientId, next.body.access_token)).body.error, "invalid_grant");
  assert.equal((await refresh(one.clientId, one.refresh)).status, 200, "a repeat right away is a lost answer");
  const stranger = (await register()).body.client_id;
  assert.equal((await refresh(stranger, next.body.refresh_token)).body.error, "invalid_grant");

  await pool.query("UPDATE mcp_oauth_tokens SET used_at = now() - interval '2 minutes' WHERE token_hash = $1", [hashToken(one.refresh)]);
  assert.equal((await refresh(one.clientId, one.refresh)).body.error, "invalid_grant");
  assert.equal(await works(next.body.access_token), false);
  assert.equal((await refresh(one.clientId, next.body.refresh_token)).body.error, "invalid_grant");
});

test("a connection is listed with the tokens and follows its user", async () => {
  const sam = await signedIn("sam", "staff");
  const { access, clientId, refresh: refreshToken } = await connect(sam);
  assert.equal((await send("GET", "/api/auth/me", { bearer: access })).body.user.role, "staff");
  assert.equal((await send("GET", "/api/accounts", { bearer: access })).status, 403);
  assert.equal((await send("GET", "/api/mcp-tokens", { bearer: access })).status, 401);
  const [listed] = (await send("GET", "/api/mcp-tokens", { as: sam })).body.tokens;
  assert.deepEqual([listed.name, listed.oauth, listed.tokenHint], ["Test client", true, null]);
  assert.equal((await send("DELETE", `/api/mcp-tokens/${listed.id}`, { as: sam })).status, 200);
  assert.equal(await works(access), false);
  assert.equal((await refresh(clientId, refreshToken)).body.error, "invalid_grant");

  // Another client may use the same name; the same client connecting again replaces itself.
  const again = await connect(sam);
  const parallel = await connect(sam);
  const { code, verifier } = await codeFor(again.clientId, sam);
  assert.equal((await exchange(again.clientId, code, verifier)).status, 200);
  assert.equal(await works(again.access), false);
  assert.ok(await works(parallel.access));
  assert.equal((await send("GET", "/api/mcp-tokens", { as: sam })).body.tokens.length, 2);

  // A password reset ends what is connected and what was about to be.
  const pending = await codeFor(parallel.clientId, sam);
  const id = (await pool.query("SELECT id FROM users WHERE username = 'sam'")).rows[0].id;
  assert.equal((await send("POST", `/api/users/${id}/reset-password`, { as: cookie, json: { password: "a-new-password" } })).status, 200);
  assert.equal(await works(parallel.access), false);
  assert.equal((await exchange(parallel.clientId, pending.code, pending.verifier)).body.error, "invalid_grant");
});

test("a client can revoke its own connection", async () => {
  const { access, refresh: refreshToken } = await connect();
  assert.equal((await send("POST", "/api/oauth/revoke", { form: { token: "unknown" } })).status, 200);
  assert.ok(await works(access));
  assert.equal((await send("POST", "/api/oauth/revoke", { form: { token: refreshToken } })).status, 200);
  assert.equal(await works(access), false);
});

test("turning MCP or SSO off pauses connections without ending them", async () => {
  await pool.query("UPDATE sso_settings SET enabled = true");
  const kay = await connect(await signedIn("kay", "admin", true));
  await pool.query("UPDATE sso_settings SET enabled = false");
  assert.equal(await works(kay.access), false);
  assert.deepEqual([(await refresh(kay.clientId, kay.refresh)).status], [503]);
  await pool.query("UPDATE sso_settings SET enabled = true");
  assert.ok(await works(kay.access));

  await pool.query("UPDATE mcp_access SET enabled = false");
  assert.equal(await works(kay.access), false);
  assert.equal((await register()).status, 503);
  assert.equal((await send("GET", `/api/oauth/authorize?${new URLSearchParams(authorization(kay.clientId).request)}`, { as: cookie })).status, 409);
  assert.equal((await refresh(kay.clientId, kay.refresh)).status, 503);
  await pool.query("UPDATE mcp_access SET enabled = true");
  assert.equal((await refresh(kay.clientId, kay.refresh)).status, 200);
});
