// Keycloak is opened in a window of its own, which ends on SSO_DONE_PATH and
// tells the sign-in page how it went. A channel is used rather than
// window.opener, which a page passed on the way may have cut off.
export const SSO_DONE_PATH = "/sso/done";

const START_URL = "/api/auth/sso/start";
const WIDTH = 480;
const HEIGHT = 720;

type Message = { type: "done"; error: string | null } | { type: "received" };
const openChannel = () => new BroadcastChannel("cfman-sso");

/** Calls back when the window is done. Returns how to stop waiting for it. */
export function openSsoWindow(onDone: (error: string | null) => void): () => void {
  const left = Math.max(0, window.screenX + (window.outerWidth - WIDTH) / 2);
  const top = Math.max(0, window.screenY + (window.outerHeight - HEIGHT) / 2);
  const opened = window.open(START_URL, "cfman-sso", `popup,width=${WIDTH},height=${HEIGHT},left=${left},top=${top}`);
  if (!opened) {
    // Blocked by the browser: sign in in this tab, which SSO_DONE_PATH allows for.
    window.location.assign(START_URL);
    return () => {};
  }
  opened.focus();
  const channel = openChannel();
  channel.onmessage = (event: MessageEvent<Message>) => {
    if (event.data.type !== "done") return;
    channel.postMessage({ type: "received" } satisfies Message);
    channel.close();
    onDone(event.data.error);
  };
  return () => channel.close();
}

/** For SSO_DONE_PATH. Goes on in this window when no sign-in page is waiting. */
export function reportSsoDone(onReceived: () => void): () => void {
  const error = new URLSearchParams(window.location.search).get("error");
  const channel = openChannel();
  const alone = window.setTimeout(() => window.location.replace(error ? `/?sso_error=${encodeURIComponent(error)}` : "/"), 1_000);
  channel.onmessage = (event: MessageEvent<Message>) => {
    if (event.data.type !== "received") return;
    window.clearTimeout(alone);
    onReceived();
    window.close();
  };
  channel.postMessage({ type: "done", error } satisfies Message);
  return () => { window.clearTimeout(alone); channel.close(); };
}
