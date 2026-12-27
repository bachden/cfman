import { CloudCog, ExternalLink, Eye, EyeOff, LockKeyhole, ShieldCheck, UserRound } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api } from "../api";
import { FieldHelp } from "../components/FieldHelp";
import { openSsoWindow } from "../sso-window";
import type { User } from "../types";

// Why the server sent the browser back here instead of signing it in.
const SSO_ERRORS: Record<string, string> = {
  cancelled: "The sign-in was cancelled in Keycloak.",
  disabled: "Signing in with Keycloak is turned off.",
  expired: "The Keycloak sign-in took too long or began at another address. Try again.",
  no_role: "Your Keycloak account has no role that gives access here. Ask your Keycloak administrator for one.",
  username_invalid: "Your Keycloak username cannot be used here. Ask an administrator.",
  username_taken: "A user with your username already exists here and is not linked to your Keycloak account. Ask an administrator.",
  unavailable: "Unable to sign in with Keycloak. Try again, or ask the owner to check the audit log and the SSO settings."
};

const ssoError = (code: string) => SSO_ERRORS[code] ?? SSO_ERRORS.unavailable!;

function ssoErrorFromUrl(): string {
  const code = new URLSearchParams(window.location.search).get("sso_error");
  return code ? ssoError(code) : "";
}

export function LoginPage({ onLogin }: { onLogin: (user: User) => void }) {
  const [username, setUsername] = useState("root");
  const [password, setPassword] = useState("");
  const [codeStep, setCodeStep] = useState(false);
  const [code, setCode] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(ssoErrorFromUrl);
  const [submitting, setSubmitting] = useState(false);

  const { data: sso } = useQuery({ queryKey: ["auth", "sso"], queryFn: () => api.get<{ enabled: boolean; host: string | null }>("/api/auth/sso") });
  // So that a reload does not show the same error again.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("sso_error")) return;
    url.searchParams.delete("sso_error");
    window.history.replaceState(null, "", url);
  }, []);

  const stopWaiting = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWaiting.current?.(), []);
  const signInWithKeycloak = () => {
    setError("");
    stopWaiting.current?.();
    stopWaiting.current = openSsoWindow((code) => {
      if (code) { setError(ssoError(code)); return; }
      api.get<{ user: User }>("/api/auth/me").then(({ user }) => onLogin(user), () => setError(ssoError("unavailable")));
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const result = await api.post<{ user: User } | { twoFactorRequired: true }>("/api/auth/login", { username, password, ...(codeStep ? { code } : {}) });
      if ("user" in result) onLogin(result.user);
      else setCodeStep(true);
    } catch (requestError) {
      setError(requestError instanceof ApiError ? requestError.message : "Unable to sign in");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-panel">
        <div className="login-brand"><span><CloudCog size={23} /></span><strong>cfman</strong></div>
        <form onSubmit={submit}>
          <div className="login-heading"><h1>{codeStep ? "Enter your code" : "Sign in"}</h1><p>{codeStep ? `Two-factor authentication for ${username.trim()}` : "Tunnel operations"}</p></div>
          {error && <div className="form-error" role="alert">{error}</div>}
          {codeStep ? <label className="field" key="code">
            <span className="field-label">Code <FieldHelp text="The six digits from your authenticator app. If you do not have your phone, enter one of your backup codes. Without those either, ask an administrator to reset two-factor authentication." /></span>
            <div className="input-with-icon"><ShieldCheck size={17} /><input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" autoCapitalize="off" spellCheck={false} maxLength={40} placeholder="Authenticator or backup code" required autoFocus /></div>
          </label> : <>
            <label className="field">
              <span className="field-label">Username <FieldHelp text="The local CFMan administrator username, not a Cloudflare login. A new installation starts with root." /></span>
              <div className="input-with-icon"><UserRound size={17} /><input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" required /></div>
            </label>
            <label className="field">
              <span className="field-label">Password <FieldHelp text="The local CFMan administrator password. Do not enter your Cloudflare account password or API token here." /></span>
              <div className="input-with-icon"><LockKeyhole size={17} /><input type={showPassword ? "text" : "password"} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required /><button type="button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? "Hide password" : "Show password"}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
            </label>
          </>}
          <button className="button button-primary login-submit" type="submit" disabled={submitting}>{submitting ? "Signing in..." : "Sign in"}</button>
          {codeStep && <button className="button button-secondary" type="button" disabled={submitting} onClick={() => { setCodeStep(false); setCode(""); setPassword(""); setError(""); }}>Back</button>}
          {!codeStep && sso?.enabled && <div className="login-sso">
            <span className="login-divider">or</span>
            <button className="button button-secondary login-submit" type="button" onClick={signInWithKeycloak}><ExternalLink size={15} />Sign in with Keycloak</button>
            <p className="field-note">Opens <strong>{sso.host}</strong> in a new window. Enter your Keycloak password only there; the form above is for accounts created in cfman.</p>
          </div>}
        </form>
        <div className="login-foot">Authorized personnel only</div>
      </div>
      <div className="login-context">
        <div className="network-lines" aria-hidden="true"><i /><i /><i /><i /></div>
        <div className="context-copy"><span>CFMan infrastructure</span><strong>Tunnel Network Operations</strong></div>
        <div className="context-stats"><div><strong>Control plane</strong><span>Cloudflare Tunnel</span></div><div><strong>Asia Pacific</strong><span>Operations region</span></div></div>
      </div>
    </div>
  );
}
