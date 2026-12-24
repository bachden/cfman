import { useQuery } from "@tanstack/react-query";
import { ChevronRight, File as FileIcon, Folder, HardDrive, MonitorUp } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { formatSize } from "../format";
import type { FolderListing, StorageEntry } from "../types";
import { Modal } from "./Modal";

export function SendFilesDialog({ folder, onClose, onComputer, onStorage }: {
  folder: string;
  onClose: () => void;
  onComputer: () => void;
  onStorage: (entries: StorageEntry[]) => void;
}) {
  const [browsing, setBrowsing] = useState(false);
  const [path, setPath] = useState("");
  // Kept across folders, so one send can gather files from several.
  const [selected, setSelected] = useState<StorageEntry[]>([]);
  const { data, error, isLoading } = useQuery({
    queryKey: ["files", path],
    queryFn: () => api.get<FolderListing>(`/api/files${path ? `?path=${encodeURIComponent(path)}` : ""}`),
    enabled: browsing,
    retry: false
  });
  const toggle = (entry: StorageEntry) => setSelected((current) =>
    current.some((item) => item.path === entry.path) ? current.filter((item) => item.path !== entry.path) : [...current, entry]);
  const segments = path ? path.split("/") : [];
  const total = selected.reduce((sum, entry) => sum + (entry.size ?? 0), 0);

  if (!browsing) return <Modal open title="Send files" onClose={onClose}>
    <div className="form-stack">
      <p className="field-note">Into <code>{folder}</code> on the machine.</p>
      <div className="send-source-options">
        <button type="button" onClick={onComputer}><MonitorUp size={20} /><strong>From this computer</strong><span>Choose files here and stream them to the machine.</span></button>
        <button type="button" onClick={() => setBrowsing(true)}><HardDrive size={20} /><strong>From cfman file storage</strong><span>Send files already stored under Files.</span></button>
      </div>
    </div>
  </Modal>;

  return <Modal open title="Send from file storage" width="wide" onClose={onClose}>
    <div className="form-stack">
      <p className="field-note">Into <code>{folder}</code> on the machine.</p>
      <nav className="file-breadcrumb" aria-label="Storage folder">
        <button type="button" onClick={() => setPath("")} disabled={!path}>Storage root</button>
        {segments.map((segment, index) => {
          const target = segments.slice(0, index + 1).join("/");
          return <span key={target}><ChevronRight size={13} /><button type="button" onClick={() => setPath(target)} disabled={target === path}>{segment}</button></span>;
        })}
      </nav>
      <div className="storage-picker-list">
        {isLoading ? <div className="quiet-empty">Loading folder...</div>
          : error ? <div className="quiet-empty">{error instanceof Error ? error.message : "Unable to read this folder"}</div>
            : !data?.entries.length ? <div className="quiet-empty">This folder is empty.</div>
              : data.entries.map((entry) => entry.kind === "folder"
                ? <button key={entry.path} type="button" className="storage-picker-row" onClick={() => setPath(entry.path)}><Folder size={14} className="file-folder-icon" /><span>{entry.name}</span><ChevronRight size={14} /></button>
                : <label key={entry.path} className="storage-picker-row"><input type="checkbox" checked={selected.some((item) => item.path === entry.path)} onChange={() => toggle(entry)} /><FileIcon size={14} className="file-file-icon" /><span>{entry.name}</span><small>{formatSize(entry.size)}</small></label>)}
      </div>
      <div className="form-actions">
        <button className="button button-secondary cancel-button-left" type="button" onClick={() => setBrowsing(false)}>Back</button>
        <button className="button button-primary" type="button" disabled={!selected.length} onClick={() => onStorage(selected)}>{selected.length ? `Send ${selected.length} file${selected.length === 1 ? "" : "s"} (${formatSize(total)})` : "Send"}</button>
      </div>
    </div>
  </Modal>;
}
