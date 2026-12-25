import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Smartphone } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "../api";
import type { TwoFactorStatus } from "../types";
import { CopyButton } from "./CopyButton";
import { FieldHelp } from "./FieldHelp";
import { Modal } from "./Modal";

type Dialog = "setup" | "backup-codes" | "disable";

const ENDPOINT = "/api/auth/two-factor";

export function TwoFactorSection() {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const { data: status, error: statusError } = useQuery({ queryKey: ["two-factor"], queryFn: () => api.get<TwoFactorStatus>(ENDPOINT) });

  const start = useMutation({
    mutationFn: (password: string) => api.post<{ secret: string; uri: string }>(`${ENDPOINT}/setup`, { password }),
    onSuccess: setSetup
  });
  const save = useMutation({
    mutationFn: ({ path, body }: { path: "enable" | "backup-codes" | "disable"; body: { code: string; password?: string } }) =>
      api.post<{ backupCodes?: string[] }>(`${ENDPOINT}/${path}`, body),
    onSuccess: async (result, { path }) => {
      setBackupCodes(result.backupCodes ?? null);
      close();
      toast.success(path === "enable" ? "Two-factor authentication is on" : path === "disable" ? "Two-factor authentication is off" : "Backup codes replaced");
      await queryClient.invalidateQueries({ queryKey: ["two-factor"] });
    }
  });
  const open = (next: Dialog) => { start.reset(); save.reset(); setSetup(null); setDialog(next); };
  const close = () => { setDialog(null); setSetup(null); };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = form.get("password")?.toString() ?? "";
    const code = form.get("code")?.toString() ?? "";
    if (dialog === "setup") {
      if (setup) save.mutate({ path: "enable", body: { code } });
      else start.mutate(password);
    } else if (dialog) {
      save.mutate({ path: dialog, body: { password, code } });
    }
  };

  const pending = start.isPending || save.isPending;
  const failure = save.error ?? start.error;
  const title = dialog === "disable" ? "Turn off two-factor authentication" : dialog === "backup-codes" ? "New backup codes" : "Set up two-factor authentication";
  const action = dialog === "disable" ? "Turn off" : dialog === "backup-codes" ? "Replace codes" : setup ? "Turn on" : "Continue";

  return <section className="settings-section">
    <header>
      <span><Smartphone size={19} /></span>
      <div className="settings-heading-copy"><h2>Two-factor authentication</h2><small>Asks for a code from an authenticator app each time you sign in.</small></div>
      {status && !status.enabled && <button className="button button-primary button-small" type="button" onClick={() => open("setup")}>Set up</button>}
      {status?.enabled && <>
        <button className="button button-secondary button-small" type="button" onClick={() => open("backup-codes")}>New backup codes</button>
        <button className="button button-danger button-small" type="button" onClick={() => open("disable")}>Turn off</button>
      </>}
    </header>
    {backupCodes && <div className="mcp-secret-panel backup-codes-panel">
      <div><strong>Save these backup codes now</strong><span>They are shown only once. Each one signs you in once if you lose your phone.</span></div>
      <ul>{backupCodes.map((code) => <li key={code}><code>{code}</code></li>)}</ul>
      <div className="backup-codes-actions"><CopyButton value={backupCodes.join("\n")} label="Copy codes" /><button className="button button-secondary button-small" type="button" onClick={() => setBackupCodes(null)}>I saved them</button></div>
    </div>}
    {!status
      ? <div className="quiet-empty">{statusError ? statusError.message : "Loading..."}</div>
      : <dl className="account-profile">
        <div><dt>Status</dt><dd>{status.enabled ? "On" : "Off"}</dd></div>
        {status.enabled && <>
          <div><dt>Turned on</dt><dd>{status.enabledAt && new Date(status.enabledAt).toLocaleString()}</dd></div>
          <div><dt>Backup codes left</dt><dd>{status.backupCodesLeft <= 2 ? <span className="warning-text">{status.backupCodesLeft}</span> : status.backupCodesLeft}</dd></div>
        </>}
      </dl>}

    <Modal open={dialog !== null} title={title} onClose={close}>
      <form className="form-stack" onSubmit={submit}>
        {failure && <div className="form-error" role="alert">{failure.message}</div>}
        {dialog === "backup-codes" && <p className="field-note">Your current backup codes stop working.</p>}
        {dialog === "disable" && <p className="field-note">Your password alone will be enough to sign in, and your backup codes are deleted.</p>}
        {setup
          ? <>
            <p className="field-note">Scan this with an authenticator app, such as Google Authenticator or 1Password, then enter the code it shows. Your other sessions are signed out.</p>
            <div className="two-factor-qr"><QRCodeSVG value={setup.uri} size={184} marginSize={2} title="QR code for your authenticator app" /></div>
            <div className="field"><span className="field-label">Or enter this key by hand</span><div className="two-factor-key"><code>{setup.secret.match(/.{1,4}/g)?.join(" ")}</code><CopyButton value={setup.secret} label="Copy key" /></div></div>
          </>
          : <label className="field"><span className="field-label">Your password</span><input name="password" type="password" autoComplete="current-password" maxLength={200} required autoFocus /></label>}
        {(setup || dialog !== "setup") && <label className="field">
          <span className="field-label">{setup ? "Code from the app" : <>Code <FieldHelp text="The six digits from your authenticator app, or one of your backup codes." /></>}</span>
          <input name="code" inputMode={setup ? "numeric" : "text"} autoComplete="one-time-code" maxLength={40} required autoFocus={setup !== null} />
        </label>}
        <div className="form-actions"><button className="button button-secondary cancel-button-left" type="button" onClick={close}>Cancel</button><button className={`button ${dialog === "disable" ? "button-danger" : "button-primary"}`} type="submit" disabled={pending}>{pending ? "Checking..." : action}</button></div>
      </form>
    </Modal>
  </section>;
}
