import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { automationScriptToolDescription } from "../lib/automation/context.js";
import { FILE_HELPER_DOCS } from "../lib/storage/script-helpers.js";
import { FILE_STORAGE_SCRIPT_VARIABLES } from "../lib/storage/index.js";
import { uploadCommand } from "../lib/remote-files/client-commands.js";
import { DEFAULT_UPLOAD_URL_SECONDS, MAX_UPLOAD_URL_SECONDS } from "../lib/storage/upload-urls.js";
import { variablesUpdateSchema } from "../lib/secret-variables.js";
import { argumentBindingsSchema, scriptArgumentsSchema } from "../lib/execution-variables.js";
import { requireMcpAuth } from "../lib/auth.js";

type ToolShape = z.ZodRawShape;
type ApiHandler<T extends ToolShape> = (args: z.infer<z.ZodObject<T>>) => Promise<unknown>;

class McpApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly fields?: unknown) {
    super(message);
  }
}

async function callApi(
  app: FastifyInstance,
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
): Promise<unknown> {
  const response = await app.inject({
    method,
    url: path,
    headers: {
      authorization: `Bearer ${token}`,
      host: "localhost",
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) })
  });
  if (response.statusCode === 204) return { success: true };
  const payload = response.body ? JSON.parse(response.body) : {};
  if (response.statusCode >= 400) throw new McpApiError(response.statusCode, payload.error ?? "API request failed", payload.fields);
  return payload;
}

const NON_ASCII_PATTERN = /[^\x00-\x7F]/;

// Windows PowerShell 5.1's ConsoleHost, when fully headless (no console at all, as with the
// command agent's redirected child processes), fixes its output encoding at process startup and
// cannot be changed from inside a script - non-ASCII bytes get replaced with '?' in captured
// stdout/stderr. Unix targets decode with explicit UTF-8 and are unaffected.
function scriptEncodingWarning(content: string | undefined): string | undefined {
  if (!content || !NON_ASCII_PATTERN.test(content)) return undefined;
  return "This script contains non-ASCII characters (accented letters, symbols, emoji). On a Windows PowerShell target, a console-encoding limitation in headless execution can render these as '?' in captured stdout/stderr; Unix/bash targets are unaffected. Prefer plain ASCII in output text where exact rendering matters.";
}

async function withEncodingWarning(resultPromise: Promise<unknown>, content: string | undefined): Promise<unknown> {
  const result = await resultPromise;
  const warning = scriptEncodingWarning(content);
  if (!warning) return result;
  if (result && typeof result === "object" && !Array.isArray(result)) return { ...result, warning };
  return { data: result, warning };
}

type IdentifierReference = { path: string; value: string };

function collectIdentifierReferences(input: unknown, response: unknown): IdentifierReference[] {
  const references: IdentifierReference[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const itemPath = path ? `${path}.${key}` : key;
      if ((key === "id" || /Id$/.test(key)) && typeof item === "string" && item.length > 0) {
        const signature = `${itemPath}:${item}`;
        if (!seen.has(signature)) {
          references.push({ path: itemPath, value: item });
          seen.add(signature);
        }
      }
      visit(item, itemPath);
    }
  };
  visit(input, "input");
  visit(response, "response");
  return references;
}

function toolText(value: unknown, input: unknown, isError = false): CallToolResult {
  const payload = {
    data: value,
    references: collectIdentifierReferences(input, value)
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

const routeSchema = z.object({
  kind: z.enum(["service", "command_agent"]).default("service"),
  path: z.string().min(1).describe("Ingress path beginning with /"),
  serviceUrl: z.string().optional().describe("HTTP/HTTPS origin; omit or use an empty string for command_agent routes")
});
const publicationSchema = z.object({
  suffix: z.string().default("").describe("Subdomain suffix; empty creates the tunnel's primary hostname. Ignored when customLabel is set."),
  customLabel: z.string().optional().describe("Full subdomain label used verbatim instead of the tunnel-id-derived suffix, e.g. \"cfman\" for cfman.example.com"),
  routes: z.array(routeSchema).min(1)
});
const mcpNameFilterFields = {
  name: z.string().trim().min(1).max(160).optional().describe("Resource name to match case-insensitively"),
  nameMatch: z.enum(["exact", "ilike", "regex"]).default("ilike").describe("Name matching mode: whole name, substring ILIKE pattern, or PostgreSQL regular expression")
};

function setNameFilterParams(
  params: URLSearchParams,
  args: { name?: string | undefined; nameMatch: "exact" | "ilike" | "regex" }
): void {
  if (!args.name) return;
  params.set("name", args.name);
  params.set("nameMatch", args.nameMatch);
}

const channelKeyField = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/)
  .describe("Stable lowercase key used by every reference to this record; it cannot be changed later");

const automationScheduleField = z.object({
  cron: z.string().min(1).max(200).describe("Five-field cron expression (minute hour day-of-month month day-of-week), or six fields with seconds first"),
  timezone: z.string().min(1).max(80).optional().describe("IANA time zone the expression is written in; defaults to the server's")
}).describe("When the rule's script runs");

const automationScriptField = z
  .string()
  .min(1)
  .max(262_144)
  .describe(automationScriptToolDescription());

// The full contract is spelled out once, on the create tool; repeating all of
// it here would double the size of the tool list for the same text.
const automationScriptUpdateField = z
  .string()
  .min(1)
  .max(262_144)
  .describe("The rule's new script, under the same contract as scriptSource on cfman_create_automation_rule; call cfman_get_automation_capabilities for the full call list and TypeScript declarations. A script that differs from the current version is saved as a new version.");

// Built from the same constants the helpers themselves are generated from, so
// an agent writing a tunnel script is told exactly what cfman will prepend to
// it rather than a prose summary that can drift from the real functions.
const tunnelScriptFileStoreDescription = [
  "Every script cfman dispatches to a machine gets these file-store functions prepended, so a script addresses a file by its storage path and never builds a URL or an auth header. They are the same paths cfman_list_files shows, whichever storage driver is configured.",
  ...FILE_HELPER_DOCS.map((helper) => `- ${helper.signature}\n  ${helper.description}`),
  "They are built on these injected variables, which a script can also use directly:",
  ...FILE_STORAGE_SCRIPT_VARIABLES.map((variable) => `- ${variable.name}: ${variable.description}`),
  "A machine reads the whole store but writes only inside CFMAN_FILES_UPLOAD_ROOT."
].join("\n");

const automationRuleToolDescription = "Create a scheduled rule: a cron timer runs one script that does everything the rule does. The script is saved as version 1, and every later edit adds a version. Read cfman_get_automation_capabilities first.";

function registerApiTool<T extends ToolShape>(
  server: McpServer,
  app: FastifyInstance,
  token: string,
  name: string,
  description: string,
  inputSchema: T,
  handler: ApiHandler<T>
): void {
  const callback = async (args: z.infer<z.ZodObject<T>>): Promise<CallToolResult> => {
    try {
      return toolText(await handler(args), args);
    } catch (error) {
      if (error instanceof McpApiError) {
        return toolText({ error: error.message, status: error.status, fields: error.fields }, args, true);
      }
      return toolText({ error: error instanceof Error ? error.message : "MCP tool failed" }, args, true);
    }
  };
  // The SDK's Zod 3/4 compatibility type is wider than this helper's concrete Zod 4 shape.
  server.registerTool(name, { description, inputSchema }, callback as never);
}

function createMcpServer(app: FastifyInstance, token: string): McpServer {
  const server = new McpServer(
    { name: "cfman", version: "0.1.0" },
    {
      instructions: "CFMan MCP exposes the same operations as the web UI, limited to what the user the bearer token belongs to may do: staff reach only the tunnels they were given, up to the accessLevel each tunnel reports (view: read; operate: also run approved scripts and cancel their own runs; full: also inline scripts, file transfer, enrollment and unenrollment, connectivity, WAF, tunnel variables, and maintenance, but not deleting the tunnel), the script library, and the file store, which they read in full but write only in the folders cfman_list_files reports as writeFolders. Some staff may also maintain tunnels they can operate (upgrade, diagnose, retry RDP and SSH) or read automation rules and runs. Any other tool answers that only an administrator can do it. What staff change in the script library waits for an administrator, who approves it in the web UI; no tool can approve it. Use read tools before mutating tools. Tunnel deletion still requires preflight checks and, when needed, the exact display name confirmation. MCP bearer tokens are credentials; never include them in logs or tool arguments.",
      capabilities: { logging: {} }
    }
  );

  registerApiTool(server, app, token, "cfman_get_dashboard", "Read dashboard statistics, account capacity, recent tunnels, and recent activity.", {}, () => callApi(app, token, "GET", "/api/dashboard"));
  registerApiTool(server, app, token, "cfman_get_settings", "Read public base URL and MCP server metadata without returning the MCP secret.", {}, () => callApi(app, token, "GET", "/api/settings"));
  registerApiTool(server, app, token, "cfman_list_accounts", "List the Cloudflare account pool, zones, tunnel limits, and allocated tunnels, optionally filtering account names case-insensitively.", {
    ...mcpNameFilterFields
  }, (args) => {
    const params = new URLSearchParams();
    setNameFilterParams(params, args);
    return callApi(app, token, "GET", `/api/accounts?${params}`);
  });
  registerApiTool(server, app, token, "cfman_validate_cloudflare_token", "Validate a Cloudflare API token before adding or replacing an account.", {
    cfAccountId: z.string().min(1),
    apiToken: z.string().min(1)
  }, (args) => callApi(app, token, "POST", "/api/accounts/validate-token", args));
  registerApiTool(server, app, token, "cfman_list_tenant_codes", "List every distinct tenant code assigned to at least one tunnel, sorted alphabetically. Use to populate a tenant-code picker before filtering tunnels.", {}, () => callApi(app, token, "GET", "/api/tunnels/tenant-codes"));
  registerApiTool(server, app, token, "cfman_list_tunnels", "List tunnels with display-name, tenant-code, tunnel-status, enrollment-status, broad search, and pagination filters.", {
    ...mcpNameFilterFields,
    name: z.string().trim().min(1).max(160).optional().describe("Matches tunnel display name or tunnel code, case-insensitively"),
    search: z.string().optional(),
    tenantCode: z.string().optional().describe("Case-insensitive tenant code substring"),
    status: z.string().optional().describe("Backward-compatible alias for enrollment status"),
    cfTunnelStatus: z.string().optional(),
    enrollmentStatus: z.string().optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(100).default(25)
  }, (args) => {
    const params = new URLSearchParams();
    setNameFilterParams(params, args);
    if (args.search) params.set("search", args.search);
    if (args.tenantCode) params.set("tenantCode", args.tenantCode);
    if (args.status) params.set("status", args.status);
    if (args.cfTunnelStatus) params.set("cfTunnelStatus", args.cfTunnelStatus);
    if (args.enrollmentStatus) params.set("enrollmentStatus", args.enrollmentStatus);
    params.set("page", String(args.page));
    params.set("pageSize", String(args.pageSize));
    return callApi(app, token, "GET", `/api/tunnels?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_tunnel", "Read a complete tunnel detail including connectivity, enrollments, command agent, and script execution history.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}`));
  registerApiTool(server, app, token, "cfman_get_tunnel_enrollment_history", "Read paginated enrollment history for one tunnel, including machine identity, lifecycle status, installer state, unenrollment state, and log counts.", {
    tunnelId: z.string().uuid(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(50).default(10)
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/enrollments?page=${args.page}&pageSize=${args.pageSize}`));
  registerApiTool(server, app, token, "cfman_get_tunnel_delete_preflight", "Check every condition that must be resolved before deleting a tunnel.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/delete-preflight`));
  registerApiTool(server, app, token, "cfman_get_enrollment_logs", "Read enrollment, unenrollment, and grouped diagnostic-run logs for one enrollment, including active diagnostic status.", {
    tunnelId: z.string().uuid(),
    enrollmentId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/enrollments/${args.enrollmentId}/logs`));
  registerApiTool(server, app, token, "cfman_issue_tunnel_diagnostic", "Create a tracked diagnostic run for the tunnel's active enrollment and return platform-specific commands. The run appears as a separate section in enrollment logs.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/diagnose`));
  const upgradeVersionField = z.string().optional().describe("cloudflared only: a release such as 2026.7.2, or \"latest\". Defaults to the version this server is configured with. The command agent always upgrades to the version this server ships.");
  const upgradeForceField = z.boolean().default(false).describe("Install again even when the recorded version already matches");
  registerApiTool(server, app, token, "cfman_upgrade_tunnel_component", "Upgrade the command agent or cloudflared on one enrolled machine, through its command agent, without a new enrollment. The tunnel or agent is interrupted for some seconds. The machine checks the new version and puts the previous one back when it does not work. Returns as soon as the machine accepted the upgrade; follow the result with cfman_get_tunnel_upgrades. cfman_get_tunnel shows installed and target versions under components.", {
    tunnelId: z.string().uuid(),
    component: z.enum(["command_agent", "cloudflared"]),
    version: upgradeVersionField,
    force: upgradeForceField
  }, ({ tunnelId, ...body }) => callApi(app, token, "POST", `/api/tunnels/${tunnelId}/upgrades`, body));
  registerApiTool(server, app, token, "cfman_bulk_upgrade_tunnel_component", "Start the same upgrade as cfman_upgrade_tunnel_component on up to 100 machines. Try it on one machine first. Each result says whether that machine accepted the upgrade.", {
    tunnelIds: z.array(z.string().uuid()).min(1).max(100),
    component: z.enum(["command_agent", "cloudflared"]),
    version: upgradeVersionField,
    force: upgradeForceField
  }, (args) => callApi(app, token, "POST", "/api/tunnels/upgrades/bulk", args));
  registerApiTool(server, app, token, "cfman_get_tunnel_upgrades", "Read a tunnel's latest command agent and cloudflared upgrades with their status (scheduled, running, succeeded, rolled_back, failed, timed_out), steps, and error.", {
    tunnelId: z.string().uuid(),
    limit: z.number().int().min(1).max(50).default(10)
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/upgrades?limit=${args.limit}`));
  registerApiTool(server, app, token, "cfman_list_scripts", "List saved scripts with pagination, execution statistics, and optional platform and case-insensitive name filters. latestVersion and latestVersionId are the newest approved version, null when none was approved yet; pendingVersionCount says how many wait for an administrator.", {
    ...mcpNameFilterFields,
    platform: z.enum(["windows", "unix"]).optional(),
    archived: z.boolean().default(false).describe("true lists the archived scripts instead"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(100).default(50)
  }, (args) => {
    const params = new URLSearchParams({ page: String(args.page), pageSize: String(args.pageSize), archived: String(args.archived) });
    setNameFilterParams(params, args);
    if (args.platform) params.set("platform", args.platform);
    return callApi(app, token, "GET", `/api/scripts?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_script", "Read a saved script and all immutable versions including source content, each with its reviewStatus (pending, approved, or rejected) and reviewNote, plus the last request to change or archive the script.", {
    scriptId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/scripts/${args.scriptId}`));
  registerApiTool(server, app, token, "cfman_get_script_execution_history", "Read paginated executions anchored to a saved script and optionally one immutable version. Results include tunnel, enrollment, execution, script-version, output, status, and timing identifiers.", {
    scriptId: z.string().uuid(),
    version: z.number().int().min(1).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(50).default(10)
  }, (args) => {
    const params = new URLSearchParams({ page: String(args.page), pageSize: String(args.pageSize) });
    if (args.version) params.set("version", String(args.version));
    return callApi(app, token, "GET", `/api/scripts/${args.scriptId}/executions?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_bulk_script_executions", "Read grouped bulk executions for a saved script, including run-level statistics and filtered per-tunnel logs.", {
    scriptId: z.string().uuid(),
    runId: z.string().uuid().optional(),
    status: z.enum(["scheduled", "running", "succeeded", "failed", "timed_out", "cancelled"]).optional(),
    tunnelId: z.string().uuid().optional(),
    tunnelSearch: z.string().trim().max(120).optional().describe("Case-insensitive substring across tunnel display name, tenant code, and tunnel code"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(100).default(25)
  }, (args) => {
    const { scriptId, runId, ...query } = args;
    const params = new URLSearchParams({ page: String(query.page), pageSize: String(query.pageSize) });
    if (query.status) params.set("status", query.status);
    if (query.tunnelId) params.set("tunnelId", query.tunnelId);
    if (query.tunnelSearch) params.set("tunnelSearch", query.tunnelSearch);
    return callApi(app, token, "GET", `/api/scripts/${scriptId}/bulk-executions${runId ? `/${runId}` : ""}?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_tunnel_execution_history", "Read paginated command execution history for one tunnel, including saved and inline script snapshots. Each entry carries requestedVia (web, mcp, or automation) and, for one a rule script dispatched, the automationRunId it belongs to. Pass executionId to read exactly one execution instead of a page.", {
    tunnelId: z.string().uuid(),
    executionId: z.string().uuid().optional().describe("Return only this execution, whichever page it would otherwise be on"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(50).default(10)
  }, (args) => {
    const params = new URLSearchParams({ page: String(args.page), pageSize: String(args.pageSize) });
    if (args.executionId) params.set("executionId", args.executionId);
    return callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/command-executions?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_execution_logs", "Read streamed stdout and stderr lines for one tunnel command execution. Use after to incrementally poll without replaying prior lines.", {
    tunnelId: z.string().uuid(),
    executionId: z.string().uuid(),
    after: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(1000).default(500)
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/command-executions/${args.executionId}/logs?after=${args.after}&limit=${args.limit}`));
  registerApiTool(server, app, token, "cfman_cancel_execution", "Cancel one scheduled or running tunnel command execution by its stable execution identifier.", {
    tunnelId: z.string().uuid(),
    executionId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/command-executions/${args.executionId}/cancel`));
  registerApiTool(server, app, token, "cfman_list_audit_logs", "Read the audit trail shown by the Audit page, optionally filtering action names case-insensitively.", {
    ...mcpNameFilterFields
  }, (args) => {
    const params = new URLSearchParams();
    setNameFilterParams(params, args);
    return callApi(app, token, "GET", `/api/audit?${params}`);
  });
  registerApiTool(server, app, token, "cfman_list_files", "List one folder of the file store: its direct children, folders first then files. Omit path for the storage root. Which storage driver is behind it (a local directory or an S3-compatible bucket) is reported but never changes how a path is written. A path listed here can be read with cfman_read_file or sent to a chat with cfman_send_channel_message, which never re-uploads it.", {
    path: z.string().max(2000).optional().describe("Folder path relative to the storage root, with forward slashes and no leading slash")
  }, (args) => callApi(app, token, "GET", `/api/files?${new URLSearchParams(args.path ? { path: args.path } : {})}`));
  registerApiTool(server, app, token, "cfman_stat_file", "Read the size, modification time, and kind of whatever sits at one storage path, or null when nothing does.", {
    path: z.string().min(1).max(2000)
  }, (args) => callApi(app, token, "GET", `/api/files/stat?${new URLSearchParams({ path: args.path })}`));
  registerApiTool(server, app, token, "cfman_read_file", "Read one file out of the file store as text or as base64. Capped at 8 MB, since the content comes back inside the JSON response.", {
    path: z.string().min(1).max(2000),
    encoding: z.enum(["utf8", "base64"]).default("utf8").describe("utf8 for text, base64 for anything binary")
  }, (args) => callApi(app, token, "GET", `/api/files/data?${new URLSearchParams({ path: args.path, encoding: args.encoding })}`));
  registerApiTool(server, app, token, "cfman_write_file", "Write one short text file into the file store from content given inline, creating the folders above it and replacing whatever was there. The whole request has to stay under 1 MB. For a file that already exists on disk, or anything binary, use cfman_create_upload_url instead: the bytes then never pass through a tool argument.", {
    path: z.string().min(1).max(2000),
    content: z.string().max(12_000_000),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    contentType: z.string().trim().max(200).optional().describe("Defaults to the type implied by the file extension")
  }, (args) => callApi(app, token, "POST", "/api/files/data", args));
  registerApiTool(server, app, token, "cfman_create_upload_url", "Get a temporary URL for uploading files over plain HTTP into one folder of the file store. PUT the raw bytes to uploadUrl with the file name appended; `curl --fail-with-body -T ./report.pdf \"<uploadUrl>\"` appends it by itself, because the URL ends in a slash. No auth header is needed. The same URL takes any number of files, including into subfolders (<uploadUrl>sub/name.txt), until expiresAt. The response carries the stored path, size, and sha256. Files up to maxUploadBytes are accepted, though a proxy in front of cfman can impose a lower limit (Cloudflare: 100 MB on Free and Pro). Anyone holding the URL can upload with it, so do not log or share it.", {
    folder: z.string().min(1).max(2000).describe("Destination folder relative to the storage root, e.g. \"artifacts/installers\". Created on first upload if it does not exist; the storage root itself is not accepted"),
    overwrite: z.boolean().default(false).describe("Whether an upload may replace an existing file; otherwise it is refused with 409"),
    expiresInSeconds: z.number().int().min(60).max(MAX_UPLOAD_URL_SECONDS).default(DEFAULT_UPLOAD_URL_SECONDS).describe("Lifetime of the URL, one hour by default and 24 hours at most")
  }, (args) => callApi(app, token, "POST", "/api/files/upload-urls", args));
  registerApiTool(server, app, token, "cfman_list_remote_files", "List one folder on the enrolled machine behind a tunnel, live from its own disk rather than from the file store. Omit path for the top: / on Unix, the drives on Windows. Pass ~ for the home folder of the user the agent runs as (on Windows, the drives again). Join an entry's name to the returned path with the returned separator to go deeper.", {
    tunnelId: z.string().uuid(),
    path: z.string().max(4000).optional().describe("Absolute folder path on that machine, or ~")
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/remote-files?${new URLSearchParams(args.path ? { path: args.path } : {})}`));
  registerApiTool(server, app, token, "cfman_create_remote_download", "Open one file on the enrolled machine and get a URL that streams it, without storing it in cfman. Fetch it with `curl -fL -o <name> \"<url>\"` within 60 seconds; it needs no auth header, works once, and may be of any size: nothing has to be split, the machine sees to that.", {
    tunnelId: z.string().uuid(),
    path: z.string().min(1).max(4000).describe("Absolute file path on that machine")
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/remote-files/downloads`, { path: args.path }));
  registerApiTool(server, app, token, "cfman_create_remote_upload", "Send one file of any size from the computer you have a shell on straight into a folder on the enrolled machine, without storing it in cfman. Returns command, a script ready to run in that shell: replace PATH_TO_FILE with the file's path, change nothing else, and run it at once - the transfer expires unless it starts within 60 seconds, in which case call this tool again. The script splits the file into requests a proxy accepts, resumes after a broken one, and prints JSON with done: true and the path on the machine; a non-zero exit or an exception means it failed and says why. Large files take minutes, so allow for that in your shell's own time limit. The file appears under its name only once it is complete. A plain `curl -T <file> \"<url>\"` to the returned url also works, but only below the proxy's limit for one request, 100 MB on Cloudflare's Free and Pro plans. No auth header is needed, so treat both as secret.", {
    tunnelId: z.string().uuid(),
    folder: z.string().min(1).max(4000).describe("Absolute path of an existing folder on that machine"),
    name: z.string().min(1).max(255).describe("File name to create in that folder"),
    size: z.number().int().min(0).describe("Exact size of the file in bytes; the upload is refused if it differs"),
    overwrite: z.boolean().default(false).describe("Whether an existing file of that name may be replaced"),
    shell: z.enum(["sh", "powershell"]).default("sh").describe("The shell the command will run in, on your side rather than the enrolled machine's: sh (needs curl) for Linux and macOS, powershell for Windows")
  }, async (args) => {
    const { tunnelId, shell, ...body } = args;
    const prepared = await callApi(app, token, "POST", `/api/tunnels/${tunnelId}/remote-files/uploads`, body) as { url: string; size: number };
    return { ...prepared, command: uploadCommand(shell, prepared.url.replace(/\/content$/, ""), prepared.size) };
  });
  registerApiTool(server, app, token, "cfman_send_stored_file", "Stream one file from cfman's file store into a folder on the enrolled machine behind a tunnel. Returns once the machine is ready, while the transfer goes on: GET the returned url, no auth header needed, until done is true. An error there means the transfer failed and says why.", {
    tunnelId: z.string().uuid(),
    path: z.string().min(1).max(2000).describe("File path in the file store, as cfman_list_files gives it"),
    folder: z.string().min(1).max(4000).describe("Absolute path of an existing folder on that machine"),
    overwrite: z.boolean().default(false).describe("Whether an existing file of that name may be replaced")
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/remote-files/uploads/from-storage`, body);
  });
  registerApiTool(server, app, token, "cfman_create_folder", "Create a folder, and every folder above it, in the file store.", {
    path: z.string().min(1).max(2000)
  }, (args) => callApi(app, token, "POST", "/api/files/folders", args));
  registerApiTool(server, app, token, "cfman_move_file", "Move or rename a file or folder inside the file store. Refuses when the destination already exists.", {
    from: z.string().min(1).max(2000),
    to: z.string().min(1).max(2000)
  }, (args) => callApi(app, token, "POST", "/api/files/move", args));
  registerApiTool(server, app, token, "cfman_delete_file", "Delete one file, or one folder, from the file store. A folder that still has anything in it requires recursive.", {
    path: z.string().min(1).max(2000),
    recursive: z.boolean().default(false)
  }, (args) => callApi(app, token, "DELETE", `/api/files?${new URLSearchParams({ path: args.path, recursive: String(args.recursive) })}`));

  registerApiTool(server, app, token, "cfman_get_route_waf", "Read a route WAF policy, including the resolved default CFMan source IP.", {
    tunnelId: z.string().uuid(),
    routeId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/tunnels/${args.tunnelId}/routes/${args.routeId}/waf`));

  registerApiTool(server, app, token, "cfman_create_account", "Create a live or mock Cloudflare account in the account pool and synchronize its zones.", {
    name: z.string().min(2),
    providerMode: z.enum(["live", "mock"]).default("live"),
    cfAccountId: z.string().optional(),
    apiToken: z.string().optional(),
    softTunnelLimit: z.number().int().min(1).max(1000).default(750),
    initialZoneName: z.string().optional(),
    rdpAllowedEmails: z.array(z.string().email()).default([])
  }, (args) => callApi(app, token, "POST", "/api/accounts", args));
  registerApiTool(server, app, token, "cfman_delete_account", "Delete an unused account pool entry; the API rejects accounts still assigned to tunnels.", {
    accountId: z.string().uuid()
  }, (args) => callApi(app, token, "DELETE", `/api/accounts/${args.accountId}`));
  registerApiTool(server, app, token, "cfman_add_zone", "Add a zone allocation under an account.", {
    accountId: z.string().uuid(),
    name: z.string().min(3),
    cfZoneId: z.string().optional(),
    dnsRecordLimit: z.number().int().min(1).default(200),
    softTunnelLimit: z.number().int().min(1).default(150)
  }, (args) => {
    const { accountId, ...body } = args;
    return callApi(app, token, "POST", `/api/accounts/${accountId}/zones`, body);
  });
  registerApiTool(server, app, token, "cfman_update_account_rdp_settings", "Update the account's support emails: the operator email allow-list granted Cloudflare Access to browser-RDP into this account's tunnels.", {
    accountId: z.string().uuid(),
    rdpAllowedEmails: z.array(z.string().email()).min(1)
  }, (args) => {
    const { accountId, ...body } = args;
    return callApi(app, token, "PATCH", `/api/accounts/${accountId}/rdp-settings`, body);
  });
  registerApiTool(server, app, token, "cfman_sync_account", "Synchronize one Cloudflare account's zones, tunnels, and statuses.", {
    accountId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/accounts/${args.accountId}/sync`));
  registerApiTool(server, app, token, "cfman_sync_all_accounts", "Synchronize the complete Cloudflare account pool.", {}, () => callApi(app, token, "POST", "/api/accounts/sync-all"));
  registerApiTool(server, app, token, "cfman_create_tunnel", "Allocate a tunnel to a zone and create one or more subdomains with ordered ingress routes.", {
    tenantCode: z.string().min(1),
    tunnelCode: z.string().min(1),
    displayName: z.string().min(2),
    originUrl: z.string().url().optional(),
    zoneId: z.string().uuid().optional(),
    publications: z.array(publicationSchema).min(1).max(20).optional()
  }, (args) => callApi(app, token, "POST", "/api/tunnels", args));
  registerApiTool(server, app, token, "cfman_update_tunnel_connectivity", "Replace a tunnel's subdomains and ordered ingress routes and apply the tunnel configuration.", {
    tunnelId: z.string().uuid(),
    publications: z.array(publicationSchema).min(1).max(20)
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "PUT", `/api/tunnels/${tunnelId}/connectivity`, body);
  });
  registerApiTool(server, app, token, "cfman_set_route_waf", "Enable or disable a route source-IP allow-list and apply it to the active Cloudflare WAF ruleset.", {
    tunnelId: z.string().uuid(),
    routeId: z.string().uuid(),
    enabled: z.boolean(),
    allowedIps: z.array(z.string().min(1)).default([])
  }, (args) => {
    const { tunnelId, routeId, ...body } = args;
    return callApi(app, token, "PATCH", `/api/tunnels/${tunnelId}/routes/${routeId}/waf`, body);
  });
  registerApiTool(server, app, token, "cfman_reconcile_cfman_self_waf", "For a tunnel that is CFMan's own self-hosted target, backfill any missing remote-agent routes and rebuild the zone's merged WAF rule; reports what was created and any outstanding warning. Fails with 409 if the tunnel is not CFMan's own.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/reconcile-cfman-self`));
  registerApiTool(server, app, token, "cfman_create_enrollment", "Issue a tunnel enrollment URL and any cleanup commands for an existing connected enrollment.", {
    tunnelId: z.string().uuid(),
    expiresInHours: z.number().int().min(1).max(168).default(24)
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/enrollments`, body);
  });
  registerApiTool(server, app, token, "cfman_revoke_tunnel_enrollments", "Revoke pending or active enrollment records for a tunnel as exposed by the enrollment controls.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/enrollments/revoke`));
  registerApiTool(server, app, token, "cfman_delete_enrollment", "Hard-delete an unenrolled enrollment, including its logs, following the same rules as the GUI.", {
    tunnelId: z.string().uuid(),
    enrollmentId: z.string().uuid()
  }, (args) => callApi(app, token, "DELETE", `/api/tunnels/${args.tunnelId}/enrollments/${args.enrollmentId}`));
  registerApiTool(server, app, token, "cfman_issue_unenrollment", "Issue unenrollment for the current connected enrollment. Optionally schedule the cleanup through its command agent; the response retains manual fallback URLs plus enrollment and command execution IDs.", {
    tunnelId: z.string().uuid(),
    enrollmentId: z.string().uuid(),
    automatic: z.boolean().default(false),
    expiresInHours: z.number().int().min(1).max(168).default(24)
  }, (args) => {
    const { tunnelId, enrollmentId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/enrollments/${enrollmentId}/unenroll`, body);
  });
  registerApiTool(server, app, token, "cfman_verify_tunnel", "Verify a tunnel, publication, or individual ingress route endpoint.", {
    tunnelId: z.string().uuid(),
    publicationId: z.string().uuid().optional(),
    routeId: z.string().uuid().optional()
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/verify`, body);
  });
  registerApiTool(server, app, token, "cfman_refresh_tunnels", "Refresh endpoint statuses for up to 100 tunnels.", {
    tunnelIds: z.array(z.string().uuid()).min(1).max(100)
  }, (args) => callApi(app, token, "POST", "/api/tunnels/refresh", args));
  registerApiTool(server, app, token, "cfman_retry_rdp", "Re-provision the browser RDP gateway for a tunnel that already had Remote Desktop enabled (use cfman_enable_rdp first if it never has been).", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/rdp/retry`));
  registerApiTool(server, app, token, "cfman_enable_rdp", "Enable Windows Remote Desktop on a tunnel's active enrollment via a remote command through its command agent, then provision the browser RDP gateway. Returns { scheduled: true, executionId } if the agent will report back asynchronously, or the provisioning result directly.", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/rdp/enable`));
  registerApiTool(server, app, token, "cfman_retry_ssh", "Retry browser SSH provisioning for a tunnel that already has an ssh:// ingress route (add one via cfman_update_tunnel_connectivity first if it doesn't).", {
    tunnelId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/tunnels/${args.tunnelId}/ssh/retry`));
  registerApiTool(server, app, token, "cfman_execute_script", "Schedule a saved script version on the tunnel's command agent. The version has to be approved, except that its own author can try a pending one where they have full access. Returns a stable execution/task identifier and scheduled status; poll execution history or logs for running and terminal results. On Windows targets, non-ASCII output (accented characters, box-drawing, emoji) may render as '?' due to a PowerShell 5.1 console-encoding limitation in headless execution; prefer plain ASCII in Write-Output text when exact rendering matters.", {
    tunnelId: z.string().uuid(),
    scriptVersionId: z.string().uuid(),
    argumentBindings: argumentBindingsSchema.optional().describe("Per-declared-argument mapping, keyed by argument name: { type: 'custom', value } for a literal value, or { type: 'variable', variable } to bind to one of the tunnel's resolved environment variables (see cfman_resolve_execution_variables). Arguments with no binding use their own declared default value."),
    timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Optional override; omitted uses the saved script default timeout")
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/commands/execute`, body);
  });
  registerApiTool(server, app, token, "cfman_execute_inline_script", "Schedule one named inline script without adding it to the script library. Returns a stable execution/task identifier; source, output, timing, status, and active enrollment are persisted in execution history with an inline tag and no version. Reference declared arguments in the script body as $NAME (a plain script variable), never $env:NAME - argument values are injected as script-scoped variables, not OS/process environment variables. On Windows targets, non-ASCII output (accented characters, box-drawing, emoji) may render as '?' due to a PowerShell 5.1 console-encoding limitation in headless execution; prefer plain ASCII in Write-Output text when exact rendering matters.", {
    tunnelId: z.string().uuid(),
    inlineScript: z.string().min(1).max(262144).describe(tunnelScriptFileStoreDescription),
    name: z.string().trim().min(1).max(120).optional().describe("Operator-facing name shown beside the inline tag in execution history"),
    language: z.enum(["powershell", "bash", "sh"]).optional().describe("Optional for inline scripts; defaults to PowerShell on Windows and Bash on Unix"),
    arguments: scriptArgumentsSchema.optional().describe("An inline script has no saved version to declare arguments on, so declare them here, ad hoc, for this run only. Bind them with argumentBindings the same way as a saved script's declared arguments. Carried over automatically if this execution is later saved as a script with cfman_save_inline_execution_as_script."),
    argumentBindings: argumentBindingsSchema.optional().describe("Maps each name declared in `arguments` to a value the same way as cfman_execute_script: { type: 'custom', value } or { type: 'variable', variable }. A name with no binding uses its own declared default value."),
    timeoutMs: z.number().int().min(1000).max(300000).optional().default(60000)
  }, (args) => {
    const { tunnelId, ...body } = args;
    return withEncodingWarning(callApi(app, token, "POST", `/api/tunnels/${tunnelId}/commands/execute`, body), args.inlineScript);
  });
  registerApiTool(server, app, token, "cfman_resolve_execution_variables", "List every environment variable available to a tunnel (global, account, zone, tunnel, active-computer scopes, and built-in identity values) along with the script's declared arguments, without running anything or applying any mapping. `secrets` names the secret ones, whose value is empty for staff. Script arguments and environment variables are independent until an operator explicitly binds an argument to one of these variable names via argumentBindings on cfman_execute_script / cfman_bulk_execute_script; an argument with no binding uses its own declared default value instead.", {
    tunnelId: z.string().uuid(),
    scriptVersionId: z.string().uuid().optional().describe("Omit for inline scripts, which have no declared arguments")
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/execution-variables/resolve`, body);
  });
  registerApiTool(server, app, token, "cfman_save_inline_execution_as_script", "Save the exact source snapshot from an inline execution as version 1 of a reusable script, carrying over any ad hoc arguments that execution declared. Saved by staff, it is pending until an administrator approves it. Repeated calls return the same script and version identifiers.", {
    tunnelId: z.string().uuid(),
    executionId: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional().describe("Optional replacement for the inline execution name")
  }, (args) => {
    const { tunnelId, executionId, ...body } = args;
    return callApi(app, token, "POST", `/api/tunnels/${tunnelId}/commands/executions/${executionId}/save-script`, body);
  });
  registerApiTool(server, app, token, "cfman_delete_tunnel", "Delete a tunnel after preflight; force deletion requires the exact display name confirmation and still cleans Cloudflare resources.", {
    tunnelId: z.string().uuid(),
    force: z.boolean().default(false),
    confirmName: z.string().optional()
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "DELETE", `/api/tunnels/${tunnelId}`, body);
  });
  registerApiTool(server, app, token, "cfman_create_script", "Create a reusable Windows or Unix script with immutable version 1. Created by staff, the version is pending until an administrator approves it. The argument definitions are recorded on version 1. Reference declared arguments in the script body as $NAME (a plain script variable), never $env:NAME - argument values are injected as script-scoped variables, not OS/process environment variables.", {
    name: z.string().min(1),
    platform: z.enum(["windows", "unix"]),
    language: z.enum(["powershell", "bash", "sh"]),
    description: z.string().default(""),
    defaultTimeoutMs: z.number().int().min(1000).max(300000).default(60000),
    arguments: scriptArgumentsSchema.optional(),
    content: z.string().min(1).describe(tunnelScriptFileStoreDescription)
  }, (args) => withEncodingWarning(callApi(app, token, "POST", "/api/scripts", args), args.content));
  registerApiTool(server, app, token, "cfman_update_script", "Update saved script metadata without changing its immutable versions. When staff change a script that is in use, this files a request for an administrator (pendingReview: true) and changes nothing yet. Argument definitions belong to a version, so change them with cfman_create_script_version.", {
    scriptId: z.string().uuid(),
    name: z.string().min(1).optional(),
    language: z.enum(["powershell", "bash", "sh"]).optional(),
    description: z.string().optional(),
    defaultTimeoutMs: z.number().int().min(1000).max(300000).optional()
  }, (args) => {
    const { scriptId, ...body } = args;
    return callApi(app, token, "PATCH", `/api/scripts/${scriptId}`, body);
  });
  registerApiTool(server, app, token, "cfman_bulk_execute_script", "Schedule a named, described bulk execution of one approved script version concurrently across selected tunnels or all tunnels matching name/tenant/tunnel/enrollment filters. Each per-tunnel execution starts as scheduled and can be polled or cancelled independently. Each run is an independent, immutable record; running again with the same name does not edit or version the earlier run. On Windows targets, non-ASCII output (accented characters, box-drawing, emoji) may render as '?' due to a PowerShell 5.1 console-encoding limitation in headless execution; prefer plain ASCII in Write-Output text when exact rendering matters.", {
    scriptId: z.string().uuid(),
    scriptVersionId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).default(""),
    timeoutMs: z.number().int().min(1000).max(300000).optional(),
    tunnelIds: z.array(z.string().uuid()).max(5000).optional(),
    excludeTunnelIds: z.array(z.string().uuid()).max(5000).optional().describe("Tunnel ids to exclude from an otherwise matching selectAll run"),
    filters: z.object({
      name: z.string().trim().min(1).max(160).optional().describe("Matches tunnel display name or tunnel code, applied when selectAll is true"),
      nameMatch: z.enum(["exact", "ilike", "regex"]).default("ilike"),
      tenantCode: z.string().optional(),
      cfTunnelStatus: z.string().optional(),
      enrollmentStatus: z.string().optional()
    }).default({ nameMatch: "ilike" }),
    selectAll: z.boolean().default(false),
    argumentBindings: argumentBindingsSchema.optional().describe("Per-declared-argument mapping, keyed by argument name: { type: 'custom', value } for a literal value, or { type: 'variable', variable } to bind to a resolved environment variable - re-resolved per tunnel, so a variable like a tunnel-scoped one can legitimately carry a different value on each target. Arguments with no binding use their own declared default value.")
  }, (args) => {
    const { scriptId, ...body } = args;
    return callApi(app, token, "POST", `/api/scripts/${scriptId}/bulk-execute`, body);
  });
  registerApiTool(server, app, token, "cfman_delete_script", "Archive a saved script: it leaves the library and can no longer run, while its versions and execution history stay. When staff do this to a script that is in use, it files a request for an administrator (pendingReview: true). cfman_restore_script undoes it.", {
    scriptId: z.string().uuid()
  }, (args) => callApi(app, token, "DELETE", `/api/scripts/${args.scriptId}`));
  registerApiTool(server, app, token, "cfman_restore_script", "Bring an archived script back into the library. Refused while another script on the same platform has its name.", {
    scriptId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/scripts/${args.scriptId}/restore`));
  registerApiTool(server, app, token, "cfman_withdraw_script_change", "Take back a pending version, or a pending request to change a script's details or archive it, that you submitted yourself. Pass versionId or requestId.", {
    scriptId: z.string().uuid(),
    versionId: z.string().uuid().optional(),
    requestId: z.string().uuid().optional()
  }, (args) => {
    if (Boolean(args.versionId) === Boolean(args.requestId)) throw new Error("Pass either versionId or requestId");
    return callApi(app, token, "POST", `/api/scripts/${args.scriptId}/${args.versionId ? `versions/${args.versionId}` : `requests/${args.requestId}`}/withdraw`);
  });
  registerApiTool(server, app, token, "cfman_create_script_version", "Append a new immutable version to a saved script, carrying the argument definitions that version declares. Added by staff, it is pending, and the last approved version stays in use until an administrator approves it. Omitting arguments creates a version with none, so pass the current list when only the content changes. Reference declared arguments in the script body as $NAME (a plain script variable), never $env:NAME - argument values are injected as script-scoped variables, not OS/process environment variables.", {
    scriptId: z.string().uuid(),
    content: z.string().min(1).describe(tunnelScriptFileStoreDescription),
    arguments: scriptArgumentsSchema.optional()
  }, (args) => {
    const { scriptId, ...body } = args;
    return withEncodingWarning(callApi(app, token, "POST", `/api/scripts/${scriptId}/versions`, body), args.content);
  });
  registerApiTool(server, app, token, "cfman_update_public_base_url", "Update the public HTTPS origin used for enrollment URLs and the MCP endpoint.", {
    publicBaseUrl: z.string().min(1)
  }, (args) => callApi(app, token, "PUT", "/api/settings", args));
  registerApiTool(server, app, token, "cfman_update_global_execution_variables", "Replace the global environment variables inherited by every script execution.", {
    ...variablesUpdateSchema.shape
  }, (args) => callApi(app, token, "PUT", "/api/settings/execution-variables", args));
  registerApiTool(server, app, token, "cfman_update_account_execution_variables", "Replace environment variables inherited by tunnels assigned to one Cloudflare account.", {
    accountId: z.string().uuid(),
    ...variablesUpdateSchema.shape
  }, (args) => {
    const { accountId, ...body } = args;
    return callApi(app, token, "PUT", `/api/accounts/${accountId}/execution-variables`, body);
  });
  registerApiTool(server, app, token, "cfman_update_zone_execution_variables", "Replace environment variables inherited by tunnels assigned to one zone.", {
    accountId: z.string().uuid(),
    zoneId: z.string().uuid(),
    ...variablesUpdateSchema.shape
  }, (args) => {
    const { accountId, zoneId, ...body } = args;
    return callApi(app, token, "PUT", `/api/accounts/${accountId}/zones/${zoneId}/execution-variables`, body);
  });
  registerApiTool(server, app, token, "cfman_update_tunnel_execution_variables", "Replace environment variables inherited by executions for one tunnel.", {
    tunnelId: z.string().uuid(),
    ...variablesUpdateSchema.shape
  }, (args) => {
    const { tunnelId, ...body } = args;
    return callApi(app, token, "PUT", `/api/tunnels/${tunnelId}/execution-variables`, body);
  });
  registerApiTool(server, app, token, "cfman_update_computer_execution_variables", "Replace environment variables for the computer represented by one enrollment. These variables apply while that enrollment is the tunnel's active computer.", {
    tunnelId: z.string().uuid(),
    enrollmentId: z.string().uuid(),
    ...variablesUpdateSchema.shape
  }, (args) => {
    const { tunnelId, enrollmentId, ...body } = args;
    return callApi(app, token, "PUT", `/api/tunnels/${tunnelId}/enrollments/${enrollmentId}/execution-variables`, body);
  });

  registerApiTool(server, app, token, "cfman_list_channels", "List notification channels with their key, type, target, last send result, and what each one can do: supportsButtons, so a rule script may ask a question with cfman.ask, and supportsFiles with maxFileBytes and maxFilesPerMessage, so a message may carry files out of the file store (cfman_send_channel_message, or cfman.sendFile in a rule script). A rule script addresses a channel by its key, never by its id.", {}, () => callApi(app, token, "GET", "/api/notifications/channels"));
  registerApiTool(server, app, token, "cfman_create_channel", "Create a notification channel. For type telegram, config takes chatId (numeric id or @channelusername), optional parseMode (none, markdown, html) and disableNotification; secrets takes botToken.", {
    key: channelKeyField,
    name: z.string().trim().min(1).max(120).describe("Human-readable label; processing always uses the key"),
    type: z.enum(["telegram"]),
    description: z.string().trim().max(500).default(""),
    enabled: z.boolean().default(true),
    config: z.record(z.string(), z.unknown()).describe("Non-secret per-type settings"),
    secrets: z.record(z.string(), z.string()).describe("Per-type credentials; stored encrypted and never returned")
  }, (args) => callApi(app, token, "POST", "/api/notifications/channels", args));
  registerApiTool(server, app, token, "cfman_update_channel", "Update a channel. Only the secrets included here are replaced; the key cannot change because rules reference it.", {
    channelId: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    enabled: z.boolean().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    secrets: z.record(z.string(), z.string()).optional()
  }, (args) => {
    const { channelId, ...body } = args;
    return callApi(app, token, "PATCH", `/api/notifications/channels/${channelId}`, body);
  });
  registerApiTool(server, app, token, "cfman_delete_channel", "Delete a channel. Refused while any automation rule script still names its key.", {
    channelId: z.string().uuid()
  }, (args) => callApi(app, token, "DELETE", `/api/notifications/channels/${args.channelId}`));
  registerApiTool(server, app, token, "cfman_send_channel_message", "Send a message through one channel immediately and record it in that channel's message log. Files are storage paths in cfman's own file store (cfman_list_files), not uploads: each is delivered as a document, with body used as the caption of the first one. Either body or files is enough on its own.", {
    channelId: z.string().uuid(),
    body: z.string().max(20_000).default(""),
    files: z.array(z.string().min(1).max(1024)).max(20).optional().describe("Storage paths to attach, e.g. [\"reports/daily.csv\"]. A Telegram channel accepts up to 10 files per message, 50 MB each.")
  }, (args) => {
    const { channelId, ...body } = args;
    return callApi(app, token, "POST", `/api/notifications/channels/${channelId}/send`, body);
  });
  registerApiTool(server, app, token, "cfman_get_channel_messages", "Read the send log of one channel, including which automation run produced each message and, in attachments, the storage paths that went out with it.", {
    channelId: z.string().uuid(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(100).default(20)
  }, (args) => callApi(app, token, "GET", `/api/notifications/channels/${args.channelId}/messages?page=${args.page}&pageSize=${args.pageSize}`));
  registerApiTool(server, app, token, "cfman_get_automation_capabilities", "The rule-script contract in full: every cfman call with its signature and description, the TypeScript declarations of every global and type a script can touch, and the server's default time zone. Read this before writing or editing a rule script.", {}, () => callApi(app, token, "GET", "/api/automation/capabilities"));
  registerApiTool(server, app, token, "cfman_preview_cron", "Validate a cron expression in one IANA time zone and return a plain-language reading of it plus its next five occurrences as ISO timestamps. A six-field expression is read as seconds-first (second minute hour day-of-month month day-of-week).", {
    cron: z.string().min(1).max(200).describe("Five-field cron expression (minute hour day-of-month month day-of-week), or six fields with seconds first"),
    timezone: z.string().min(1).max(80).optional().describe("IANA time zone; defaults to the server's")
  }, (args) => callApi(app, token, "POST", "/api/automation/cron/preview", args));
  registerApiTool(server, app, token, "cfman_list_automation_rules", "List automation rules with their schedule, current script version, next run, and last run status.", {
    search: z.string().trim().max(160).optional()
  }, (args) => callApi(app, token, "GET", `/api/automation/rules${args.search ? `?search=${encodeURIComponent(args.search)}` : ""}`));
  registerApiTool(server, app, token, "cfman_get_automation_rule", "Read one rule including every version of its script, newest first; the newest version is what the rule runs.", {
    ruleId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/automation/rules/${args.ruleId}`));
  registerApiTool(server, app, token, "cfman_create_automation_rule", automationRuleToolDescription, {
    key: channelKeyField,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1_000).default(""),
    enabled: z.boolean().default(true),
    schedule: automationScheduleField,
    scriptSource: automationScriptField,
    scriptTimeoutMs: z.number().int().min(1_000).max(600_000).default(30_000)
  }, (args) => callApi(app, token, "POST", "/api/automation/rules", args));
  registerApiTool(server, app, token, "cfman_update_automation_rule", "Update a rule. Omitted fields keep their stored value. A scriptSource that differs from the current version is saved as a new version; an identical one adds no version.", {
    ruleId: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(1_000).optional(),
    enabled: z.boolean().optional(),
    schedule: automationScheduleField.optional(),
    scriptSource: automationScriptUpdateField.optional(),
    scriptTimeoutMs: z.number().int().min(1_000).max(600_000).optional()
  }, (args) => {
    const { ruleId, ...body } = args;
    return callApi(app, token, "PATCH", `/api/automation/rules/${ruleId}`, body);
  });
  registerApiTool(server, app, token, "cfman_delete_automation_rule", "Delete a rule and its run history.", {
    ruleId: z.string().uuid()
  }, (args) => callApi(app, token, "DELETE", `/api/automation/rules/${args.ruleId}`));
  registerApiTool(server, app, token, "cfman_run_automation_rule", "Run the rule's current script version now, outside its schedule, and return its outcome: the version that ran, status, script output, and console logs. The script performs its own side effects, so a run started here is a real one.", {
    ruleId: z.string().uuid()
  }, (args) => callApi(app, token, "POST", `/api/automation/rules/${args.ruleId}/run`, {}));
  registerApiTool(server, app, token, "cfman_get_automation_runs", "Read the run history of one rule: the script version each run executed, its output, console logs, every question it asked in chat with the button that was pressed, and every script execution it dispatched on a tunnel (with the execution id to read that execution's log).", {
    ruleId: z.string().uuid(),
    status: z.enum(["running", "succeeded", "failed", "timed_out"]).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(5).max(100).default(20)
  }, (args) => {
    const params = new URLSearchParams({ page: String(args.page), pageSize: String(args.pageSize) });
    if (args.status) params.set("status", args.status);
    return callApi(app, token, "GET", `/api/automation/rules/${args.ruleId}/runs?${params}`);
  });
  registerApiTool(server, app, token, "cfman_get_automation_run", "Read one automation run in full, including the questions it asked in chat with their answers and the script executions it dispatched on tunnels.", {
    runId: z.string().uuid()
  }, (args) => callApi(app, token, "GET", `/api/automation/runs/${args.runId}`));

  for (const [name, path] of [
    ["dashboard", "/api/dashboard"],
    ["accounts", "/api/accounts"],
    ["tunnels", "/api/tunnels?page=1&pageSize=100"],
    ["scripts", "/api/scripts"],
    ["audit", "/api/audit"],
    ["settings", "/api/settings"]
  ] as const) {
    server.registerResource(name, `cfman://${name}`, { mimeType: "application/json" }, async (uri) => ({
      contents: [{ uri: uri.href, text: JSON.stringify(await callApi(app, token, "GET", path), null, 2) }]
    }));
  }
  return server;
}

async function methodNotAllowed(reply: { hijack: () => void; raw: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (body?: string) => void } }): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(405, { "content-type": "application/json" });
  reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
}

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  app.post("/mcp", {
    preHandler: requireMcpAuth,
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const authorization = request.headers.authorization ?? "";
    const token = authorization.slice(7).trim();
    const server = createMcpServer(app, token);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const socket = request.raw.socket as typeof request.raw.socket & { destroySoon?: () => void };
    if (typeof socket.destroySoon !== "function") {
      socket.destroySoon = () => undefined;
    }
    reply.hijack();
    try {
      await server.connect(transport as Parameters<typeof server.connect>[0]);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: error instanceof Error ? error.message : "MCP request failed" }, id: null }));
      }
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
  app.get("/mcp", { preHandler: requireMcpAuth }, async (_request, reply) => methodNotAllowed(reply));
  app.delete("/mcp", { preHandler: requireMcpAuth }, async (_request, reply) => methodNotAllowed(reply));
}
