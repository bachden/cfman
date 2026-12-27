import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { getPublicBaseUrl } from "./app-settings.js";
import { writeAudit } from "./audit.js";
import { pool, withTransaction } from "./database.js";
import { isMcpEnabled } from "./mcp-access.js";
import { createOpaqueToken, hashToken } from "./security.js";
import { SSO_USER_ALLOWED } from "./sso.js";

// cfman is its own OAuth 2.1 authorization server for /mcp, so that whoever can
// sign in here, with a password or through Keycloak, can connect a client.
// Clients register themselves and hold no secret: PKCE ties a code to whoever
// asked for it.

export const MCP_SCOPE = "mcp";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

const CODE_SECONDS = 60;
const ACCESS_TOKEN_SECONDS = 60 * 60;
// Starts again at every refresh, so only a client nobody uses has to reconnect.
const CONNECTION_DAYS = 30;
// A client whose answer got lost, or two windows of one client refreshing at
// once, send a refresh token twice. Later than this it counts as stolen.
const REFRESH_REUSE_SECONDS = 60;
const UNUSED_CLIENT_DAYS = 90;

export type OAuthErrorCode =
  | "invalid_request" | "invalid_client" | "invalid_client_metadata" | "invalid_redirect_uri"
  | "invalid_grant" | "invalid_target" | "unsupported_grant_type" | "temporarily_unavailable";

export class OAuthError extends Error {
  constructor(public readonly code: OAuthErrorCode, message: string) {
    super(message);
  }
  get status(): number {
    return this.code === "invalid_client" ? 401 : this.code === "temporarily_unavailable" ? 503 : 400;
  }
}

export async function protectedResourceMetadata() {
  const base = await getPublicBaseUrl();
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "CFMan MCP"
  };
}

export async function authorizationServerMetadata() {
  const base = await getPublicBaseUrl();
  return {
    issuer: base,
    // A page of the web app, which asks the user.
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    revocation_endpoint: `${base}/api/oauth/revoke`,
    scopes_supported: [MCP_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true
  };
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// The consent page navigates to the redirect URI, so none may run or read
// anything in the browser. Other schemes belong to desktop apps.
const FORBIDDEN_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:", "filesystem:", "about:", "view-source:", "ws:", "wss:", "ftp:"];

export function isAllowedRedirectUri(value: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\/[\x21-\x7e]+$/i.test(value) || value.includes("#") || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || FORBIDDEN_SCHEMES.includes(url.protocol)) return false;
  return url.protocol !== "http:" || LOOPBACK_HOSTS.includes(url.hostname);
}

/** Exactly as registered, except that a client on this computer may listen on any port. */
function matchesRedirectUri(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  if (!isAllowedRedirectUri(requested)) return false;
  const [one, other] = [new URL(registered), new URL(requested)];
  if (one.protocol !== "http:" || !LOOPBACK_HOSTS.includes(one.hostname)) return false;
  one.port = other.port;
  return one.href === other.href;
}

async function requireMcpEnabled(): Promise<void> {
  if (!(await isMcpEnabled())) throw new OAuthError("temporarily_unavailable", "The MCP server is off");
}

async function checkResource(resource: string | undefined): Promise<void> {
  const expected = `${await getPublicBaseUrl()}/mcp`;
  if (resource !== undefined && resource.replace(/\/$/, "") !== expected) {
    throw new OAuthError("invalid_target", `The only resource here is ${expected}`);
  }
}

export async function registerClient(input: { name: string; redirectUris: string[] }): Promise<{ id: string; createdAt: Date }> {
  await requireMcpEnabled();
  if (!input.redirectUris.every(isAllowedRedirectUri)) {
    throw new OAuthError("invalid_redirect_uri", "A redirect URI must use HTTPS, HTTP on this computer, or the scheme of an app");
  }
  // Anybody can register, so what never came to anything does not stay.
  await pool.query(
    `DELETE FROM mcp_oauth_clients c
      WHERE c.last_used_at < now() - make_interval(days => $1)
        AND NOT EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.oauth_client_id = c.id)`,
    [UNUSED_CLIENT_DAYS]
  );
  const result = await pool.query(
    `INSERT INTO mcp_oauth_clients(name, redirect_uris) VALUES ($1, $2) RETURNING id, created_at AS "createdAt"`,
    [input.name, input.redirectUris]
  );
  return result.rows[0];
}

export type AuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string | undefined;
  resource?: string | undefined;
};

/** Throws unless the user may be asked about this request, and sent back to where it says. */
export async function checkAuthorization(input: AuthorizationRequest): Promise<{ clientName: string }> {
  await requireMcpEnabled();
  const client = (await pool.query("SELECT name, redirect_uris FROM mcp_oauth_clients WHERE id = $1", [input.clientId])).rows[0];
  if (!client) throw new OAuthError("invalid_client", "This client is not registered here any more. Remove the server from it, add it again, and reconnect");
  if (!(client.redirect_uris as string[]).some((uri) => matchesRedirectUri(uri, input.redirectUri))) {
    throw new OAuthError("invalid_redirect_uri", "The client asked to be answered at an address it did not register");
  }
  await checkResource(input.resource);
  return { clientName: client.name };
}

/** Where to send the browser with the user's answer. */
export async function answerAuthorization(input: AuthorizationRequest, approved: boolean, sessionId: string): Promise<string> {
  await checkAuthorization(input);
  const url = new URL(input.redirectUri);
  if (approved) {
    const code = createOpaqueToken();
    await pool.query("DELETE FROM mcp_oauth_codes WHERE expires_at <= now()");
    await pool.query(
      `INSERT INTO mcp_oauth_codes(code_hash, client_id, session_id, redirect_uri, code_challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))`,
      [hashToken(code), input.clientId, sessionId, input.redirectUri, input.codeChallenge, CODE_SECONDS]
    );
    url.searchParams.set("code", code);
  } else {
    url.searchParams.set("error", "access_denied");
  }
  if (input.state !== undefined) url.searchParams.set("state", input.state);
  url.searchParams.set("iss", await getPublicBaseUrl());
  return url.href;
}

export type TokenResponse = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };

async function issueTokens(client: PoolClient, connectionId: string): Promise<TokenResponse> {
  const accessToken = `cfman_mcp_at_${createOpaqueToken()}`;
  const refreshToken = `cfman_mcp_rt_${createOpaqueToken()}`;
  await client.query("DELETE FROM mcp_oauth_tokens WHERE mcp_token_id = $1 AND expires_at <= now()", [connectionId]);
  await client.query(
    `INSERT INTO mcp_oauth_tokens(token_hash, mcp_token_id, kind, expires_at)
     VALUES ($1, $3, 'access', now() + make_interval(secs => $4)), ($2, $3, 'refresh', now() + make_interval(days => $5))`,
    [hashToken(accessToken), hashToken(refreshToken), connectionId, ACCESS_TOKEN_SECONDS, CONNECTION_DAYS]
  );
  return { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_SECONDS, refresh_token: refreshToken, scope: MCP_SCOPE };
}

export async function exchangeCode(input: {
  code: string;
  clientId: string;
  codeVerifier: string;
  redirectUri?: string | undefined;
  resource?: string | undefined;
  ip: string;
}): Promise<TokenResponse> {
  await requireMcpEnabled();
  await checkResource(input.resource);
  // Outside the transaction: a code is spent even when what came with it is wrong.
  const code = (await pool.query(
    `DELETE FROM mcp_oauth_codes WHERE code_hash = $1
     RETURNING client_id AS "clientId", session_id AS "sessionId", redirect_uri AS "redirectUri", code_challenge AS "codeChallenge", expires_at > now() AS valid`,
    [hashToken(input.code)]
  )).rows[0];
  const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
  if (!code?.valid || code.clientId !== input.clientId || code.codeChallenge !== challenge
    || (input.redirectUri !== undefined && code.redirectUri !== input.redirectUri)) {
    throw new OAuthError("invalid_grant", "The code is invalid, expired, or was issued to another client");
  }
  return withTransaction(async (client) => {
    // Locked, so that a password reset cannot slip in between and miss the new connection.
    const user = (await client.query(
      `SELECT u.id FROM users u JOIN sessions s ON s.user_id = u.id
        WHERE s.id = $1 AND s.expires_at > now() AND ${SSO_USER_ALLOWED} FOR UPDATE OF u, s`,
      [code.sessionId]
    )).rows[0];
    if (!user) throw new OAuthError("invalid_grant", "The session that approved this has ended");
    const registered = (await client.query("UPDATE mcp_oauth_clients SET last_used_at = now() WHERE id = $1 RETURNING name", [input.clientId])).rows[0];
    if (!registered) throw new OAuthError("invalid_client", "Unknown client");
    // Connecting again replaces what this client had.
    await client.query("DELETE FROM mcp_tokens WHERE user_id = $1 AND oauth_client_id = $2", [user.id, input.clientId]);
    const connection = (await client.query(
      `INSERT INTO mcp_tokens(user_id, name, oauth_client_id, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING id`,
      [user.id, registered.name, input.clientId, CONNECTION_DAYS]
    )).rows[0];
    await writeAudit({ actorUserId: user.id, action: "mcp_token.created", entityType: "mcp_token", entityId: connection.id, details: { name: registered.name, via: "oauth", redirectUri: code.redirectUri }, ipAddress: input.ip }, client);
    return issueTokens(client, connection.id);
  });
}

export async function refreshTokens(input: { refreshToken: string; clientId: string; resource?: string | undefined; ip: string }): Promise<TokenResponse> {
  await requireMcpEnabled();
  await checkResource(input.resource);
  const hash = hashToken(input.refreshToken);
  // Failures are returned rather than thrown: a rollback would undo the revocation.
  const result = await withTransaction(async (client): Promise<TokenResponse | OAuthError> => {
    const connection = (await client.query(
      `SELECT t.id, t.name, t.user_id AS "userId", ${SSO_USER_ALLOWED} AS allowed
         FROM mcp_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.id = (SELECT mcp_token_id FROM mcp_oauth_tokens WHERE token_hash = $1 AND kind = 'refresh')
          AND t.oauth_client_id = $2 AND t.expires_at > now()
        FOR UPDATE OF t`,
      [hash, input.clientId]
    )).rows[0];
    // Read after the lock, so that of two requests the second sees what the first did.
    const token = connection && (await client.query(
      `SELECT used_at IS NOT NULL AND used_at < now() - make_interval(secs => $2) AS reused
         FROM mcp_oauth_tokens WHERE token_hash = $1 AND expires_at > now()`,
      [hash, REFRESH_REUSE_SECONDS]
    )).rows[0];
    if (!token) return new OAuthError("invalid_grant", "The refresh token is invalid or expired");
    if (token.reused) {
      await client.query("DELETE FROM mcp_tokens WHERE id = $1", [connection.id]);
      await writeAudit({ actorUserId: connection.userId, action: "mcp_token.deleted", entityType: "mcp_token", entityId: connection.id, details: { name: connection.name, via: "oauth", reason: "refresh_token_reused" }, ipAddress: input.ip }, client);
      return new OAuthError("invalid_grant", "The refresh token was already used, so the connection was closed");
    }
    // Not invalid_grant: the connection works again once SSO is back on.
    if (!connection.allowed) return new OAuthError("temporarily_unavailable", "Signing in with Keycloak is turned off");
    await client.query("UPDATE mcp_oauth_tokens SET used_at = COALESCE(used_at, now()) WHERE token_hash = $1", [hash]);
    await client.query("UPDATE mcp_tokens SET expires_at = now() + make_interval(days => $2) WHERE id = $1", [connection.id, CONNECTION_DAYS]);
    await client.query("UPDATE mcp_oauth_clients SET last_used_at = now() WHERE id = $1", [input.clientId]);
    return issueTokens(client, connection.id);
  });
  if (result instanceof OAuthError) throw result;
  return result;
}

/** Ends the whole connection, whichever of its tokens is given. */
export async function revokeConnection(token: string, ip: string): Promise<void> {
  await withTransaction(async (client) => {
    const connection = (await client.query(
      `DELETE FROM mcp_tokens WHERE id = (SELECT mcp_token_id FROM mcp_oauth_tokens WHERE token_hash = $1 AND expires_at > now())
       RETURNING id, name, user_id AS "userId"`,
      [hashToken(token)]
    )).rows[0];
    if (connection) {
      await writeAudit({ actorUserId: connection.userId, action: "mcp_token.deleted", entityType: "mcp_token", entityId: connection.id, details: { name: connection.name, via: "oauth" }, ipAddress: ip }, client);
    }
  });
}
