import { createHash } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { getPublicBaseUrl } from "./app-settings.js";
import { writeAudit } from "./audit.js";
import { pool, withTransaction } from "./database.js";
import { remoteAccessChanged } from "./remote-access.js";
import { createOpaqueToken, decryptSecret, encryptSecret } from "./security.js";
import { clearStaffGrants } from "./staff-permissions.js";
import { usernameSchema } from "./usernames.js";

export const ROLE_SOURCES = ["client", "realm"] as const;
export type RoleSource = (typeof ROLE_SOURCES)[number];
/** The owner is not among them: that role only exists in cfman itself. */
export type SsoRole = "admin" | "staff";

export type SsoSettings = {
  enabled: boolean;
  issuerUrl: string;
  clientId: string;
  roleSource: RoleSource;
  adminRole: string;
  staffRole: string;
};
type StoredSsoSettings = SsoSettings & { clientSecretEncrypted: string | null };

/** What the person signing in is told; the web app has the wording. */
export type SsoFailure = "cancelled" | "disabled" | "expired" | "no_role" | "unavailable" | "username_invalid" | "username_taken";

export class SsoError extends Error {
  constructor(public readonly code: SsoFailure, message: string, public readonly username?: string) {
    super(message);
  }
}

// An SQL condition on `users u`. Turning SSO off locks its users out at once,
// MCP tokens included, and turning it on again lets them back in.
export const SSO_USER_ALLOWED = "(u.sso_subject IS NULL OR EXISTS (SELECT 1 FROM sso_settings WHERE enabled))";

const CALLBACK_PATH = "/api/auth/sso/callback";
const SIGN_IN_MINUTES = 10;
const METADATA_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export async function getSsoSettings(): Promise<StoredSsoSettings> {
  const result = await pool.query(
    `SELECT enabled, issuer_url AS "issuerUrl", client_id AS "clientId", client_secret_encrypted AS "clientSecretEncrypted",
            role_source AS "roleSource", admin_role AS "adminRole", staff_role AS "staffRole"
       FROM sso_settings`
  );
  return result.rows[0];
}

export async function ssoRedirectUri(): Promise<string> {
  return `${await getPublicBaseUrl()}${CALLBACK_PATH}`;
}

/** The realm address, also when somebody pastes the discovery document's. */
export function normalizeIssuerUrl(value: string): string {
  const url = new URL(value.trim().replace(/\/\.well-known\/openid-configuration\/?$/, ""));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("The realm URL must use HTTP or HTTPS");
  if (url.username || url.password || url.search || url.hash) throw new Error("The realm URL cannot include credentials, a query, or a fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const endpoint = z.url({ protocol: /^https?$/ });
const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: endpoint,
  token_endpoint: endpoint,
  jwks_uri: endpoint
});
type Provider = { metadata: z.infer<typeof metadataSchema>; keys: JWTVerifyGetKey };

let cached: { issuerUrl: string; expiresAt: number; provider: Provider } | null = null;

/** Reads the realm's own description of its endpoints. */
export async function discoverProvider(issuerUrl: string, fresh = false): Promise<Provider> {
  if (!fresh && cached?.issuerUrl === issuerUrl && cached.expiresAt > Date.now()) return cached.provider;
  let body: unknown;
  try {
    const response = await fetch(`${issuerUrl}/.well-known/openid-configuration`, { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`it answered HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new SsoError("unavailable", `Unable to read the realm at ${issuerUrl}: ${describe(error)}`);
  }
  const parsed = metadataSchema.safeParse(body);
  if (!parsed.success) throw new SsoError("unavailable", `${issuerUrl} does not describe a Keycloak realm`);
  if (parsed.data.issuer !== issuerUrl) throw new SsoError("unavailable", `The realm calls itself ${parsed.data.issuer}. Use that address as the realm URL`);
  const provider = {
    metadata: parsed.data,
    keys: createRemoteJWKSet(new URL(parsed.data.jwks_uri), { timeoutDuration: REQUEST_TIMEOUT_MS })
  };
  cached = { issuerUrl, expiresAt: Date.now() + METADATA_TTL_MS, provider };
  return provider;
}

// fetch hides why it failed in the cause.
function describe(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const cause = error.cause as { code?: string; message?: string } | undefined;
  return cause?.code ?? cause?.message ?? error.message;
}

const attemptSchema = z.object({ state: z.string(), nonce: z.string(), verifier: z.string(), expiresAt: z.number() });

/** Where to send the browser, and what it has to bring back in a cookie. */
export async function startSsoSignIn(): Promise<{ url: string; attempt: string; expiresAt: Date }> {
  const settings = await getSsoSettings();
  if (!settings.enabled) throw new SsoError("disabled", "SSO is off");
  const { metadata } = await discoverProvider(settings.issuerUrl);
  const expiresAt = new Date(Date.now() + SIGN_IN_MINUTES * 60_000);
  const attempt = { state: createOpaqueToken(), nonce: createOpaqueToken(), verifier: createOpaqueToken(), expiresAt: expiresAt.getTime() };
  const url = new URL(metadata.authorization_endpoint);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: settings.clientId,
    redirect_uri: await ssoRedirectUri(),
    scope: "openid profile",
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
    code_challenge_method: "S256"
  })) url.searchParams.set(name, value);
  return { url: url.toString(), attempt: encryptSecret(JSON.stringify(attempt)), expiresAt };
}

function readAttempt(cookie: string | undefined, state: string | undefined) {
  try {
    const attempt = attemptSchema.parse(JSON.parse(decryptSecret(cookie ?? "")));
    if (attempt.state === state && attempt.expiresAt > Date.now()) return attempt;
  } catch {
    // Missing, or not written by this server.
  }
  throw new SsoError("expired", "The sign-in was not started in this browser, or took too long");
}

function rolesIn(claims: JWTPayload, settings: SsoSettings): string[] {
  const holder = settings.roleSource === "realm"
    ? claims.realm_access
    : (claims.resource_access as Record<string, unknown> | undefined)?.[settings.clientId];
  const roles = (holder as { roles?: unknown } | undefined)?.roles;
  return Array.isArray(roles) ? roles.filter((role) => typeof role === "string") : [];
}

type SsoIdentity = { subject: string; username: string; role: SsoRole | null };

async function readIdentity(settings: StoredSsoSettings, code: string, attempt: z.infer<typeof attemptSchema>): Promise<SsoIdentity> {
  const { metadata, keys } = await discoverProvider(settings.issuerUrl);
  let idClaims: JWTPayload;
  let accessClaims: JWTPayload;
  try {
    const response = await fetch(metadata.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: await ssoRedirectUri(),
        client_id: settings.clientId,
        client_secret: decryptSecret(settings.clientSecretEncrypted ?? ""),
        code_verifier: attempt.verifier
      }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(`Keycloak refused the sign-in: ${String(body.error_description ?? body.error ?? `HTTP ${response.status}`).slice(0, 200)}`);
    const tokens = z.object({ id_token: z.string(), access_token: z.string() }).parse(body);
    const checks = { issuer: metadata.issuer, clockTolerance: 30 };
    idClaims = (await jwtVerify(tokens.id_token, keys, { ...checks, audience: settings.clientId, requiredClaims: ["sub", "exp"] })).payload;
    if (idClaims.nonce !== attempt.nonce) throw new Error("The ID token belongs to another sign-in");
    // Keycloak puts roles in the access token unless a mapper says otherwise.
    accessClaims = (await jwtVerify(tokens.access_token, keys, { ...checks, requiredClaims: ["exp"] })).payload;
    if (accessClaims.azp !== settings.clientId || (accessClaims.sub !== undefined && accessClaims.sub !== idClaims.sub)) {
      throw new Error("The access token was issued to somebody else");
    }
  } catch (error) {
    throw new SsoError("unavailable", describe(error));
  }
  const roles = [...rolesIn(accessClaims, settings), ...rolesIn(idClaims, settings)];
  return {
    subject: idClaims.sub!,
    username: typeof idClaims.preferred_username === "string" ? idClaims.preferred_username : "",
    role: roles.includes(settings.adminRole) ? "admin" : roles.includes(settings.staffRole) ? "staff" : null
  };
}

/** The user Keycloak vouches for, added or given their current role on the way. */
export async function finishSsoSignIn(input: { cookie: string | undefined; state?: string | undefined; code?: string | undefined; error?: string | undefined; ip: string }): Promise<string> {
  const attempt = readAttempt(input.cookie, input.state);
  if (input.error || !input.code) {
    throw input.error === "access_denied"
      ? new SsoError("cancelled", "The sign-in was cancelled in Keycloak")
      : new SsoError("unavailable", `Keycloak answered ${(input.error ?? "without a code").slice(0, 100)}`);
  }
  const settings = await getSsoSettings();
  if (!settings.enabled) throw new SsoError("disabled", "SSO is off");
  const identity = await readIdentity(settings, input.code, attempt);

  // Failures are returned rather than thrown: a rollback would undo the sign-out.
  const result = await withTransaction(async (client): Promise<{ userId: string; roleChanged: boolean } | SsoError> => {
    // Two first sign-ins of one person at once must not both add them.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cfman:sso:' || $1, 0))", [identity.subject]);
    const user = (await client.query("SELECT id, username, role FROM users WHERE sso_subject = $1 FOR UPDATE", [identity.subject])).rows[0];
    const { role } = identity;
    if (!role) {
      if (user) {
        await client.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
        await client.query("DELETE FROM mcp_tokens WHERE user_id = $1", [user.id]);
      }
      return new SsoError("no_role", "None of their Keycloak roles gives access", identity.username);
    }
    if (user) {
      if (user.role === role) return { userId: user.id, roleChanged: false };
      await client.query("UPDATE users SET role = $1, updated_at = now() WHERE id = $2", [role, user.id]);
      await clearStaffGrants(client, user.id, user.id);
      await writeAudit({ actorUserId: user.id, action: "user.role_changed", entityType: "user", entityId: user.id, details: { username: user.username, from: user.role, to: role, via: "keycloak" }, ipAddress: input.ip }, client);
      return { userId: user.id, roleChanged: true };
    }
    const username = usernameSchema.safeParse(identity.username);
    if (!username.success) return new SsoError("username_invalid", "The Keycloak username cannot be used in cfman", identity.username);
    // A user who is already here is never taken over by name: whoever controls
    // that name in Keycloak need not be the same person.
    const created = await client.query(
      "INSERT INTO users(username, role, sso_subject, must_change_password) VALUES ($1, $2, $3, false) ON CONFLICT DO NOTHING RETURNING id",
      [username.data, role, identity.subject]
    );
    if (!created.rowCount) return new SsoError("username_taken", "Another cfman user already has this username", identity.username);
    const userId = created.rows[0].id as string;
    await writeAudit({ actorUserId: userId, action: "user.created", entityType: "user", entityId: userId, details: { username: username.data, role, via: "keycloak" }, ipAddress: input.ip }, client);
    return { userId, roleChanged: false };
  });
  if (result instanceof SsoError) throw result;
  if (result.roleChanged) remoteAccessChanged();
  return result.userId;
}
