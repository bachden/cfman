import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, CornerDownLeft, Download, Eye, File as FileIcon, Folder, House, RefreshCw, Search, Upload } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { toast } from "sonner";
import { ApiError } from "../api";
import { formatSize, formatTimestamp } from "../format";
import { downloadRemoteFile, listRemoteFolder, sendStoredFile, uploadRemoteFile, type RemoteEntry } from "../remote-transfer";
import type { StorageEntry, Tunnel } from "../types";
import { CopyButton } from "./CopyButton";
import { Modal } from "./Modal";
import { RemoteFilePreview } from "./RemoteFilePreview";
import { SendFilesDialog } from "./SendFilesDialog";

// Resolved by the machine: the home folder of the user its agent runs as, or
// the drive list on Windows.
const HOME = "~";

type Outgoing = {
  name: string;
  size: number;
  send: (options: { tunnelId: string; folder: string; overwrite: boolean; signal: AbortSignal; onProgress: (sent: number) => void }) => Promise<string>;
};

const fromComputer = (file: File): Outgoing => ({ name: file.name, size: file.size, send: (options) => uploadRemoteFile({ ...options, file }) });
const fromStorage = (entry: StorageEntry): Outgoing => ({ name: entry.name, size: entry.size ?? 0, send: (options) => sendStoredFile({ ...options, path: entry.path }) });

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function FileTransferPanel({ tunnel }: { tunnel: Tunnel }) {
  const queryClient = useQueryClient();
  const [path, setPath] = useState(HOME);
  const [pathInput, setPathInput] = useState(HOME);
  const [search, setSearch] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<{ folder: string; files: Outgoing[]; existing: string[] } | null>(null);
  const [previewing, setPreviewing] = useState<{ entry: RemoteEntry; path: string } | null>(null);
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Every listing is a command run on the machine, so a folder already seen
  // is shown from the cache and only re-read on request or after an upload.
  const { data, error, isFetching, isLoading, refetch } = useQuery({
    queryKey: ["remote-files", tunnel.id, path],
    queryFn: () => listRemoteFolder(tunnel.id, path),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });

  useEffect(() => { setPathInput(data?.path ?? path); }, [data?.path, path]);

  const navigate = (next: string) => { setSearch(""); setPath(next); };
  const separator = data?.separator ?? "/";
  const showMode = Boolean(data) && separator === "/";
  const columns = showMode ? 5 : 4;
  // The Windows drive list is not a folder, so nothing can be put there.
  const folder = data?.path ?? "";
  const pathOf = (entry: RemoteEntry) => !folder ? entry.name : folder.endsWith(separator) ? folder + entry.name : folder + separator + entry.name;

  const download = async (entry: RemoteEntry) => {
    const target = pathOf(entry);
    setOpening(target);
    try {
      await downloadRemoteFile(tunnel.id, target);
    } catch (failure) {
      toast.error(`${entry.name}: ${errorText(failure, "Unable to download")}`);
    } finally {
      setOpening(null);
    }
  };

  // Progress lives in a toast, not in this panel, so an upload carries on and
  // stays visible after the drawer is closed.
  const upload = async (files: Outgoing[], destination: string, overwrite: boolean) => {
    for (const file of files) {
      const controller = new AbortController();
      const id = toast.loading(`Sending ${file.name}...`);
      const cancel = { label: "Cancel", onClick: () => controller.abort() };
      let shown = -1;
      try {
        const saved = await file.send({
          tunnelId: tunnel.id,
          folder: destination,
          overwrite,
          signal: controller.signal,
          onProgress: (sent) => {
            const percent = file.size ? Math.floor((sent / file.size) * 100) : 100;
            if (percent === shown) return;
            shown = percent;
            toast.loading(`Sending ${file.name} to ${tunnel.displayName}`, { id, description: `${percent}% · ${formatSize(sent)} of ${formatSize(file.size)}`, action: cancel });
          }
        });
        toast.success(`Sent ${file.name}`, { id, description: saved, action: undefined });
      } catch (failure) {
        if (controller.signal.aborted) toast.info(`Cancelled ${file.name}`, { id, description: undefined, action: undefined });
        else toast.error(`${file.name}: ${errorText(failure, "Unable to send")}`, { id, description: undefined, action: undefined });
      }
      await queryClient.invalidateQueries({ queryKey: ["remote-files", tunnel.id, destination] });
      // The first listing is asked for with an empty path, whatever it resolves to.
      if (path !== destination) await queryClient.invalidateQueries({ queryKey: ["remote-files", tunnel.id, path] });
    }
  };

  const chooseFiles = (files: Outgoing[]) => {
    if (!files.length || !folder) return;
    const names = new Set((data?.entries ?? []).map((entry) => entry.name));
    const existing = files.map((file) => file.name).filter((name) => names.has(name));
    if (existing.length) setReplacing({ folder, files, existing });
    else void upload(files, folder, false);
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropActive(false);
    chooseFiles([...event.dataTransfer.files].map(fromComputer));
  };

  const term = search.trim().toLowerCase();
  const listed = (data?.entries ?? []).filter((entry) => showHidden || !entry.hidden);
  const hiddenCount = (data?.entries.length ?? 0) - listed.length;
  const visible = listed
    .filter((entry) => !term || entry.name.toLowerCase().includes(term))
    .sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || a.name.localeCompare(b.name, undefined, { numeric: true }));

  return <section className="tunnel-drawer-section remote-file-section">
    <header className="tunnel-section-heading">
      <div><h3>File transfer</h3><span>Files on the machine itself, streamed through cfman without being stored</span></div>
      <div className="tunnel-section-heading-actions">
        <button className="button button-secondary" type="button" onClick={() => void refetch()} disabled={isFetching}><RefreshCw size={15} className={isFetching ? "spin-icon" : undefined} />Refresh</button>
        <button className="button button-primary" type="button" onClick={() => setSending(true)} disabled={!folder || Boolean(error)}><Upload size={15} />Send files here</button>
      </div>
    </header>
    <input ref={fileInput} type="file" multiple className="file-input-hidden" onChange={(event) => {
      const chosen = [...(event.target.files ?? [])];
      event.target.value = "";
      if (!chosen.length) return;
      setSending(false);
      chooseFiles(chosen.map(fromComputer));
    }} />
    {sending && <SendFilesDialog
      folder={folder}
      onClose={() => setSending(false)}
      onComputer={() => fileInput.current?.click()}
      onStorage={(entries) => { setSending(false); chooseFiles(entries.map(fromStorage)); }}
    />}
    <div className="toolbar remote-file-toolbar">
      <button className="icon-button" type="button" title={separator === "/" ? "Home folder" : "All drives"} aria-label={separator === "/" ? "Home folder" : "All drives"} onClick={() => navigate(HOME)}><House size={15} /></button>
      <button className="icon-button" type="button" title="Parent folder" aria-label="Parent folder" disabled={!data || data.parent === null} onClick={() => navigate(data?.parent ?? "")}><ArrowUp size={15} /></button>
      <form className="remote-file-path" onSubmit={(event) => { event.preventDefault(); navigate(pathInput.trim()); }}>
        <input value={pathInput} onChange={(event) => setPathInput(event.target.value)} aria-label="Folder path on the machine" placeholder="All drives" spellCheck={false} />
        <button className="icon-button" type="submit" title="Open this path" aria-label="Open this path"><CornerDownLeft size={14} /></button>
      </form>
      <label className="search-box"><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter this folder" /></label>
      <label className="remote-file-hidden-toggle"><input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />Show hidden files</label>
    </div>
    <div
      className={`table-scroll remote-file-table ${dropActive ? "file-drop-active" : ""}`}
      onDragOver={(event) => { event.preventDefault(); if (folder && !error) setDropActive(true); }}
      onDragLeave={() => setDropActive(false)}
      onDrop={onDrop}
    >
      <table><thead><tr><th>Name</th><th>Size</th><th>Modified</th>{showMode && <th>Permissions</th>}<th aria-label="Actions" /></tr></thead><tbody>
        {isLoading
          ? <tr><td colSpan={columns}><div className="quiet-empty">Asking the machine for this folder...</div></td></tr>
          : error
            ? <tr><td colSpan={columns}><div className="quiet-empty">{error instanceof ApiError || error instanceof Error ? error.message : "Unable to read this folder"}{path && <> <button className="button button-secondary button-small" type="button" onClick={() => navigate("")}>Back to the top</button></>}</div></td></tr>
            : visible.length === 0
              ? <tr><td colSpan={columns}><div className="quiet-empty">{term ? "Nothing in this folder matches." : hiddenCount ? `This folder only has hidden files (${hiddenCount}).` : "This folder is empty. Drop files here to send them."}</div></td></tr>
              : visible.map((entry) => {
                const entryPath = pathOf(entry);
                const open = () => { if (entry.kind === "folder") navigate(entryPath); };
                return <tr key={entry.name} className="data-row" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.target === event.currentTarget && event.key === "Enter") open(); }}>
                  <td><div className="primary-cell file-name-cell"><strong>{entry.kind === "folder" ? <Folder size={14} className="file-folder-icon" /> : <FileIcon size={14} className="file-file-icon" />}{entry.name}</strong></div></td>
                  <td>{formatSize(entry.size)}</td>
                  <td>{formatTimestamp(entry.modifiedAt)}</td>
                  {showMode && <td className="remote-file-mode">{entry.mode ?? "-"}</td>}
                  <td onClick={(event) => event.stopPropagation()}><div className="file-row-actions">
                    <CopyButton value={entryPath} label="Copy path" iconOnly />
                    {entry.kind === "file" && <button className="icon-button" type="button" title="Preview" aria-label={`Preview ${entry.name}`} onClick={() => setPreviewing({ entry, path: entryPath })}><Eye size={15} /></button>}
                    {entry.kind === "file" && <button className="icon-button" type="button" title="Download" aria-label={`Download ${entry.name}`} disabled={opening !== null} onClick={() => void download(entry)}>{opening === entryPath ? <RefreshCw size={15} className="spin-icon" /> : <Download size={15} />}</button>}
                  </div></td>
                </tr>;
              })}
      </tbody></table>
    </div>
    {data?.truncated && <p className="field-note">Only the first {data.entries.length.toLocaleString()} entries are shown. Type a path above to go straight to a folder.</p>}
    {previewing && <RemoteFilePreview
      tunnelId={tunnel.id}
      path={previewing.path}
      entry={previewing.entry}
      downloading={opening !== null}
      onDownload={() => void download(previewing.entry)}
      onClose={() => setPreviewing(null)}
    />}
    <Modal open={Boolean(replacing)} title="Replace existing files?" onClose={() => setReplacing(null)}>
      <div className="form-stack">
        <p className="field-note"><code>{replacing?.existing.join(", ")}</code> already exist{replacing?.existing.length === 1 ? "s" : ""} in <code>{replacing?.folder}</code>. Replacing cannot be undone.</p>
        <div className="form-actions">
          <button className="button button-secondary cancel-button-left" type="button" onClick={() => setReplacing(null)}>Cancel</button>
          <button className="button button-danger" type="button" onClick={() => { if (replacing) void upload(replacing.files, replacing.folder, true); setReplacing(null); }}>Replace</button>
        </div>
      </div>
    </Modal>
  </section>;
}
