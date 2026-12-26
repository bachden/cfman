import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { writeAudit } from "../lib/audit.js";
import { BRAND_ICONS, MAX_UPLOAD_MB, MIN_UPLOAD_MB, getBranding, getPublicBaseUrlSetting, normalizePublicBaseUrl, setBranding, setMaxUploadMb, setPublicBaseUrl, getReviewChannelId, setReviewChannelId } from "../lib/app-settings.js";
import { getChannelById } from "../lib/notifications.js";
import { requireAdmin, requireAdminSession, requireUser } from "../lib/auth.js";
import { withTransaction } from "../lib/database.js";
import { isMcpEnabled, setMcpEnabled } from "../lib/mcp-access.js";
import { canOperateAnyTunnel, isStaff } from "../lib/staff-access.js";
import { fileStorageSettings } from "../lib/storage/index.js";
import { getGlobalExecutionVariables, getGlobalSecretVariables } from "../lib/execution-variables.js";
import { saveGlobalVariables, variablesUpdateSchema, withoutSecretValues } from "../lib/secret-variables.js";
import { disableCloudflareManPublicHostnameWaf, ensureCloudflareManRemoteAgentRoutes } from "../lib/route-waf.js";

const settingsSchema = z.object({
  publicBaseUrl: z.string().trim().min(1).max(500).transform((value, context) => {
    try {
      return normalizePublicBaseUrl(value);
    } catch (error) {
      context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid public base URL" });
      return z.NEVER;
    }
  })
});

const mcpSettingsSchema = z.object({ enabled: z.boolean() });
const fileStorageSettingsSchema = z.object({
  maxUploadMb: z.coerce.number().int().min(MIN_UPLOAD_MB).max(MAX_UPLOAD_MB)
});
const brandingSchema = z.object({
  icon: z.enum(BRAND_ICONS),
  title: z.string().trim().min(1).max(40),
  subtitle: z.string().trim().min(1).max(80)
});

async function settingsResponse() {
  const [publicSetting, mcpEnabled, executionVariables, secretVariables, branding, fileStorage, reviewChannelId] = await Promise.all([getPublicBaseUrlSetting(), isMcpEnabled(), getGlobalExecutionVariables(), getGlobalSecretVariables(), getBranding(), fileStorageSettings(), getReviewChannelId()]);
  return {
    ...publicSetting,
    executionVariables,
    secretVariables,
    branding,
    // Only the kind of storage and whether it is usable: the base path,
    // bucket, endpoint, and credentials stay in the service environment.
    fileStorage,
    reviewChannelId,
    mcp: {
      enabled: mcpEnabled,
      endpoint: `${publicSetting.publicBaseUrl}/mcp`
    }
  };
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settings", { preHandler: requireUser }, async (request) => {
    const settings = await settingsResponse();
    if (!isStaff(request.authUser!)) return { settings };
    // Only what the web app needs to draw itself.
    const { publicBaseUrl, configured, branding, fileStorage, mcp, executionVariables, secretVariables } = settings;
    // Global variables apply to every tunnel, so running scripts on one is
    // enough to read them; the bulk run form offers them as argument values.
    const variables = await canOperateAnyTunnel(request.authUser!) ? { executionVariables: withoutSecretValues(executionVariables, secretVariables), secretVariables } : {};
    return { settings: { publicBaseUrl, configured, branding, fileStorage, mcp, ...variables } };
  });

  app.put("/api/settings", { preHandler: requireAdmin }, async (request) => {
    const body = settingsSchema.parse(request.body);
    const publicBaseUrl = await withTransaction(async (client) => {
      const value = await setPublicBaseUrl(body.publicBaseUrl, request.authUser!.id, client);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: "settings.public_base_url_updated",
        entityType: "settings",
        entityId: "public_base_url",
        details: { publicBaseUrl: value },
        ipAddress: request.ip
      }, client);
      return value;
    });
    const newHostname = new URL(publicBaseUrl).hostname;
    await ensureCloudflareManRemoteAgentRoutes(newHostname);
    const wafResult = await disableCloudflareManPublicHostnameWaf(newHostname);
    if (wafResult.failures.length) {
      request.log.error({ failures: wafResult.failures }, "Unable to reconcile WAF on the CFMan public hostname");
    }
    return { settings: await settingsResponse() };
  });

  app.put("/api/settings/execution-variables", { preHandler: requireAdmin }, async (request) => {
    const body = variablesUpdateSchema.parse(request.body);
    return withTransaction(async (client) => {
      const saved = await saveGlobalVariables(client, body, request.authUser!.id);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: "settings.execution_variables_updated",
        entityType: "settings",
        entityId: "execution_variables",
        details: { variableNames: Object.keys(saved.variables), secretNames: saved.secrets },
        ipAddress: request.ip
      }, client);
      return saved;
    });
  });

  app.put("/api/settings/file-storage", { preHandler: requireAdmin }, async (request) => {
    const body = fileStorageSettingsSchema.parse(request.body);
    await withTransaction(async (client) => {
      await setMaxUploadMb(body.maxUploadMb, request.authUser!.id, client);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: "settings.file_storage_updated",
        entityType: "settings",
        entityId: "file_storage_max_upload_mb",
        details: { maxUploadMb: body.maxUploadMb },
        ipAddress: request.ip
      }, client);
    });
    return { fileStorage: await fileStorageSettings() };
  });

  app.put("/api/settings/review-channel", { preHandler: requireAdmin }, async (request) => {
    const { channelId } = z.object({ channelId: z.string().uuid().nullable() }).parse(request.body);
    if (channelId && !await getChannelById(channelId)) throw Object.assign(new Error("Channel not found"), { statusCode: 404 });
    await withTransaction(async (client) => {
      await setReviewChannelId(channelId, request.authUser!.id, client);
      await writeAudit({ actorUserId: request.authUser!.id, action: "settings.review_channel_updated", entityType: "settings", entityId: "script_review_channel", details: { channelId }, ipAddress: request.ip }, client);
    });
    return { reviewChannelId: channelId };
  });

  app.put("/api/settings/branding", { preHandler: requireAdmin }, async (request) => {
    const body = brandingSchema.parse(request.body);
    const branding = await withTransaction(async (client) => {
      const value = await setBranding(body, request.authUser!.id, client);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: "settings.branding_updated",
        entityType: "settings",
        entityId: "branding",
        details: value,
        ipAddress: request.ip
      }, client);
      return value;
    });
    return { branding };
  });

  app.patch("/api/settings/mcp", { preHandler: requireAdminSession }, async (request) => {
    const body = mcpSettingsSchema.parse(request.body);
    await withTransaction(async (client) => {
      await setMcpEnabled(body.enabled, request.authUser!.id, client);
      await writeAudit({
        actorUserId: request.authUser!.id,
        action: body.enabled ? "settings.mcp_enabled" : "settings.mcp_disabled",
        entityType: "settings",
        entityId: "mcp_access",
        details: { enabled: body.enabled },
        ipAddress: request.ip
      }, client);
    });
    return { settings: (await settingsResponse()).mcp };
  });
}
