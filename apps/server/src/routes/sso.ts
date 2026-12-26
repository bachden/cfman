import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { writeAudit } from "../lib/audit.js";
import { createSession, requireOwnerSession, sessionCookieOptions } from "../lib/auth.js";
import { withTransaction } from "../lib/database.js";
import { encryptSecret } from "../lib/security.js";
import { discoverProvider, finishSsoSignIn, getSsoSettings, normalizeIssuerUrl, ROLE_SOURCES, SsoError, ssoRedirectUri, startSsoSignIn } from "../lib/sso.js";

// A page of the web app: it closes the window Keycloak was opened in.
const DONE_PATH = "/sso/done";
const ATTEMPT_COOKIE = "cfman_sso";
// Lax, unlike the session cookie: it has to come along when Keycloak sends the
// browser back.
const attemptCookieOptions = { ...sessionCookieOptions(), path: "/api/auth/sso", sameSite: "lax" as const };

const roleName = z.string().trim().min(1).max(255);
const updateSchema = z.object({
  enabled: z.boolean(),
  // Empty clears it.
  issuerUrl: z.string().trim().max(500).transform((value, context) => {
    try {
      return value && normalizeIssuerUrl(value);
    } catch (error) {
      context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid realm URL" });
      return z.NEVER;
    }
  }),
  clientId: z.string().trim().max(255),
  clientSecret: z.string().trim().min(1).max(1_000),
  roleSource: z.enum(ROLE_SOURCES),
  adminRole: roleName,
  staffRole: roleName
}).partial();

const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

async function settingsResponse() {
  const { clientSecretEncrypted, ...settings } = await getSsoSettings();
  return { settings: { ...settings, hasClientSecret: clientSecretEncrypted !== null, redirectUri: await ssoRedirectUri() } };
}

export async function ssoRoutes(app: FastifyInstance): Promise<void> {
  const limited = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  // Read by the sign-in page, so it says only that and where people will be sent.
  app.get("/api/auth/sso", async () => {
    const { enabled, issuerUrl } = await getSsoSettings();
    return { enabled, host: enabled ? new URL(issuerUrl).host : null };
  });

  app.get("/api/auth/sso/start", limited, async (request, reply) => {
    try {
      const { url, attempt, expiresAt } = await startSsoSignIn();
      return reply.setCookie(ATTEMPT_COOKIE, attempt, { ...attemptCookieOptions, expires: expiresAt }).redirect(url);
    } catch (error) {
      if (!(error instanceof SsoError)) throw error;
      request.log.warn({ reason: error.message }, "Unable to start an SSO sign-in");
      return reply.redirect(`${DONE_PATH}?error=${error.code}`);
    }
  });

  app.get("/api/auth/sso/callback", limited, async (request, reply) => {
    const text = z.string().optional().catch(undefined);
    const query = z.object({ state: text, code: text, error: text }).parse(request.query);
    reply.clearCookie(ATTEMPT_COOKIE, attemptCookieOptions);
    try {
      const userId = await finishSsoSignIn({ ...query, cookie: request.cookies[ATTEMPT_COOKIE], ip: request.ip });
      await createSession(userId, request, reply);
      await writeAudit({ actorUserId: userId, action: "auth.login", entityType: "user", entityId: userId, details: { via: "keycloak" }, ipAddress: request.ip });
      return reply.redirect(DONE_PATH);
    } catch (error) {
      if (!(error instanceof SsoError)) throw error;
      // Anybody can request this address, so what did not begin here is not worth a record.
      if (error.code !== "expired" && error.code !== "cancelled") {
        await writeAudit({ action: "auth.login_failed", entityType: "user", ...(error.username ? { entityId: error.username } : {}), details: { via: "keycloak", reason: error.message }, ipAddress: request.ip });
      }
      return reply.redirect(`${DONE_PATH}?error=${error.code}`);
    }
  });

  app.get("/api/settings/sso", { preHandler: requireOwnerSession }, settingsResponse);

  app.patch("/api/settings/sso", { preHandler: requireOwnerSession }, async (request) => {
    const patch = updateSchema.parse(request.body);
    const { clientSecretEncrypted, ...current } = await getSsoSettings();
    const next = { ...current, ...patch };
    if (next.adminRole === next.staffRole) throw invalid("Admin and staff need different Keycloak roles");
    if (next.enabled) {
      if (!next.issuerUrl || !next.clientId || !(patch.clientSecret || clientSecretEncrypted)) {
        throw invalid("SSO needs a realm URL, a client ID, and a client secret");
      }
      // Turning it off, or renaming a role, must work while Keycloak is down.
      if (!current.enabled || next.issuerUrl !== current.issuerUrl) {
        await discoverProvider(next.issuerUrl, true).catch((error: Error) => { throw invalid(error.message); });
      }
    }
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE sso_settings SET enabled = $1, issuer_url = $2, client_id = $3, client_secret_encrypted = $4,
                role_source = $5, admin_role = $6, staff_role = $7, updated_by = $8, updated_at = now()`,
        [next.enabled, next.issuerUrl, next.clientId, patch.clientSecret ? encryptSecret(patch.clientSecret) : clientSecretEncrypted, next.roleSource, next.adminRole, next.staffRole, request.authUser!.id]
      );
      const { clientSecret, ...changes } = patch;
      await writeAudit({ actorUserId: request.authUser!.id, action: "settings.sso_updated", entityType: "settings", entityId: "sso", details: { ...changes, ...(clientSecret ? { clientSecretChanged: true } : {}) }, ipAddress: request.ip }, client);
    });
    return settingsResponse();
  });
}
