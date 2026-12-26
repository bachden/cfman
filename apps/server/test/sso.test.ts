import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";

const CLIENT = "cfman";
const SECRET = "client-secret";
let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let realm: Server;
let issuer = "";
let signingKey: CryptoKey;
let otherKey: CryptoKey;
let root = "";

// What the pretend realm answers next.
type Person = { sub: string; username: string; clientRoles?: string[]; realmRoles?: string[] };
let person: Person;
let tamper: { nonce?: string; key?: CryptoKey; audience?: string; azp?: string; issuer?: string } = {};
let authorization: URLSearchParams;

const sign = (claims: object, audience: string) => new SignJWT({ ...claims })
  .setProtectedHeader({ alg: "RS256", kid: "one" }).setIssuer(tamper.issuer ?? issuer).setAudience(audience).setIssuedAt().setExpirationTime("5m")
  .sign(tamper.key ?? signingKey);

async function answerToken(body: URLSearchParams): Promise<[number, object]> {
  const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
  if (body.get("client_secret") !== SECRET || body.get("code") !== "good" || challenge !== authorization.get("code_challenge") || body.get("redirect_uri") !== authorization.get("redirect_uri")) {
    return [401, { error: "unauthorized_client", error_description: "Invalid client credentials" }];
  }
  return [200, {
    id_token: await sign({ sub: person.sub, preferred_username: person.username, nonce: tamper.nonce ?? authorization.get("nonce") }, tamper.audience ?? CLIENT),
    access_token: await sign({ sub: person.sub, azp: tamper.azp ?? CLIENT, realm_access: { roles: person.realmRoles ?? [] }, resource_access: { [CLIENT]: { roles: person.clientRoles ?? [] }, other: { roles: ["admin"] } } }, "account")
  }];
}

const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, cookie: string, payload?: object, headers = {}) =>
  app.inject({ method, url, headers: { host: "localhost", cookie, ...headers }, remoteAddress: `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, ...(payload ? { payload } : {}) });
const configure = (patch: object, cookie = root) => call("PATCH", "/api/settings/sso", cookie, patch);

async function begin(): Promise<string> {
  const started = await call("GET", "/api/auth/sso/start", "");
  assert.equal(started.statusCode, 302);
  authorization = new URL(started.headers.location!).searchParams;
  const cookie = started.cookies.find((item) => item.name === "cfman_sso")!;
  assert.equal(cookie.sameSite, "Lax");
  assert.equal(cookie.httpOnly, true);
  return `cfman_sso=${encodeURIComponent(cookie.value)}`;
}

/** The session cookie, or the code the browser was sent back with. */
async function signIn(who: Person): Promise<{ session?: string; error?: string | null }> {
  person = who;
  const cookie = await begin();
  const back = await call("GET", `/api/auth/sso/callback?code=good&state=${authorization.get("state")}`, cookie);
  assert.equal(back.statusCode, 302, back.body);
  const session = back.cookies.find((item) => item.name === "cfman_session");
  return session ? { session: `cfman_session=${session.value}` } : { error: new URL(back.headers.location!, "http://x").searchParams.get("error") };
}

const me = async (session: string) => (await call("GET", "/api/auth/me", session)).json().user;
const userNamed = async (username: string) => (await pool.query("SELECT * FROM users WHERE username = $1", [username])).rows[0];

before(async () => {
  const [one, two] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
  signingKey = one.privateKey;
  otherKey = two.privateKey;
  const jwk = { ...await exportJWK(one.publicKey), kid: "one", alg: "RS256", use: "sig" };
  realm = createServer((request, response) => {
    void (async () => {
      const reply = (status: number, body: object) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
      if (request.url === "/realms/test/.well-known/openid-configuration") {
        return reply(200, { issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/certs` });
      }
      if (request.url === "/realms/test/certs") return reply(200, { keys: [jwk] });
      if (request.url === "/realms/test/token") {
        let body = "";
        for await (const chunk of request) body += chunk;
        return reply(...await answerToken(new URLSearchParams(body)));
      }
      return reply(404, {});
    })();
  });
  await new Promise<void>((resolve) => { realm.listen(0, "127.0.0.1", resolve); });
  issuer = `http://127.0.0.1:${(realm.address() as AddressInfo).port}/realms/test`;

  const database = await import("../src/lib/database.js");
  pool = database.pool;
  await database.runMigrations();
  await database.seedRootUser();
  const { hashToken } = await import("../src/lib/security.js");
  await pool.query("INSERT INTO sessions(user_id, token_hash, expires_at) SELECT id, $1, now() + interval '1 hour' FROM users", [hashToken("root")]);
  root = "cfman_session=root";
  app = await (await import("../src/app.js")).buildApp();
});

beforeEach(() => { tamper = {}; });

after(async () => {
  await app?.close();
  await pool?.end();
  realm?.close();
});

test("SSO is off until the owner has set it up", async () => {
  assert.deepEqual((await call("GET", "/api/auth/sso", "")).json(), { enabled: false, host: null });
  assert.match((await call("GET", "/api/auth/sso/start", "")).headers.location!, /^\/sso\/done\?error=disabled$/);
  assert.equal((await configure({ enabled: true })).statusCode, 400, "nothing is filled in");
  assert.equal((await configure({ adminRole: "staff" })).statusCode, 400, "one role cannot mean both");
  assert.equal((await configure({ issuerUrl: "http://127.0.0.1:1/realms/x", clientId: CLIENT, clientSecret: SECRET, enabled: true })).statusCode, 400, "nobody answers there");

  const saved = await configure({ issuerUrl: `${issuer}/.well-known/openid-configuration`, clientId: CLIENT, clientSecret: SECRET, enabled: true });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().settings.issuerUrl, issuer);
  assert.equal(saved.json().settings.hasClientSecret, true);
  assert.ok(!saved.body.includes(SECRET));
  assert.deepEqual((await call("GET", "/api/auth/sso", "")).json(), { enabled: true, host: new URL(issuer).host });
  const stored = JSON.stringify([(await pool.query("SELECT * FROM sso_settings")).rows, (await pool.query("SELECT details FROM audit_logs")).rows]);
  assert.ok(!stored.includes(SECRET), "stored encrypted and kept out of the audit log");
});

test("Keycloak roles decide between admin and staff, and only the owner configures SSO", async () => {
  const admin = (await signIn({ sub: "s-ada", username: "ada", clientRoles: ["staff", "admin"] })).session!;
  assert.deepEqual([(await me(admin)).role, (await me(admin)).sso], ["admin", true]);
  const staff = (await signIn({ sub: "s-sol", username: "sol", clientRoles: ["staff"] })).session!;
  assert.equal((await me(staff)).role, "staff");
  for (const session of [admin, staff]) {
    assert.equal((await call("GET", "/api/settings/sso", session)).statusCode, 403);
    assert.equal((await configure({ enabled: false }, session)).statusCode, 403);
  }
  assert.ok(!(await call("GET", "/api/settings", admin)).body.includes(issuer));
});

test("nobody gets in without a mapped role, and owner is not one", async () => {
  for (const roles of [[], ["owner"], ["Admin"]]) {
    assert.deepEqual(await signIn({ sub: "s-eve", username: "eve", clientRoles: roles, realmRoles: ["admin"] }), { error: "no_role" });
  }
  assert.equal(await userNamed("eve"), undefined);
});

test("realm roles count only when they are chosen", async () => {
  assert.equal((await configure({ roleSource: "realm", staffRole: "cfman-staff" })).statusCode, 200);
  const { session } = await signIn({ sub: "s-rae", username: "rae", realmRoles: ["cfman-staff"], clientRoles: ["admin"] });
  assert.equal((await me(session!)).role, "staff");
  await configure({ roleSource: "client", staffRole: "staff" });
});

test("a user who already exists in cfman is never taken over", async () => {
  assert.equal((await call("POST", "/api/users", root, { username: "local", password: "a-long-password", role: "staff" })).statusCode, 201);
  for (const username of ["root", "ROOT", "local"]) {
    assert.deepEqual(await signIn({ sub: `s-${username}`, username, clientRoles: ["admin"] }), { error: "username_taken" });
  }
  assert.deepEqual(await signIn({ sub: "s-odd", username: "a b", clientRoles: ["staff"] }), { error: "username_invalid" });
  assert.equal((await userNamed("root")).sso_subject, null);
});

test("role, password and ownership of an SSO user cannot be set in cfman", async () => {
  const { id } = await userNamed("sol");
  const role = await call("PATCH", `/api/users/${id}/role`, root, { role: "admin" });
  assert.equal(role.statusCode, 409);
  assert.match(role.json().error, /Keycloak/);
  assert.equal((await call("POST", `/api/users/${id}/reset-password`, root, { password: "a-long-password" })).statusCode, 409);
  assert.equal((await call("POST", "/api/users/transfer-ownership", root, { userId: id, password: "12345678" })).statusCode, 409);
  assert.equal((await call("POST", "/api/auth/login", "", { username: "sol", password: "null" })).statusCode, 401);
  const { session } = await signIn({ sub: "s-sol", username: "sol", clientRoles: ["staff"] });
  assert.equal((await call("POST", "/api/auth/change-password", session!, { currentPassword: "x", newPassword: "a-long-password" })).statusCode, 409);
  assert.equal((await call("POST", "/api/auth/two-factor/setup", session!, { password: "x" })).statusCode, 409);
  await assert.rejects(pool.query("UPDATE users SET role = 'owner' WHERE id = $1", [id]));
});

test("a role changed in Keycloak applies at the next sign-in, and one taken away ends access", async () => {
  await pool.query("UPDATE users SET may_maintain = true, email = 'sol@example.com' WHERE username = 'sol'");
  const { session } = await signIn({ sub: "s-sol", username: "renamed", clientRoles: ["admin"] });
  assert.deepEqual([(await me(session!)).role, (await me(session!)).username], ["admin", "sol"]);
  const user = await userNamed("sol");
  assert.deepEqual([user.may_maintain, user.email], [false, null]);

  await pool.query("UPDATE mcp_access SET enabled = true");
  await pool.query("INSERT INTO mcp_access(singleton, enabled) VALUES (true, true) ON CONFLICT DO NOTHING");
  const { token } = (await call("POST", "/api/mcp-tokens", session!, { name: "laptop", expiresAt: null })).json();
  const viaToken = () => call("GET", "/api/auth/me", "", undefined, { authorization: `Bearer ${token}` });
  assert.equal((await viaToken()).statusCode, 200);

  assert.equal((await configure({ enabled: false })).statusCode, 200);
  assert.equal((await viaToken()).statusCode, 401, "SSO is off");
  assert.equal((await call("GET", "/api/auth/me", session!)).statusCode, 401);
  assert.equal((await call("GET", "/api/auth/me", root)).statusCode, 200);
  assert.equal((await configure({ enabled: true })).statusCode, 200);
  assert.equal((await viaToken()).statusCode, 200);

  assert.deepEqual(await signIn({ sub: "s-sol", username: "sol", clientRoles: [] }), { error: "no_role" });
  assert.equal((await call("GET", "/api/auth/me", session!)).statusCode, 401);
  assert.equal((await viaToken()).statusCode, 401);
});

test("a callback that was not started here, or tokens meant for somebody else, are refused", async () => {
  const who = { sub: "s-mal", username: "mal", clientRoles: ["admin"] };
  const cookie = await begin();
  const refused = async (query: string, sent: string) => (await call("GET", `/api/auth/sso/callback?${query}`, sent)).headers.location;
  assert.equal(await refused(`code=good&state=${authorization.get("state")}`, ""), "/sso/done?error=expired");
  assert.equal(await refused("code=good&state=other", cookie), "/sso/done?error=expired");
  assert.equal(await refused("code=good", cookie), "/sso/done?error=expired");
  assert.equal(await refused(`error=access_denied&state=${authorization.get("state")}`, cookie), "/sso/done?error=cancelled");
  assert.equal(await refused(`code=bad&state=${authorization.get("state")}`, cookie), "/sso/done?error=unavailable");

  for (const change of [{ nonce: "other" }, { key: otherKey }, { audience: "other" }, { azp: "other" }, { issuer: "http://other" }]) {
    tamper = change;
    assert.deepEqual(await signIn(who), { error: "unavailable" }, Object.keys(change)[0]);
  }
  assert.equal(await userNamed("mal"), undefined);
});
