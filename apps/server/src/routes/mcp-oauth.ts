import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { requireSessionAuth } from "../lib/auth.js";
import {
  answerAuthorization, authorizationServerMetadata, checkAuthorization, exchangeCode, MCP_SCOPE, OAuthError,
  protectedResourceMetadata, refreshTokens, registerClient, RESOURCE_METADATA_PATH, revokeConnection
} from "../lib/mcp-oauth.js";

const registrationSchema = z.object({
  redirect_uris: z.array(z.string().max(2_000)).min(1).max(20),
  // Shown to the user, so nothing in it may hide or reorder text.
  client_name: z.string().transform((value) => value.replace(/\p{C}/gu, "").trim().slice(0, 80)).optional()
});

const authorizationSchema = z.object({
  response_type: z.literal("code"),
  client_id: z.uuid(),
  redirect_uri: z.string().max(2_000),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(4_000).optional(),
  resource: z.string().max(2_000).optional()
}).transform((value) => ({
  clientId: value.client_id,
  redirectUri: value.redirect_uri,
  codeChallenge: value.code_challenge,
  state: value.state,
  resource: value.resource
}));

const secret = z.string().min(1).max(500);
const resource = z.string().max(2_000).optional();
const codeGrantSchema = z.object({ code: secret, client_id: z.uuid(), code_verifier: z.string().min(43).max(128), redirect_uri: z.string().max(2_000).optional(), resource });
const refreshGrantSchema = z.object({ refresh_token: secret, client_id: z.uuid(), resource });

function parse<T>(schema: z.ZodType<T>, value: unknown, code: "invalid_request" | "invalid_client_metadata" = "invalid_request"): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new OAuthError(code, `${issue?.path.join(".") || "request"}: ${issue?.message ?? "invalid"}`);
}

export async function mcpOAuthRoutes(app: FastifyInstance): Promise<void> {
  const limited = (max: number) => ({ rateLimit: { max, timeWindow: "1 minute" } });

  // Clients look under the path of the resource first, then at the root.
  for (const path of [RESOURCE_METADATA_PATH, "/.well-known/oauth-protected-resource"]) app.get(path, protectedResourceMetadata);
  app.get("/.well-known/oauth-authorization-server", authorizationServerMetadata);

  // For the consent page. The session cookie is needed, and a JSON body, which
  // no other site can send here.
  const asUser = { preHandler: requireSessionAuth };
  const asPageError = (error: unknown): never => {
    throw error instanceof OAuthError ? Object.assign(new Error(error.message), { statusCode: error.code === "temporarily_unavailable" ? 409 : 400 }) : error;
  };
  app.get("/api/oauth/authorize", asUser, async (request) => {
    try {
      const input = parse(authorizationSchema, request.query);
      const { clientName } = await checkAuthorization(input);
      const url = new URL(input.redirectUri);
      return { clientName, redirectTarget: /^https?:$/.test(url.protocol) ? url.host : `${url.protocol}//${url.host}` };
    } catch (error) {
      return asPageError(error);
    }
  });
  app.post("/api/oauth/authorize", asUser, async (request) => {
    const { approve, request: query } = z.object({ approve: z.boolean(), request: z.record(z.string(), z.string()) }).parse(request.body);
    try {
      return { redirectTo: await answerAuthorization(parse(authorizationSchema, query), approve, request.authUser!.sessionId!) };
    } catch (error) {
      return asPageError(error);
    }
  });

  // What the clients call themselves. In a scope of its own, so that only
  // these routes take a form body: anywhere else it would let other sites post.
  await app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
    scope.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });
    const answer = async (reply: FastifyReply, work: () => Promise<unknown>) => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        return reply.code(error.status).send({ error: error.code, error_description: error.message });
      }
    };

    scope.post("/api/oauth/register", { config: limited(20) }, async (request, reply) => answer(reply, async () => {
      const body = parse(registrationSchema, request.body, "invalid_client_metadata");
      const name = body.client_name || "MCP client";
      const client = await registerClient({ name, redirectUris: body.redirect_uris });
      reply.code(201);
      return {
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        client_name: name,
        redirect_uris: body.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: MCP_SCOPE
      };
    }));

    scope.post("/api/oauth/token", { config: limited(60) }, async (request, reply) => answer(reply, async () => {
      const { grant_type: grantType } = parse(z.object({ grant_type: z.string() }), request.body);
      if (grantType === "authorization_code") {
        const body = parse(codeGrantSchema, request.body);
        return exchangeCode({ code: body.code, clientId: body.client_id, codeVerifier: body.code_verifier, redirectUri: body.redirect_uri, resource: body.resource, ip: request.ip });
      }
      if (grantType === "refresh_token") {
        const body = parse(refreshGrantSchema, request.body);
        return refreshTokens({ refreshToken: body.refresh_token, clientId: body.client_id, resource: body.resource, ip: request.ip });
      }
      throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    }));

    scope.post("/api/oauth/revoke", { config: limited(60) }, async (request, reply) => answer(reply, async () => {
      await revokeConnection(parse(z.object({ token: secret }), request.body).token, request.ip);
      return {};
    }));
  });
}
