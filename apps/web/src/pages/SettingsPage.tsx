import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Braces, Cloud, FolderOpen, Globe2, HardDrive, Save, Sparkles } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ApiError, api } from "../api";
import { FieldHelp } from "../components/FieldHelp";
import { AddVariableButton, ExecutionVariablesEditor } from "../components/ExecutionVariablesEditor";
import { PageHeader } from "../components/PageHeader";
import { BRAND_ICON_COMPONENTS, BRAND_ICON_OPTIONS } from "../components/brand-icons";
import type { AppSettings, Branding, ExecutionVariables, FileStorageInfo } from "../types";

// Mirrors MIN_UPLOAD_MB / MAX_UPLOAD_MB on the server so the input bounds the
// value before a request that would only be rejected.
const MIN_UPLOAD_MB = 1;
const MAX_UPLOAD_MB = 20_480;

export function SettingsPage() {
  const queryClient = useQueryClient();
  const [settingsError, setSettingsError] = useState("");
  const [globalVariables, setGlobalVariables] = useState<ExecutionVariables>({});
  const { data: settingsData, isLoading: settingsLoading } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<{ settings: AppSettings }>("/api/settings")
  });
  const updateSettings = useMutation({
    mutationFn: (body: Pick<AppSettings, "publicBaseUrl">) => api.put<{ settings: AppSettings }>("/api/settings", body),
    onSuccess: (data) => {
      queryClient.setQueryData(["settings"], data);
      setSettingsError("");
      toast.success("Public base URL updated");
    },
    onError: (requestError) => setSettingsError(requestError instanceof ApiError ? requestError.message : "Unable to update public base URL")
  });
  useEffect(() => { if (settingsData?.settings.executionVariables) setGlobalVariables(settingsData.settings.executionVariables); }, [settingsData?.settings.executionVariables]);
  const fileStorage = settingsData?.settings.fileStorage;
  const storedMaxUploadMb = fileStorage ? Math.round(fileStorage.maxUploadBytes / (1024 * 1024)) : null;
  const [maxUploadMb, setMaxUploadMb] = useState("");
  useEffect(() => { if (storedMaxUploadMb !== null) setMaxUploadMb(String(storedMaxUploadMb)); }, [storedMaxUploadMb]);
  const parsedMaxUploadMb = Number(maxUploadMb);
  const maxUploadChanged = Number.isInteger(parsedMaxUploadMb)
    && parsedMaxUploadMb >= MIN_UPLOAD_MB
    && parsedMaxUploadMb <= MAX_UPLOAD_MB
    && parsedMaxUploadMb !== storedMaxUploadMb;
  const updateFileStorage = useMutation({
    mutationFn: () => api.put<{ fileStorage: FileStorageInfo }>("/api/settings/file-storage", { maxUploadMb: parsedMaxUploadMb }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      // The Files page reads the limit from its own listing response, so its
      // client-side pre-check has to be refetched too.
      await queryClient.invalidateQueries({ queryKey: ["files"] });
      toast.success("Upload limit updated");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Unable to update the upload limit")
  });
  const [branding, setBranding] = useState<Branding | null>(null);
  useEffect(() => { if (settingsData?.settings.branding) setBranding(settingsData.settings.branding); }, [settingsData?.settings.branding]);
  const updateBranding = useMutation({
    mutationFn: () => api.put<{ branding: Branding }>("/api/settings/branding", branding),
    onSuccess: (data) => {
      queryClient.setQueryData<{ settings: AppSettings }>(["settings"], (current) => current ? { settings: { ...current.settings, branding: data.branding } } : current);
      toast.success("Branding updated");
    },
    onError: (requestError) => toast.error(requestError instanceof ApiError ? requestError.message : "Unable to update branding")
  });
  const updateExecutionVariables = useMutation({
    mutationFn: () => api.put<{ variables: ExecutionVariables }>("/api/settings/execution-variables", { variables: globalVariables }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      toast.success("Global environment variables updated");
    },
    onError: (requestError) => toast.error(requestError instanceof Error ? requestError.message : "Unable to update global environment variables")
  });
  const submitSettings = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    updateSettings.mutate({ publicBaseUrl: form.get("publicBaseUrl")?.toString() ?? "" });
  };
  return <div className="page settings-page">
    <PageHeader title="Settings" eyebrow="System" />
    <section className="settings-section">
      <header><span><Globe2 size={19} /></span><div><h2>Public access</h2></div></header>
      <form className="settings-form" key={settingsData?.settings.publicBaseUrl} onSubmit={submitSettings}>
        {settingsError && <div className="form-error">{settingsError}</div>}
        <label className="field"><span className="field-label">Public base URL <FieldHelp text="The HTTPS origin reachable from tunnel machines. Enrollment commands, installer callback URLs, and the MCP endpoint use this value. Enter a full origin without a path." /></span><input name="publicBaseUrl" defaultValue={settingsData?.settings.publicBaseUrl ?? ""} placeholder="https://cfman.example.com" disabled={settingsLoading} required /></label>
        <button className="button button-primary" disabled={settingsLoading || updateSettings.isPending}><Save size={15} />{updateSettings.isPending ? "Saving..." : "Save URL"}</button>
      </form>
    </section>

    <section className="settings-section">
      <header><span><Sparkles size={19} /></span><div><h2>Branding</h2></div></header>
      <div className="settings-form branding-settings-form">
        <div className="branding-icon-picker">
          {BRAND_ICON_OPTIONS.map((option) => {
            const OptionIcon = BRAND_ICON_COMPONENTS[option];
            return <button key={option} type="button" className={`branding-icon-option ${branding?.icon === option ? "active" : ""}`} aria-label={`Use ${option} icon`} aria-pressed={branding?.icon === option} onClick={() => setBranding((current) => current ? { ...current, icon: option } : current)}><OptionIcon size={17} /></button>;
          })}
        </div>
        <label className="field"><span className="field-label">Title <FieldHelp text="Shown next to the icon at the top of the sidebar on every page. Keep it short." /></span><input value={branding?.title ?? ""} maxLength={40} onChange={(event) => setBranding((current) => current ? { ...current, title: event.target.value } : current)} placeholder="CFMan" /></label>
        <label className="field"><span className="field-label">Subtitle <FieldHelp text="A short tagline shown under the title in the sidebar." /></span><input value={branding?.subtitle ?? ""} maxLength={80} onChange={(event) => setBranding((current) => current ? { ...current, subtitle: event.target.value } : current)} placeholder="Easy Cloudflare tunnels" /></label>
        <div className="form-actions"><button className="button button-primary" type="button" disabled={!branding || updateBranding.isPending} onClick={() => updateBranding.mutate()}><Save size={15} />{updateBranding.isPending ? "Saving..." : "Save branding"}</button></div>
      </div>
    </section>

    <section className="settings-section">
      <header><span><FolderOpen size={19} /></span><div className="settings-heading-copy"><h2>File storage</h2><small>Which storage is in use, and where it lives, comes from the service environment and cannot be changed here - so a path means the same thing to the webapp, an automation script, and an enrolled machine no matter what is behind it. The upload limit is set here.</small></div></header>
      <div className="settings-form">
        <div className="file-storage-summary">
          <div>
            <span className="file-storage-chip">
              {fileStorage?.driver === "s3" ? <Cloud size={13} /> : <HardDrive size={13} />}
              {fileStorage ? (fileStorage.driver === "s3" ? "S3-compatible bucket" : "Local directory") : "Loading..."}
            </span>
            {fileStorage && !fileStorage.configured && <span className="file-storage-summary-error">{fileStorage.error}</span>}
          </div>
          {fileStorage && <dl>
            <div><dt>Machine upload folder <FieldHelp text="An enrolled machine can read the whole store but may only write inside this folder, derived from its tunnel's tenant code and tunnel code. Scripts receive the resolved path as CFMAN_FILES_UPLOAD_ROOT." /></dt><dd><code>{fileStorage.tunnelUploadPrefix}/&lt;tenant code&gt;/&lt;tunnel code&gt;/</code></dd></div>
          </dl>}
        </div>
        <label className="field file-storage-limit-field">
          <span className="field-label">Maximum upload size (MB per file) <FieldHelp text="Applies to every upload: the Files page, the API, and a script pushing a file from an enrolled machine. An upload past the limit is refused on its declared size before any of it is stored. Takes effect immediately; no restart." /></span>
          <input type="number" min={MIN_UPLOAD_MB} max={MAX_UPLOAD_MB} step={1} value={maxUploadMb} onChange={(event) => setMaxUploadMb(event.target.value)} disabled={settingsLoading} />
        </label>
        <div className="form-actions">
          <span>{storedMaxUploadMb !== null && Number(maxUploadMb) !== storedMaxUploadMb ? `Saved value: ${storedMaxUploadMb} MB` : "\u00a0"}</span>
          <button className="button button-primary" type="button" disabled={!maxUploadChanged || updateFileStorage.isPending} onClick={() => updateFileStorage.mutate()}><Save size={15} />{updateFileStorage.isPending ? "Saving..." : "Save upload limit"}</button>
        </div>
      </div>
    </section>

    <section className="settings-section execution-variable-settings-section">
      <header><span><Braces size={19} /></span><div className="settings-heading-copy"><h2>Global environment variables</h2><small>Inherited by every saved and inline script execution. Account, zone, tunnel, computer, and run overrides take precedence.</small></div></header>
      <div className="settings-form execution-variable-settings-body"><ExecutionVariablesEditor variables={globalVariables} savedVariables={settingsData?.settings.executionVariables ?? {}} onChange={setGlobalVariables} /><div className="form-actions"><AddVariableButton variables={globalVariables} onChange={setGlobalVariables} /><button className="button button-primary" type="button" disabled={settingsLoading || updateExecutionVariables.isPending} onClick={() => updateExecutionVariables.mutate()}><Save size={15} />{updateExecutionVariables.isPending ? "Saving..." : "Save variables"}</button></div></div>
    </section>
  </div>;
}
