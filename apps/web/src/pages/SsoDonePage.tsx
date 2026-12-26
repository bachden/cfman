import { useEffect, useState } from "react";
import { reportSsoDone } from "../sso-window";

export function SsoDonePage() {
  const [received, setReceived] = useState(false);
  useEffect(() => reportSsoDone(() => setReceived(true)), []);
  // Seen only if the browser does not let the window close itself.
  return <div className="app-loading">{received ? <span>You can close this window.</span> : <><div className="brand-spinner" /><span>Signing in...</span></>}</div>;
}
