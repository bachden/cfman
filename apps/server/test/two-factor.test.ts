import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";

process.env.DATABASE_SCHEMA = "test_two_factor";

const PASSWORD = "12345678";
let app: FastifyInstance;
let pool: (typeof import("../src/lib/database.js"))["pool"];
let totp: typeof import("../src/lib/totp.js");
let verifySecondFactor: (typeof import("../src/lib/two-factor.js"))["verifySecondFactor"];
let userId = "";
let cookie = "";
let secret = "";
let backupCodes: string[] = [];
let address = 0;

// A new address each time, so that the limit per address stays out of the way.
function call(method: "GET" | "POST", url: string, payload?: object, as = cookie) {
  return app.inject({ method, url, headers: { host: "localhost", cookie: as, "x-forwarded-for": `10.0.0.${++address}` }, ...(payload ? { payload } : {}) });
}
const login = (code?: string, password = PASSWORD) => call("POST", "/api/auth/login", { username: "root", password, ...(code ? { code } : {}) }, "");
const cookieOf = (response: Awaited<ReturnType<typeof call>>) => String(response.headers["set-cookie"]).split(";")[0]!;
const currentCode = () => totp.totpCode(secret, totp.totpStep());
const wrongCode = () => {
  const valid = [-2, -1, 0, 1, 2].map((offset) => totp.totpCode(secret, totp.totpStep() + offset));
  return ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !valid.includes(code))!;
};
// Lets the code of the current 30 seconds be used again.
const forgetUsedStep = () => pool.query("UPDATE user_two_factor SET last_used_step = 0");

before(async () => {
  const database = await import("../src/lib/database.js");
  pool = database.pool;
  totp = await import("../src/lib/totp.js");
  ({ verifySecondFactor } = await import("../src/lib/two-factor.js"));
  await database.runMigrations();
  await pool.query("TRUNCATE users, audit_logs, sessions, app_settings RESTART IDENTITY CASCADE");
  await database.seedRootUser();
  userId = (await pool.query("SELECT id FROM users")).rows[0].id;
  const { buildApp } = await import("../src/app.js");
  app = await buildApp();
  cookie = cookieOf(await login());
});

after(async () => {
  await app?.close();
  await pool?.end();
});

test("codes match the RFC 6238 test vectors", () => {
  const rfcSecret = totp.encodeBase32(Buffer.from("12345678901234567890"));
  assert.equal(rfcSecret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]] as const) {
    assert.equal(totp.totpCode(rfcSecret, totp.totpStep(seconds * 1000)), code);
  }
  const at = 1234567890_000;
  const step = totp.totpStep(at);
  assert.equal(totp.matchTotp(rfcSecret, totp.totpCode(rfcSecret, step - 1), 0, at), step - 1);
  assert.equal(totp.matchTotp(rfcSecret, totp.totpCode(rfcSecret, step - 2), 0, at), null);
  assert.equal(totp.matchTotp(rfcSecret, "005924", step, at), null, "a spent step is refused");
});

test("setup asks for the password and does nothing until a code confirms it", async () => {
  assert.equal((await call("POST", "/api/auth/two-factor/setup", { password: "wrong" })).statusCode, 400);
  const setup = await call("POST", "/api/auth/two-factor/setup", { password: PASSWORD });
  assert.equal(setup.statusCode, 200, setup.body);
  secret = setup.json().secret;
  assert.match(setup.json().uri, new RegExp(`^otpauth://totp/CFMan:root%40.*secret=${secret}&issuer=CFMan&`));
  assert.equal((await pool.query("SELECT secret_encrypted FROM user_two_factor")).rows[0].secret_encrypted.includes(secret), false);

  assert.equal((await call("POST", "/api/auth/two-factor/enable", { code: wrongCode() })).statusCode, 400);
  assert.equal((await call("GET", "/api/auth/two-factor")).json().enabled, false);
  const passwordOnly = await login();
  assert.equal(passwordOnly.json().user.username, "root");

  const enabled = await call("POST", "/api/auth/two-factor/enable", { code: currentCode() });
  assert.equal(enabled.statusCode, 200, enabled.body);
  backupCodes = enabled.json().backupCodes;
  assert.equal(new Set(backupCodes).size, 10);
  assert.equal((await call("GET", "/api/auth/me", undefined, cookieOf(passwordOnly))).statusCode, 401, "sessions opened without a code end");
  assert.equal((await call("GET", "/api/auth/me")).statusCode, 200);
  assert.equal((await call("POST", "/api/auth/two-factor/setup", { password: PASSWORD })).statusCode, 409, "the secret cannot be replaced while it is on");
});

test("signing in needs a code, which works once", async () => {
  const first = await login();
  assert.deepEqual(first.json(), { twoFactorRequired: true });
  assert.equal(first.headers["set-cookie"], undefined);
  assert.equal((await login(currentCode(), "wrong")).json().error, "Invalid username or password");
  assert.equal((await login(wrongCode())).statusCode, 401);

  await forgetUsedStep();
  const code = currentCode();
  const signedIn = await login(`${code.slice(0, 3)} ${code.slice(3)}`);
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  assert.equal((await call("GET", "/api/auth/me", undefined, cookieOf(signedIn))).statusCode, 200);
  assert.equal((await login(code)).statusCode, 401, "the same code again");
});

test("a backup code works once, however it is typed", async () => {
  assert.equal((await login(backupCodes[0]!.toUpperCase().replace("-", " "))).statusCode, 200);
  assert.equal((await login(backupCodes[0])).statusCode, 401);
  assert.equal((await call("GET", "/api/auth/two-factor")).json().backupCodesLeft, 9);
  const both = await Promise.all([login(backupCodes[1]), login(backupCodes[1])]);
  assert.deepEqual(both.map((response) => response.statusCode).sort(), [200, 401]);
});

test("five wrong codes lock the app's codes but not the backup codes", async () => {
  await forgetUsedStep();
  const guesses = await Promise.all(Array.from({ length: 5 }, () => login(wrongCode())));
  assert.deepEqual(guesses.map((response) => response.statusCode).sort(), [401, 401, 401, 401, 429]);
  assert.equal((await login(currentCode())).statusCode, 429);
  assert.equal((await login(backupCodes[2])).statusCode, 200);
  assert.equal((await login(currentCode())).statusCode, 200, "a backup code lifts the lock");
});

test("new backup codes replace the old ones", async () => {
  const url = "/api/auth/two-factor/backup-codes";
  assert.equal((await call("POST", url, { password: "wrong", code: backupCodes[3] })).statusCode, 400);
  assert.equal((await call("POST", url, { password: PASSWORD, code: "nope" })).statusCode, 400);
  const replaced = await call("POST", url, { password: PASSWORD, code: backupCodes[3] });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal((await verifySecondFactor(userId, backupCodes[4]!)).ok, false);
  backupCodes = replaced.json().backupCodes;
  assert.equal((await verifySecondFactor(userId, backupCodes[4]!)).ok, true);
});

test("turning it off needs the password and a code", async () => {
  const url = "/api/auth/two-factor/disable";
  assert.equal((await call("POST", url, { password: PASSWORD })).statusCode, 400);
  assert.equal((await call("POST", url, { password: PASSWORD, code: backupCodes[0] })).statusCode, 200);
  assert.equal((await login()).json().user.username, "root");
  assert.equal((await pool.query("SELECT 1 FROM user_backup_codes")).rowCount, 0);
});

test("an admin can reset it for staff, and nobody for the owner", async () => {
  const created = await call("POST", "/api/users", { username: "sam", password: "a-long-password", role: "staff" });
  const samId = created.json().id;
  const url = `/api/users/${samId}/reset-two-factor`;
  assert.equal((await call("POST", url)).statusCode, 409);
  await pool.query("INSERT INTO user_two_factor(user_id, secret_encrypted, enabled_at) VALUES ($1, 'x', now())", [samId]);
  const listed = async () => (await call("GET", "/api/users")).json().users.find((user: { id: string }) => user.id === samId).twoFactorEnabled;
  assert.equal(await listed(), true);
  assert.equal((await call("POST", url)).statusCode, 200);
  assert.equal(await listed(), false);
  assert.equal((await call("POST", `/api/users/${userId}/reset-two-factor`)).statusCode, 403);
  const actions = (await pool.query("SELECT DISTINCT action FROM audit_logs")).rows.map((row) => row.action);
  for (const action of ["auth.two_factor_enabled", "auth.two_factor_disabled", "auth.backup_codes_replaced", "user.two_factor_reset"]) assert.ok(actions.includes(action), action);
});
