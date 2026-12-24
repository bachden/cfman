import { api, ApiError } from "./api";

export type RemoteEntry = { name: string; kind: "folder" | "file" | "other"; size: number | null; modifiedAt: string | null };
export type RemoteListing = { path: string; parent: string | null; separator: string; truncated: boolean; entries: RemoteEntry[] };
type PreparedTransfer = { name: string; size: number; path: string; url: string };
type TransferState = { received: number; size: number; done: boolean; path?: string };

const MB = 1024 * 1024;
const MIN_CHUNK = MB;
// Below the 100 MB Cloudflare accepts in one proxied request body.
const MAX_CHUNK = 64 * MB;
const STALL_MS = 100_000;

export function listRemoteFolder(tunnelId: string, path: string): Promise<RemoteListing> {
  return api.get<RemoteListing>(`/api/tunnels/${tunnelId}/remote-files${path ? `?path=${encodeURIComponent(path)}` : ""}`);
}

// Asks the machine for the file first, so a file that cannot be read is an
// error message; only then is the browser's own download pointed at the
// stream, which keeps the file out of this page's memory.
export async function downloadRemoteFile(tunnelId: string, path: string): Promise<void> {
  const prepared = await api.post<PreparedTransfer>(`/api/tunnels/${tunnelId}/remote-files/downloads`, { path });
  const link = document.createElement("a");
  link.href = prepared.path;
  link.download = prepared.name;
  document.body.append(link);
  link.click();
  link.remove();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a file in consecutive requests that cfman passes on as one stream.
 * The request size follows the connection, and backs off when a proxy in
 * front of cfman refuses it. After a failed request the server is asked how
 * much the machine has been sent, and the upload continues from there.
 */
export async function uploadRemoteFile(input: {
  tunnelId: string;
  folder: string;
  file: File;
  overwrite: boolean;
  signal: AbortSignal;
  onProgress: (sent: number) => void;
}): Promise<string> {
  const { file, signal } = input;
  const prepared = await api.post<PreparedTransfer>(`/api/tunnels/${input.tunnelId}/remote-files/uploads`, {
    folder: input.folder,
    name: file.name,
    size: file.size,
    overwrite: input.overwrite
  });
  const cancel = () => { void api.delete(prepared.path).catch(() => undefined); };
  signal.addEventListener("abort", cancel);
  try {
    if (signal.aborted) { cancel(); signal.throwIfAborted(); }
    let state: TransferState = { received: 0, size: file.size, done: false };
    let chunk = 4 * MB;
    let cap = MAX_CHUNK;
    let movedAt = Date.now();
    while (!state.done) {
      const offset = state.received;
      const length = Math.min(chunk, file.size - offset);
      let next: TransferState | null = null;
      try {
        if (length > 0) {
          const startedAt = Date.now();
          next = await sendSlice(`${prepared.path}/content?offset=${offset}`, file.slice(offset, offset + length), signal, (sent) => input.onProgress(offset + sent));
          const spent = Date.now() - startedAt;
          if (spent < 5_000) chunk = Math.min(cap, chunk * 2);
          else if (spent > 20_000) chunk = Math.max(MIN_CHUNK, chunk / 2);
        } else {
          await pause(500);
          next = await api.get<TransferState>(prepared.path);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ApiError && error.status === 413) cap = Math.max(MIN_CHUNK, Math.floor(length / 2));
        chunk = Math.min(cap, Math.max(MIN_CHUNK, Math.floor(chunk / 2)));
        await pause(1_000);
        try {
          next = await api.get<TransferState>(prepared.path);
        } catch (stateError) {
          // 404 and 410 mean the transfer is over, and say why.
          if (stateError instanceof ApiError && [404, 410].includes(stateError.status)) throw stateError;
        }
      }
      signal.throwIfAborted();
      if (next && (next.received > offset || next.done)) movedAt = Date.now();
      else if (Date.now() - movedAt > STALL_MS) {
        cancel();
        throw new Error("The connection to cfman stalled");
      }
      if (next) {
        state = next;
        input.onProgress(state.received);
      }
    }
    return state.path ?? file.name;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// The server does the sending; this only follows it.
export async function sendStoredFile(input: {
  tunnelId: string;
  path: string;
  folder: string;
  overwrite: boolean;
  signal: AbortSignal;
  onProgress: (sent: number) => void;
}): Promise<string> {
  const { signal } = input;
  const prepared = await api.post<PreparedTransfer>(`/api/tunnels/${input.tunnelId}/remote-files/uploads/from-storage`, {
    path: input.path,
    folder: input.folder,
    overwrite: input.overwrite
  });
  const cancel = () => { void api.delete(prepared.path).catch(() => undefined); };
  signal.addEventListener("abort", cancel);
  try {
    if (signal.aborted) cancel();
    let answeredAt = Date.now();
    for (;;) {
      signal.throwIfAborted();
      try {
        const state = await api.get<TransferState>(prepared.path);
        answeredAt = Date.now();
        input.onProgress(state.received);
        if (state.done) return state.path ?? prepared.name;
      } catch (error) {
        signal.throwIfAborted();
        // A failed poll does not touch the transfer, so only its own verdict
        // or a long silence ends the wait.
        if (error instanceof ApiError && [404, 410].includes(error.status)) throw error;
        if (Date.now() - answeredAt > STALL_MS) throw new Error("Lost contact with cfman; the transfer may still be running");
      }
      await pause(1_000);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// XMLHttpRequest because fetch cannot report how much of a body has gone out.
function sendSlice(url: string, body: Blob, signal: AbortSignal, onProgress: (sent: number) => void): Promise<TransferState> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    signal.addEventListener("abort", abort, { once: true });
    request.open("PUT", url);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.upload.onprogress = (event) => onProgress(event.loaded);
    request.onloadend = () => {
      signal.removeEventListener("abort", abort);
      let payload: (TransferState & { error?: string }) | null = null;
      try { payload = JSON.parse(request.responseText) as TransferState & { error?: string }; } catch { /* a proxy's own error page */ }
      if (request.status === 200 && payload) resolve(payload);
      else reject(new ApiError(payload?.error ?? "The upload was interrupted", request.status));
    };
    request.send(body);
  });
}
