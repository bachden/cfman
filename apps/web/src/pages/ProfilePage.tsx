import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, LogOut, Plus, ServerCog, ShieldCheck, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { ApiError, api } from "../api";
import { CopyButton } from "../components/CopyButton";
import { ROLE_LABELS, useCurrentUser } from "../components/CurrentUser";
import { FieldHelp } from "../components/FieldHelp";
import { InlineEdit } from "../components/InlineEdit";
import { Modal } from "../components/Modal";
import { PageHeader } from "../components/PageHeader";
import { TwoFactorSection } from "../components/TwoFactorSection";
import type { AppSettings, McpToken } from "../types";

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "Never";
}

// Written literally into the snippets. Clients that expand environment variables
// resolve it; the others carry a note telling the operator to paste the token in.
const MCP_TOKEN_REF = "${CFMAN_MCP_TOKEN}";
const PASTE_TOKEN_NOTE = "Replace ${CFMAN_MCP_TOKEN} with the token value.";

type McpClientId = "claude-code" | "claude-desktop" | "codex" | "gemini-cli" | "cursor" | "vscode";
type McpAuthMethod = "oauth" | "token";

type McpClientProfile = {
  id: McpClientId;
  label: string;
  transport: string;
  windowsPath: string;
  macosPath: string;
  notes: string[];
  methodNotes: Record<McpAuthMethod, string[]>;
  buildConfig: (endpoint: string, method: McpAuthMethod) => string;
};

const jsonHeaders = (method: McpAuthMethod) => method === "token" ? { headers: { Authorization: `Bearer ${MCP_TOKEN_REF}` } } : {};

const MCP_CLIENTS: McpClientProfile[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    transport: "Streamable HTTP (native)",
    windowsPath: "%USERPROFILE%\\.claude.json  -  or .mcp.json in the project root",
    macosPath: "~/.claude.json  -  or .mcp.json in the project root",
    notes: ["Use .mcp.json to share the server with a repository, or ~/.claude.json to keep it to your user account."],
    methodNotes: {
      oauth: [
        "Then run /mcp in Claude Code, select cfman, and authenticate.",
        "Equivalent CLI: claude mcp add --transport http cfman <endpoint>"
      ],
      token: [
        "Expands ${VAR} from the environment, so exporting CFMAN_MCP_TOKEN keeps the token out of the file.",
        "Equivalent CLI: claude mcp add --transport http cfman <endpoint> --header \"Authorization: Bearer $CFMAN_MCP_TOKEN\""
      ]
    },
    buildConfig: (endpoint, method) => JSON.stringify({ mcpServers: { "cfman": { type: "http", url: endpoint, ...jsonHeaders(method) } } }, null, 2)
  },
  {
    id: "claude-desktop",
    label: "Claude Desktop (through mcp-remote)",
    transport: "stdio, bridged to HTTP by mcp-remote",
    windowsPath: "%APPDATA%\\Claude\\claude_desktop_config.json",
    macosPath: "~/Library/Application Support/Claude/claude_desktop_config.json",
    notes: [
      "This file takes stdio servers only, so mcp-remote proxies the Streamable HTTP endpoint. Node.js 18+ must be installed.",
      "Quit Claude Desktop completely and reopen it; closing the window alone does not reload the config."
    ],
    methodNotes: {
      oauth: [
        "mcp-remote opens the browser for you to sign in when Claude Desktop starts it.",
        "Without this file: add the endpoint as a custom connector in Claude's settings. Claude then connects from Anthropic's servers, so CFMan must be reachable from the internet."
      ],
      token: ["Environment variables are not expanded here - replace ${CFMAN_MCP_TOKEN} with the token value."]
    },
    buildConfig: (endpoint, method) => JSON.stringify({
      mcpServers: { "cfman": { command: "npx", args: ["-y", "mcp-remote", endpoint, ...(method === "token" ? ["--header", `Authorization: Bearer ${MCP_TOKEN_REF}`] : [])] } }
    }, null, 2)
  },
  {
    id: "codex",
    label: "Codex CLI",
    transport: "Streamable HTTP (native)",
    windowsPath: "%USERPROFILE%\\.codex\\config.toml",
    macosPath: "~/.codex/config.toml",
    notes: ["Codex uses TOML, not JSON - append the block to the existing config.toml instead of replacing the file."],
    methodNotes: {
      oauth: ["Then run: codex mcp login cfman"],
      token: ["Headers go under http_headers, not the headers key used by the JSON clients.", PASTE_TOKEN_NOTE]
    },
    buildConfig: (endpoint, method) => `[mcp_servers.cfman]
url = "${endpoint}"${method === "token" ? `
http_headers = { Authorization = "Bearer ${MCP_TOKEN_REF}" }` : ""}`
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    transport: "Streamable HTTP (native)",
    windowsPath: "%USERPROFILE%\\.gemini\\settings.json",
    macosPath: "~/.gemini/settings.json",
    notes: [
      "httpUrl selects Streamable HTTP. The url key would make Gemini CLI use SSE instead.",
      "A .gemini/settings.json inside the project overrides the user-level file."
    ],
    methodNotes: {
      oauth: ["Then run /mcp auth cfman in Gemini CLI."],
      token: ["Expands ${VAR} from the environment."]
    },
    buildConfig: (endpoint, method) => JSON.stringify({ mcpServers: { "cfman": { httpUrl: endpoint, ...jsonHeaders(method) } } }, null, 2)
  },
  {
    id: "cursor",
    label: "Cursor",
    transport: "Streamable HTTP (native)",
    windowsPath: "%USERPROFILE%\\.cursor\\mcp.json  -  or .cursor\\mcp.json in the project",
    macosPath: "~/.cursor/mcp.json  -  or .cursor/mcp.json in the project",
    notes: ["Reload the MCP server from Cursor Settings > MCP after saving."],
    methodNotes: {
      oauth: ["Cursor then offers to sign in next to the server in the same place."],
      token: [PASTE_TOKEN_NOTE]
    },
    buildConfig: (endpoint, method) => JSON.stringify({ mcpServers: { "cfman": { url: endpoint, ...jsonHeaders(method) } } }, null, 2)
  },
  {
    id: "vscode",
    label: "VS Code (Copilot)",
    transport: "Streamable HTTP (native)",
    windowsPath: ".vscode\\mcp.json in the workspace",
    macosPath: ".vscode/mcp.json in the workspace",
    notes: ["VS Code uses the servers key, not mcpServers."],
    methodNotes: {
      oauth: ["VS Code asks you to sign in when the server starts."],
      token: ["Prefer an input prompt over a literal token so it is not committed with the workspace."]
    },
    buildConfig: (endpoint, method) => JSON.stringify({ servers: { "cfman": { type: "http", url: endpoint, ...jsonHeaders(method) } } }, null, 2)
  }
];

const EMPTY_PASSWORDS = { currentPassword: "", newPassword: "", confirmPassword: "" };

export function ProfilePage({ onLogout, onPasswordChanged }: { onLogout: () => void; onPasswordChanged: () => void }) {
  const user = useCurrentUser();
  const location = useLocation();
  const changePassword = useMutation({
    mutationFn: ({ confirmPassword, ...body }: typeof EMPTY_PASSWORDS) => {
      if (body.newPassword !== confirmPassword) throw new Error("New passwords do not match");
      return api.post("/api/auth/change-password", body);
    },
    onSuccess: () => { toast.success("Password changed"); onPasswordChanged(); }
  });
  const logout = async () => {
    try {
      await api.post("/api/auth/logout");
    } finally {
      onLogout();
      window.location.assign("/");
    }
  };

  return <div className="page settings-page">
    <PageHeader title="My profile" eyebrow="Your account" />
    <section className="settings-section">
      <header><span><ShieldCheck size={19} /></span><div><h2>Your account</h2></div></header>
      <dl className="account-profile"><div><dt>Username</dt><dd>{user.username}</dd></div><div><dt>Role</dt><dd>{ROLE_LABELS[user.role]}</dd></div><div><dt>{user.sso ? "Signs in with" : "Password status"}</dt><dd>{user.sso ? "Keycloak" : user.mustChangePassword ? <span className="warning-text">Change required</span> : "Current"}</dd></div></dl>
      {user.sso && <p className="field-note">Your role, password, and two-factor authentication are managed in Keycloak. A new role applies the next time you sign in.</p>}
    </section>
    {!user.sso && <section className="settings-section">
      <header><span><KeyRound size={19} /></span><div><h2>Password</h2></div></header>
      <div className="settings-form">
        {/* The key reopens the form when the reminder banner is clicked on this page. */}
        <InlineEdit key={location.key} label="password" value={EMPTY_PASSWORDS} display="••••••••••" defaultOpen={user.mustChangePassword && location.state?.changePassword === true} saveUnchanged onSave={changePassword.mutateAsync}>
          {(draft, setDraft) => <div className="inline-edit-stack">
            <label className="field"><span className="field-label">Current password <FieldHelp text="The password currently used to sign in to this CFMan account." /></span><input type="password" autoComplete="current-password" value={draft.currentPassword} onChange={(event) => setDraft({ ...draft, currentPassword: event.target.value })} required /></label>
            <label className="field"><span className="field-label">New password <FieldHelp text="The new password for this account. It must contain at least 10 characters and is unrelated to your Cloudflare credentials." /></span><input type="password" autoComplete="new-password" minLength={10} value={draft.newPassword} onChange={(event) => setDraft({ ...draft, newPassword: event.target.value })} required /></label>
            <label className="field"><span className="field-label">Confirm new password <FieldHelp text="Enter the new password again to prevent an accidental typo before it replaces the current password." /></span><input type="password" autoComplete="new-password" minLength={10} value={draft.confirmPassword} onChange={(event) => setDraft({ ...draft, confirmPassword: event.target.value })} required /></label>
          </div>}
        </InlineEdit>
      </div>
    </section>}
    {!user.sso && <TwoFactorSection />}
    <McpAccessSection />
    <section className="settings-section danger-section"><div><h2>Current session</h2><span>Signed in as {user.username}</span></div><button className="button button-danger" onClick={() => void logout()}><LogOut size={16} />Sign out</button></section>
  </div>;
}

function McpAccessSection() {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const [created, setCreated] = useState<{ mcpToken: McpToken; token: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<McpToken | null>(null);
  const [mcpClient, setMcpClient] = useState<McpClientId>("claude-code");
  const [mcpMethod, setMcpMethod] = useState<McpAuthMethod>("oauth");
  const { data: settingsData } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<{ settings: AppSettings }>("/api/settings")
  });
  const { data: tokenData, error: tokenError } = useQuery({
    queryKey: ["mcp-tokens"],
    queryFn: () => api.get<{ tokens: McpToken[] }>("/api/mcp-tokens")
  });
  const mcp = settingsData?.settings.mcp;
  const createToken = useMutation({
    mutationFn: (body: { name: string; expiresAt: string | null }) => api.post<{ mcpToken: McpToken; token: string }>("/api/mcp-tokens", body),
    onSuccess: async (data) => {
      setCreated(data);
      setCreating(false);
      setMcpMethod("token");
      await queryClient.invalidateQueries({ queryKey: ["mcp-tokens"] });
    },
    onError: (failure) => toast.error(failure instanceof ApiError ? failure.fields?.[0]?.message ?? failure.message : "Unable to create the token")
  });
  const deleteToken = useMutation({
    mutationFn: (token: McpToken) => api.delete(`/api/mcp-tokens/${token.id}`),
    onSuccess: async (_result, token) => {
      setDeleting(null);
      setCreated((current) => current?.mcpToken.id === token.id ? null : current);
      await queryClient.invalidateQueries({ queryKey: ["mcp-tokens"] });
      toast.success(`${token.oauth ? "Disconnected" : "Deleted"} ${token.name}`);
    },
    onError: (failure) => toast.error(failure instanceof ApiError ? failure.message : "Unable to remove it")
  });
  const submitToken = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const expiresAt = form.get("expiresAt")?.toString();
    // The input holds browser-local time; the API takes an absolute one.
    createToken.mutate({ name: form.get("name")?.toString().trim() ?? "", expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null });
  };
  const mcpClientProfile = MCP_CLIENTS.find((client) => client.id === mcpClient) ?? MCP_CLIENTS[0]!;
  const mcpConfig = useMemo(
    () => mcpClientProfile.buildConfig(mcp?.endpoint ?? "https://cfman.example.com/mcp", mcpMethod),
    [mcpClientProfile, mcp?.endpoint, mcpMethod]
  );

  return <section className="settings-section">
    <header>
      <span><ServerCog size={19} /></span>
      <div className="settings-heading-copy"><h2>MCP access</h2><small>MCP clients act as you, with the same rights you have here. They connect by signing in through the browser, or with a token.</small></div>
      <button className="button button-secondary button-small" type="button" onClick={() => setCreating(true)}><Plus size={14} />Token</button>
    </header>
    <div className="mcp-settings-body">
      {mcp && !mcp.enabled && <p className="field-note">The MCP server is off, so clients cannot connect. {user.isAdmin ? <>Turn it on in <Link to="/settings?tab=mcp">Settings</Link>.</> : "Ask an administrator to turn it on."}</p>}
      {created && <div className="mcp-secret-panel">
        <div><strong>Save the token {created.mcpToken.name} now</strong><span>It is shown only once.</span></div>
        <div className="mcp-secret-value"><code>{created.token}</code><CopyButton value={created.token} label="Copy token" /></div>
      </div>}
      <div className="mcp-token-list table-scroll">
        {!tokenData?.tokens.length
          ? <div className="quiet-empty">{tokenError ? tokenError.message : tokenData ? "No clients connected and no tokens yet." : "Loading tokens..."}</div>
          : <table><thead><tr><th>Name</th><th>Expires</th><th>Last used</th><th>Created</th><th aria-label="Actions" /></tr></thead><tbody>
            {tokenData.tokens.map((token) => <tr key={token.id}>
              <td><div className="primary-cell"><strong>{token.name}</strong><span>{token.oauth ? "Signed in through the browser" : <code>{token.tokenHint}</code>}</span></div></td>
              <td>{token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now() ? <span className="warning-text">Expired</span> : formatDate(token.expiresAt)}</td>
              <td>{formatDate(token.lastUsedAt)}</td>
              <td>{formatDate(token.createdAt)}</td>
              <td><div className="file-row-actions"><button className="icon-button" type="button" title={token.oauth ? "Disconnect" : "Delete token"} aria-label={`${token.oauth ? "Disconnect" : "Delete token"} ${token.name}`} onClick={() => setDeleting(token)}><Trash2 size={15} /></button></div></td>
            </tr>)}
          </tbody></table>}
      </div>
      <div className="mcp-helper">
        <div><strong>Client configuration</strong><span>Pick the agent you use to get its snippet, config file, and transport.</span></div>
        <div className="mcp-client-picker">
          <label className="field">
            <span className="field-label">AI agent <FieldHelp text="Each client tunnels MCP servers in its own file and format. Clients without native Streamable HTTP support are bridged through mcp-remote, which requires Node.js on the machine running the agent." /></span>
            <select value={mcpClient} onChange={(event) => setMcpClient(event.target.value as McpClientId)}>
              {MCP_CLIENTS.map((client) => <option key={client.id} value={client.id}>{client.label}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Connect with <FieldHelp text="Browser sign-in uses OAuth: the client opens CFMan, you allow it, and it renews its own access. The connection ends after 30 days without use. Use a token for a client without a browser, such as one on a server." /></span>
            <select value={mcpMethod} onChange={(event) => setMcpMethod(event.target.value as McpAuthMethod)}>
              <option value="oauth">Browser sign-in (OAuth)</option>
              <option value="token">Token</option>
            </select>
          </label>
          <dl className="mcp-client-paths">
            <div><dt>Transport</dt><dd>{mcpClientProfile.transport}</dd></div>
            <div><dt>Windows</dt><dd><code>{mcpClientProfile.windowsPath}</code></dd></div>
            <div><dt>macOS</dt><dd><code>{mcpClientProfile.macosPath}</code></dd></div>
          </dl>
        </div>
        <div className="mcp-config-head"><code>{mcpMethod === "token" ? `CFMAN_MCP_TOKEN=${created?.token ?? "<token shown when created>"}` : "No token needed"}</code><CopyButton value={mcpConfig} label="Copy config" /></div>
        <pre><code>{mcpConfig}</code></pre>
        <ul className="mcp-client-notes">{[...mcpClientProfile.methodNotes[mcpMethod], ...mcpClientProfile.notes].map((note) => <li key={note}>{note}</li>)}</ul>
      </div>
    </div>
    <Modal open={creating} title="New MCP token" onClose={() => setCreating(false)}>
      <form className="form-stack" onSubmit={submitToken}>
        <label className="field"><span className="field-label">Name</span><input name="name" autoComplete="off" maxLength={80} placeholder="Claude Code on my laptop" required autoFocus /></label>
        <label className="field"><span className="field-label">Expires (optional) <FieldHelp text="In your local time. The token stops working at this moment. Leave empty for a token that works until you delete it." /></span><input name="expiresAt" type="datetime-local" /></label>
        <div className="form-actions"><button className="button button-secondary cancel-button-left" type="button" onClick={() => setCreating(false)}>Cancel</button><button className="button button-primary" type="submit" disabled={createToken.isPending}>{createToken.isPending ? "Creating..." : "Create token"}</button></div>
      </form>
    </Modal>
    <Modal open={deleting !== null} title={`${deleting?.oauth ? "Disconnect" : "Delete"} ${deleting?.name ?? ""}`} onClose={() => setDeleting(null)}>
      <div className="form-stack">
        <p className="field-note">{deleting?.oauth ? "It loses access immediately, and upload URLs it requested stop working. To use it again, sign in from it again." : "Clients using this token are disconnected immediately, and upload URLs they requested stop working. This cannot be undone."}</p>
        <div className="form-actions"><button className="button button-secondary cancel-button-left" type="button" onClick={() => setDeleting(null)}>Cancel</button><button className="button button-danger" type="button" disabled={deleteToken.isPending} onClick={() => deleteToken.mutate(deleting!)}>{deleting?.oauth ? deleteToken.isPending ? "Disconnecting..." : "Disconnect" : deleteToken.isPending ? "Deleting..." : "Delete token"}</button></div>
      </div>
    </Modal>
  </section>;
}
