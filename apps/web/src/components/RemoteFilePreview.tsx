import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { formatSize } from "../format";
import { previewRemoteFile, type RemoteEntry } from "../remote-transfer";
import { Modal } from "./Modal";

export function RemoteFilePreview({ tunnelId, path, entry, downloading, onDownload, onClose }: {
  tunnelId: string;
  path: string;
  entry: RemoteEntry;
  downloading: boolean;
  onDownload: () => void;
  onClose: () => void;
}) {
  // Read again on every opening: a log looked at twice should not be stale.
  const { data, error, isFetching } = useQuery({
    queryKey: ["remote-file-preview", tunnelId, path],
    queryFn: ({ signal }) => previewRemoteFile(tunnelId, path, entry.name, entry.size, signal),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  return <Modal open title={entry.name} width="extra-wide" onClose={onClose}>
    <div className="form-stack">
      <div className="remote-preview">
        {isFetching ? <div className="quiet-empty">Reading the file from the machine...</div>
          : error ? <div className="quiet-empty">{error instanceof Error ? error.message : "Unable to preview this file"}</div>
            : data?.kind === "none" ? <div className="quiet-empty">{data.reason} Download it instead.</div>
              : data?.kind === "text" ? data.text ? <pre>{data.text}</pre> : <div className="quiet-empty">This file is empty.</div>
                : data ? <BlobPreview kind={data.kind} blob={data.blob} name={entry.name} /> : null}
      </div>
      {!isFetching && data?.kind === "text" && data.shownBytes < data.fileSize && <p className="field-note">Only the first {formatSize(data.shownBytes)} of {formatSize(data.fileSize)} are shown.</p>}
      <div className="form-actions">
        <button className="button button-secondary cancel-button-left" type="button" onClick={onClose}>Close</button>
        <button className="button button-primary" type="button" disabled={downloading} onClick={onDownload}><Download size={15} />Download</button>
      </div>
    </div>
  </Modal>;
}

function BlobPreview({ kind, blob, name }: { kind: "image" | "pdf"; blob: Blob; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    const created = URL.createObjectURL(blob);
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [blob]);
  if (broken) return <div className="quiet-empty">The browser cannot display this image. Download it instead.</div>;
  if (!url) return null;
  // An SVG inside <img> cannot run scripts.
  return kind === "image" ? <img src={url} alt={name} onError={() => setBroken(true)} /> : <iframe src={url} title={name} />;
}
