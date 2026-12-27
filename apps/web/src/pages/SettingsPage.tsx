import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, Braces, Cloud, FolderOpen, Globe2, HardDrive, KeyRound, Plus, ServerCog, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ApiError, api } from "../api";
import { CopyButton } from "../components/CopyButton";
import { useCurrentUser } from "../components/CurrentUser";
import { FieldHelp } from "../components/FieldHelp";
import { InlineEdit, InlineField } from "../components/InlineEdit";
import { PageHeader } from "../components/PageHeader";
import { BRAND_ICON_COMPONENTS, BRAND_ICON_OPTIONS } from "../components/brand-icons";
import { SecretToggle } from "../components/ExecutionVariablesEditor";
import type { AppSettings, Branding, FileStorageInfo, NotificationChannel, SsoSettings, VariableSet } from "../types";

// Mirrors MIN_UPLOAD_MB / MAX_UPLOAD_MB on the server so the input bounds the
// value before a request that would only be rejected.
const MIN_UPLOAD_MB = 1;
const MAX_UPLOAD_MB = 20_480;

type SettingsResponse = { settings: AppSettings };

const TABS = [
  { id: "access", label: "Public access" },
  { id: "branding", label: "Branding" },
  { id: "files", label: "File storage" },
  { id: "variables", label: "Global environment variables" },
  { id: "approvals", label: "Script approval" },
  { id: "mcp", label: "MCP server" },
  // Decides who gets in as an administrator, which is up to the owner.
  { id: "sso", label: "SSO", ownerOnly: true }
] as const;

const fetchSettings = () => api.get<SettingsResponse>("/api/settings");

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { isOwner } = useCurrentUser();
  const tabs = TABS.filter((item) => isOwner || !("ownerOnly" in item));
  const tab = tabs.find((item) => item.id === searchParams.get("tab"))?.id ?? TABS[0].id;
  const { data, error } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });
  const settings = data?.settings;

  return <div className="page settings-page">
    <PageHeader title="Settings" eyebrow="System" />
    <div className="page-tabs settings-tabs" role="tablist" aria-label="Settings sections">
      {tabs.map(({ id, label }) => <button key={id} type="button" role="tab" id={`settings-tab-${id}`} aria-selected={tab === id} aria-controls={`settings-panel-${id}`} className={tab === id ? "active" : undefined} onClick={() => setSearchParams(id === TABS[0].id ? {} : { tab: id }, { replace: true })}>{label}</button>)}
    </div>
    {!settings && (error ? <div className="form-error">{error.message}</div> : <div className="quiet-empty">Loading settings...</div>)}
    {/* Every panel stays mounted, so switching tabs keeps an edit in progress. */}
    {settings && tabs.map(({ id }) => <section key={id} className="settings-section" role="tabpanel" id={`settings-panel-${id}`} aria-labelledby={`settings-tab-${id}`} hidden={tab !== id}>
      {id === "access" && <PublicAccessPanel settings={settings} />}
      {id === "branding" && <BrandingPanel branding={settings.branding} />}
      {id === "files" && <FileStoragePanel fileStorage={settings.fileStorage} />}
      {id === "variables" && <VariablesPanel variables={settings.executionVariables} secrets={settings.secretVariables} />}
      {id === "approvals" && <ApprovalsPanel channelId={settings.reviewChannelId} />}
      {id === "mcp" && <McpServerPanel mcp={settings.mcp} />}
      {id === "sso" && <SsoPanel />}
    </section>)}
  </div>;
}

function PublicAccessPanel({ settings }: { settings: AppSettings }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (publicBaseUrl: string) => api.put<SettingsResponse>("/api/settings", { publicBaseUrl }),
    onSuccess: (data) => {
      queryClient.setQueryData(["settings"], data);
      toast.success("Public base URL updated");
    }
  });
  return <>
    <header><span><Globe2 size={19} /></span><div><h2>Public access</h2></div></header>
    <div className="settings-form">
      <InlineField label="Public base URL" help={<FieldHelp text="The HTTPS origin reachable from tunnel machines. Enrollment commands, installer callback URLs, and the MCP endpoint use this value. Enter a full origin without a path." />}>
        <InlineEdit label="public base URL" value={settings.publicBaseUrl} display={settings.publicBaseUrl} saveUnchanged={!settings.configured} onSave={save.mutateAsync}>
          {(draft, setDraft) => <input type="url" aria-label="Public base URL" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="https://cfman.example.com" required />}
        </InlineEdit>
      </InlineField>
    </div>
  </>;
}

function BrandingPanel({ branding }: { branding: Branding }) {
  const queryClient = useQueryClient();
  // The API replaces the whole branding, so one field is saved on top of the
  // stored values, and the scope keeps two saves from overwriting each other.
  const save = useMutation({
    scope: { id: "settings-branding" },
    mutationFn: async (patch: Partial<Branding>) => {
      const { settings } = await fetchSettings();
      return api.put<{ branding: Branding }>("/api/settings/branding", { ...settings.branding, ...patch });
    },
    onSuccess: (data) => {
      queryClient.setQueryData<SettingsResponse>(["settings"], (current) => current ? { settings: { ...current.settings, branding: data.branding } } : current);
      toast.success("Branding updated");
    }
  });
  const CurrentIcon = BRAND_ICON_COMPONENTS[branding.icon];
  return <>
    <header><span><Sparkles size={19} /></span><div><h2>Branding</h2></div></header>
    <div className="settings-form">
      <InlineField label="Icon" help={<FieldHelp text="Shown at the top of the sidebar and as the browser tab icon." />}>
        <InlineEdit label="icon" value={branding.icon} display={<CurrentIcon size={20} />} onSave={(icon) => save.mutateAsync({ icon })}>
          {(draft, setDraft) => <div className="branding-icon-picker">
            {BRAND_ICON_OPTIONS.map((option) => {
              const OptionIcon = BRAND_ICON_COMPONENTS[option];
              return <button key={option} type="button" className={`branding-icon-option ${draft === option ? "active" : ""}`} aria-label={`Use ${option} icon`} aria-pressed={draft === option} onClick={() => setDraft(option)}><OptionIcon size={17} /></button>;
            })}
          </div>}
        </InlineEdit>
      </InlineField>
      <InlineField label="Title" help={<FieldHelp text="Shown next to the icon at the top of the sidebar on every page. Keep it short." />}>
        <InlineEdit label="title" value={branding.title} display={branding.title} onSave={(title) => save.mutateAsync({ title })}>
          {(draft, setDraft) => <input aria-label="Title" value={draft} maxLength={40} onChange={(event) => setDraft(event.target.value)} placeholder="CFMan" required />}
        </InlineEdit>
      </InlineField>
      <InlineField label="Subtitle" help={<FieldHelp text="A short tagline shown under the title in the sidebar." />}>
        <InlineEdit label="subtitle" value={branding.subtitle} display={branding.subtitle} onSave={(subtitle) => save.mutateAsync({ subtitle })}>
          {(draft, setDraft) => <input aria-label="Subtitle" value={draft} maxLength={80} onChange={(event) => setDraft(event.target.value)} placeholder="Easy Cloudflare tunnels" required />}
        </InlineEdit>
      </InlineField>
    </div>
  </>;
}

function FileStoragePanel({ fileStorage }: { fileStorage: FileStorageInfo }) {
  const queryClient = useQueryClient();
  const maxUploadMb = Math.round(fileStorage.maxUploadBytes / (1024 * 1024));
  const save = useMutation({
    mutationFn: (value: string) => api.put<{ fileStorage: FileStorageInfo }>("/api/settings/file-storage", { maxUploadMb: Number(value) }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      // The Files page reads the limit from its own listing response, so its
      // client-side pre-check has to be refetched too.
      await queryClient.invalidateQueries({ queryKey: ["files"] });
      toast.success("Upload limit updated");
    }
  });
  return <>
    <header><span><FolderOpen size={19} /></span><div className="settings-heading-copy"><h2>File storage</h2><small>Which storage is in use, and where it lives, comes from the service environment and cannot be changed here - so a path means the same thing to the webapp, an automation script, and an enrolled machine no matter what is behind it. The upload limit is set here.</small></div></header>
    <div className="settings-form">
      <div className="file-storage-summary">
        <div>
          <span className="file-storage-chip">
            {fileStorage.driver === "s3" ? <Cloud size={13} /> : <HardDrive size={13} />}
            {fileStorage.driver === "s3" ? "S3-compatible bucket" : "Local directory"}
          </span>
          {!fileStorage.configured && <span className="file-storage-summary-error">{fileStorage.error}</span>}
        </div>
        <dl>
          <div><dt>Machine upload folder <FieldHelp text="An enrolled machine can read the whole store but may only write inside this folder, derived from its tunnel's tenant code and tunnel code. Scripts receive the resolved path as CFMAN_FILES_UPLOAD_ROOT." /></dt><dd><code>{fileStorage.tunnelUploadPrefix}/&lt;tenant code&gt;/&lt;tunnel code&gt;/</code></dd></div>
        </dl>
      </div>
      <InlineField label="Maximum upload size per file" help={<FieldHelp text="Applies to every upload: the Files page, the API, and a script pushing a file from an enrolled machine. An upload past the limit is refused on its declared size before any of it is stored. Takes effect immediately; no restart." />}>
        <InlineEdit label="maximum upload size" value={String(maxUploadMb)} display={`${maxUploadMb} MB`} onSave={save.mutateAsync}>
          {(draft, setDraft) => <><input className="inline-edit-number" aria-label="Maximum upload size in MB" type="number" min={MIN_UPLOAD_MB} max={MAX_UPLOAD_MB} step={1} value={draft} onChange={(event) => setDraft(event.target.value)} required /><span className="inline-edit-unit">MB</span></>}
        </InlineEdit>
      </InlineField>
    </div>
  </>;
}

function ApprovalsPanel({ channelId }: { channelId: string | null }) {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ["notifications", "channels"], queryFn: () => api.get<{ channels: NotificationChannel[] }>("/api/notifications/channels") });
  const channels = data?.channels ?? [];
  const current = channels.find((channel) => channel.id === channelId);
  const save = useMutation({
    mutationFn: (next: string) => api.put("/api/settings/review-channel", { channelId: next || null }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      toast.success("Notification channel updated");
    }
  });
  return <>
    <header><span><BellRing size={19} /></span><div className="settings-heading-copy"><h2>Script approval</h2><small>What staff change in the script library waits for an administrator on the <Link to="/scripts">Scripts</Link> page. It can also be announced in a chat.</small></div></header>
    <div className="settings-form">
      <InlineField label="Announce requests in" help={<FieldHelp text="Channels are created on the Automation page. The message names the script and who asked, never the content of the script." />}>
        <InlineEdit label="channel for approval requests" value={channelId ?? ""} display={current ? `${current.name}${current.enabled ? "" : " (disabled)"}` : "Nowhere"} onSave={save.mutateAsync}>
          {(draft, setDraft) => <select aria-label="Channel for approval requests" value={draft} onChange={(event) => setDraft(event.target.value)}>
            <option value="">Nowhere</option>
            {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}{channel.enabled ? "" : " (disabled)"}</option>)}
          </select>}
        </InlineEdit>
      </InlineField>
    </div>
  </>;
}

function McpServerPanel({ mcp }: { mcp: AppSettings["mcp"] }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.patch<{ settings: AppSettings["mcp"] }>("/api/settings/mcp", { enabled }),
    onSuccess: (data) => {
      queryClient.setQueryData<SettingsResponse>(["settings"], (current) => current ? { settings: { ...current.settings, mcp: data.settings } } : current);
      toast.success(data.settings.enabled ? "MCP server enabled" : "MCP server disabled");
    },
    onError: (error) => toast.error(error instanceof ApiError ? error.message : "Unable to update MCP server")
  });
  return <>
    <header className="mcp-server-header">
      <span><ServerCog size={19} /></span>
      <div className="settings-heading-copy"><h2>MCP server</h2><small>Expose CFMan data and administrative operations to trusted MCP clients.</small></div>
      <label className="switch-control">
        <input type="checkbox" checked={mcp.enabled} disabled={save.isPending} onChange={(event) => save.mutate(event.target.checked)} />
        <span aria-hidden="true" />
        <strong>{mcp.enabled ? "Enabled" : "Disabled"}</strong>
      </label>
    </header>
    <div className="settings-form">
      <InlineField label="Endpoint"><div className="mcp-endpoint"><code>{mcp.endpoint}</code><CopyButton value={mcp.endpoint} /></div></InlineField>
      <p className="field-note">Clients that support OAuth need only this address and ask the user to sign in. For the others, users create tokens in <Link to="/profile">My profile</Link>. Either way a client can do what its user can. Disabling the server rejects every MCP request and revokes outstanding upload URLs; tokens and connections are kept.</p>
    </div>
  </>;
}

function SsoPanel() {
  const queryClient = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["settings", "sso"], queryFn: () => api.get<{ settings: SsoSettings }>("/api/settings/sso") });
  const save = useMutation({
    scope: { id: "settings-sso" },
    mutationFn: (patch: Partial<SsoSettings> & { clientSecret?: string }) => api.patch<{ settings: SsoSettings }>("/api/settings/sso", patch),
    onSuccess: (result, patch) => {
      queryClient.setQueryData(["settings", "sso"], result);
      void queryClient.invalidateQueries({ queryKey: ["auth", "sso"] });
      toast.success(patch.enabled === undefined ? "SSO settings updated" : patch.enabled ? "SSO enabled" : "SSO disabled");
    }
  });
  const sso = data?.settings;
  return <>
    <header className="mcp-server-header">
      <span><KeyRound size={19} /></span>
      <div className="settings-heading-copy"><h2>Keycloak SSO</h2><small>Lets people sign in with Keycloak, which decides whether they are an admin or staff here. The owner is always a user created in cfman and keeps signing in with a password.</small></div>
      {sso && <label className="switch-control">
        <input type="checkbox" checked={sso.enabled} disabled={save.isPending} onChange={(event) => save.mutate({ enabled: event.target.checked }, { onError: (failure) => toast.error(failure.message) })} />
        <span aria-hidden="true" />
        <strong>{sso.enabled ? "Enabled" : "Disabled"}</strong>
      </label>}
    </header>
    {!sso ? <div className="quiet-empty">{error ? error.message : "Loading..."}</div> : <div className="settings-form">
      <InlineField label="Valid redirect URI" help={<FieldHelp text="Add this to the client in Keycloak. It follows the public base URL, and people have to open CFMan at that address to sign in." />}><div className="mcp-endpoint"><code>{sso.redirectUri}</code><CopyButton value={sso.redirectUri} /></div></InlineField>
      <InlineField label="Realm URL" help={<FieldHelp text="The address of the Keycloak realm. Every other endpoint is read from it. Use HTTPS: whoever can alter this traffic can sign in as an administrator." />}>
        <InlineEdit label="realm URL" value={sso.issuerUrl} display={sso.issuerUrl || "Not set"} onSave={(issuerUrl) => save.mutateAsync({ issuerUrl })}>
          {(draft, setDraft) => <input type="url" aria-label="Realm URL" value={draft} maxLength={500} onChange={(event) => setDraft(event.target.value)} placeholder="https://keycloak.example.com/realms/company" />}
        </InlineEdit>
      </InlineField>
      <InlineField label="Client ID" help={<FieldHelp text="An OpenID Connect client in that realm, with client authentication and the standard flow turned on." />}>
        <InlineEdit label="client ID" value={sso.clientId} display={sso.clientId || "Not set"} onSave={(clientId) => save.mutateAsync({ clientId })}>
          {(draft, setDraft) => <input aria-label="Client ID" value={draft} maxLength={255} autoComplete="off" onChange={(event) => setDraft(event.target.value)} placeholder="cfman" />}
        </InlineEdit>
      </InlineField>
      <InlineField label="Client secret" help={<FieldHelp text="From the Credentials tab of the client. Stored encrypted and never shown again; enter a new one to replace it." />}>
        <InlineEdit label="client secret" value="" display={sso.hasClientSecret ? "••••••••••" : "Not set"} onSave={(clientSecret) => save.mutateAsync({ clientSecret })}>
          {(draft, setDraft) => <input type="password" aria-label="Client secret" value={draft} maxLength={1000} autoComplete="new-password" onChange={(event) => setDraft(event.target.value)} />}
        </InlineEdit>
      </InlineField>
      <InlineField label="Read roles from" help={<FieldHelp text="Client roles belong to this client alone. Realm roles are shared by every application in the realm, so an admin role there may have been given for something else." />}>
        <InlineEdit label="where roles are read from" value={sso.roleSource} display={sso.roleSource === "client" ? "Client roles" : "Realm roles"} onSave={(roleSource) => save.mutateAsync({ roleSource })}>
          {(draft, setDraft) => <select aria-label="Read roles from" value={draft} onChange={(event) => setDraft(event.target.value as SsoSettings["roleSource"])}><option value="client">Client roles</option><option value="realm">Realm roles</option></select>}
        </InlineEdit>
      </InlineField>
      <InlineField label="Keycloak role for Admin" help={<FieldHelp text="Whoever has this role signs in as an admin. It wins over the staff role." />}>
        <InlineEdit label="Keycloak role for Admin" value={sso.adminRole} display={sso.adminRole} onSave={(adminRole) => save.mutateAsync({ adminRole })}>
          {(draft, setDraft) => <input aria-label="Keycloak role for Admin" value={draft} maxLength={255} onChange={(event) => setDraft(event.target.value)} required />}
        </InlineEdit>
      </InlineField>
      <InlineField label="Keycloak role for Staff" help={<FieldHelp text="Whoever has this role signs in as staff, and reaches no tunnel until some are chosen for them under Users." />}>
        <InlineEdit label="Keycloak role for Staff" value={sso.staffRole} display={sso.staffRole} onSave={(staffRole) => save.mutateAsync({ staffRole })}>
          {(draft, setDraft) => <input aria-label="Keycloak role for Staff" value={draft} maxLength={255} onChange={(event) => setDraft(event.target.value)} required />}
        </InlineEdit>
      </InlineField>
      <p className="field-note">Someone with neither role cannot sign in. Roles are read at each sign-in, so a change in Keycloak does not end a session that is open. Disabling SSO locks out everyone who came from Keycloak, their MCP tokens included, until it is enabled again.</p>
    </div>}
  </>;
}

type VariableDraft = { name: string; value: string; secret: boolean; remove: boolean };

function VariablesPanel({ variables, secrets }: VariableSet) {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  // Saved like branding: one row on top of the stored set, one save at a time.
  const save = useMutation({
    scope: { id: "settings-variables" },
    mutationFn: async ({ previousName, draft }: { previousName: string | null; draft: VariableDraft }) => {
      const { settings } = await fetchSettings();
      const name = draft.name.trim().toUpperCase();
      const entries = Object.entries(settings.executionVariables);
      let next: [string, string][];
      if (draft.remove) {
        next = entries.filter(([entryName]) => entryName !== previousName);
      } else {
        if (name !== previousName && name in settings.executionVariables) throw new Error(`${name} already exists`);
        next = entries.some(([entryName]) => entryName === previousName)
          ? entries.map(([entryName, value]) => entryName === previousName ? [name, draft.value] : [entryName, value])
          : [...entries, [name, draft.value]];
      }
      const nextSecrets = settings.secretVariables.filter((entry) => entry !== previousName && entry !== name);
      if (draft.secret && !draft.remove) nextSecrets.push(name);
      return api.put<VariableSet>("/api/settings/execution-variables", { variables: Object.fromEntries(next), secrets: nextSecrets });
    },
    onSuccess: async (_data, { draft }) => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      toast.success(draft.remove ? "Variable removed" : "Variable saved");
    }
  });
  const entries = Object.entries(variables);
  return <>
    <header><span><Braces size={19} /></span><div className="settings-heading-copy"><h2>Global environment variables</h2><small>Inherited by every saved and inline script execution. Account, zone, tunnel, computer, and run overrides take precedence.</small></div><button className="button button-secondary button-small" type="button" disabled={adding} onClick={() => setAdding(true)}><Plus size={14} />Variable</button></header>
    <div className="inline-variable-list">
      {!entries.length && !adding && <div className="quiet-empty">No variables configured at this scope.</div>}
      {entries.map(([name, value]) => <VariableRow key={name} name={name} value={value} secret={secrets.includes(name)} onSave={(draft) => save.mutateAsync({ previousName: name, draft })} />)}
      {adding && <VariableRow name={null} value="" secret={false} onSave={(draft) => save.mutateAsync({ previousName: null, draft })} onClose={() => setAdding(false)} />}
    </div>
  </>;
}

function VariableRow({ name, value, secret, onSave, onClose }: { name: string | null; value: string; secret: boolean; onSave: (draft: VariableDraft) => Promise<unknown>; onClose?: () => void }) {
  return <InlineEdit
    label={name ?? "new variable"}
    value={{ name: name ?? "", value, secret, remove: false }}
    display={<span className="inline-variable"><code>{name}</code><span>{secret ? "Secret" : value || "—"}</span></span>}
    defaultOpen={name === null}
    onSave={onSave}
    onClose={onClose}
  >
    {(draft, setDraft) => draft.remove
      ? <span className="inline-variable-remove">Remove <code>{name}</code>? Scripts stop receiving it right away.</span>
      : <div className="inline-variable">
        <input className="mono-input" aria-label="Variable name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value.toUpperCase() })} pattern="[A-Z_][A-Z0-9_]*" title="Letters, digits and underscores, not starting with a digit" placeholder="NAME" required />
        <div><input aria-label="Variable value" value={draft.value} onChange={(event) => setDraft({ ...draft, value: event.target.value })} placeholder="Value" />
          <SecretToggle name={draft.name || "variable"} secret={draft.secret} onChange={(next) => setDraft({ ...draft, secret: next })} />
          {name !== null && <button className="icon-button account-delete" type="button" title={`Remove ${name}`} aria-label={`Remove ${name}`} onClick={() => setDraft({ ...draft, remove: true })}><Trash2 size={15} /></button>}</div>
      </div>}
  </InlineEdit>;
}
