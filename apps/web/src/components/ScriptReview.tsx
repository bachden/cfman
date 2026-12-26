import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Archive, Check, Undo2, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "../api";
import type { ManagedScript, ManagedScriptVersion, ScriptChangeRequest } from "../types";
import { useCurrentUser } from "./CurrentUser";
import { useScriptReviews } from "./useScriptReviews";
import { useDrawers } from "./DrawerContext";
import { Modal } from "./Modal";
import { ScriptDiff } from "./ScriptEditor";

const changeLabels: Record<string, string> = { name: "Name", language: "Language", description: "Description", defaultTimeoutMs: "Default timeout" };
const changeValue = (key: string, value: unknown) => key === "defaultTimeoutMs" ? `${Number(value) / 1000} s` : String(value) || "(empty)";

/** Approve and reject for one version or request; a rejection asks for its reason. */
function ReviewActions({ path, approveLabel, scriptId }: { path: string; approveLabel: string; scriptId: string }) {
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const review = useMutation({
    mutationFn: (decision: "approve" | "reject") => api.post(path, { decision, note: decision === "reject" ? note : "" }),
    onSuccess: (_result, decision) => {
      setRejecting(false);
      setNote("");
      toast.success(decision === "approve" ? "Approved" : "Rejected");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Unable to save the review"),
    // After a failure too: it usually means someone else got there first.
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ["scripts"] }),
      queryClient.invalidateQueries({ queryKey: ["script-detail", scriptId] })
    ])
  });
  return <>
    <div className="script-review-actions">
      <button className="button button-secondary button-small" type="button" disabled={review.isPending} onClick={() => setRejecting(true)}><X size={14} />Reject</button>
      <button className="button button-primary button-small" type="button" disabled={review.isPending} onClick={() => review.mutate("approve")}><Check size={14} />{approveLabel}</button>
    </div>
    <Modal open={rejecting} title="Reject" onClose={() => setRejecting(false)}>
      <form className="form-stack" onSubmit={(event) => { event.preventDefault(); review.mutate("reject"); }}>
        <label className="field"><span className="field-label">Reason</span><input value={note} maxLength={1000} required autoFocus onChange={(event) => setNote(event.target.value)} /></label>
        <p className="field-note">Shown on the script to whoever asked.</p>
        <div className="form-actions"><button className="button button-secondary cancel-button-left" type="button" onClick={() => setRejecting(false)}>Cancel</button><button className="button button-danger" type="submit" disabled={!note.trim() || review.isPending}>Reject</button></div>
      </form>
    </Modal>
  </>;
}

function WithdrawButton({ path, scriptId }: { path: string; scriptId: string }) {
  const queryClient = useQueryClient();
  const withdraw = useMutation({
    mutationFn: () => api.post(`${path}/withdraw`),
    onSuccess: () => toast.success("Withdrawn"),
    onError: (error) => toast.error(error instanceof Error ? error.message : "Unable to withdraw it"),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ["scripts"] }),
      queryClient.invalidateQueries({ queryKey: ["script-detail", scriptId] })
    ])
  });
  return <div className="script-review-actions"><button className="button button-secondary button-small" type="button" disabled={withdraw.isPending} onClick={() => withdraw.mutate()}><Undo2 size={14} />Withdraw</button></div>;
}

/** What waits for review on this script, and the answer to what was asked. */
export function ScriptReviewNotes({ script, version }: { script: ManagedScript; version: ManagedScriptVersion | undefined }) {
  const { id: userId, isAdmin } = useCurrentUser();
  const inUse = script.versions.find((entry) => entry.id === script.latestVersionId);
  if (script.archivedAt) return <div className="script-review-note"><Archive size={15} /><p>Archived {new Date(script.archivedAt).toLocaleString()}. It cannot run or be changed; its versions and execution history are kept.</p></div>;
  return <>
    {script.requests.map((request) => <RequestNote key={request.id} script={script} request={request} />)}
    {version?.reviewStatus === "pending" && <div className="script-review-note script-review-pending">
      <AlertTriangle size={15} />
      <p><strong>Version {version.version} waits for approval.</strong> {inUse ? `Automation and bulk runs keep using version ${inUse.version}.` : "Automation and bulk runs cannot use this script yet."} Until then only {version.createdBy ?? "its author"} can run it, on one tunnel at a time.</p>
      {isAdmin && <ReviewActions scriptId={script.id} path={`/api/scripts/${script.id}/versions/${version.id}/review`} approveLabel={`Approve version ${version.version}`} />}
      {version.createdById === userId && <WithdrawButton scriptId={script.id} path={`/api/scripts/${script.id}/versions/${version.id}`} />}
    </div>}
    {version?.reviewStatus === "withdrawn" && <div className="script-review-note"><Undo2 size={15} /><p><strong>Version {version.version} was withdrawn</strong> by {version.createdBy ?? "its author"} and cannot run.</p></div>}
    {version?.reviewStatus === "rejected" && <div className="script-review-note script-review-rejected"><X size={15} /><p><strong>Version {version.version} was rejected{version.reviewedBy ? ` by ${version.reviewedBy}` : ""}.</strong> {version.reviewNote}</p></div>}
    {version?.reviewStatus === "pending" && inUse && <div className="script-review-diff">
      <span className="field-label">Changes from version {inUse.version}, in use now</span>
      <ScriptDiff original={inUse.content} modified={version.content} language={script.language} />
      {JSON.stringify(inUse.arguments) !== JSON.stringify(version.arguments) && <>
        <span className="field-label">Changes to its arguments</span>
        <ScriptDiff original={JSON.stringify(inUse.arguments, null, 2)} modified={JSON.stringify(version.arguments, null, 2)} language="sh" height="180px" />
      </>}
    </div>}
  </>;
}

function RequestNote({ script, request }: { script: ManagedScript; request: ScriptChangeRequest }) {
  const { id: userId, isAdmin } = useCurrentUser();
  const what = request.kind === "archive" ? "archive this script" : "change its details";
  if (request.status === "approved") return null;
  if (request.status === "rejected") return <div className="script-review-note script-review-rejected"><X size={15} /><p><strong>The request to {what} was rejected{request.reviewedBy ? ` by ${request.reviewedBy}` : ""}.</strong> {request.reviewNote}</p></div>;
  return <div className="script-review-note script-review-pending">
    <AlertTriangle size={15} />
    <div><p><strong>{request.requestedBy ?? "A deleted user"} asked to {what}.</strong> It waits for an administrator.</p>
      {request.kind === "update" && <ul>{Object.entries(request.changes).map(([key, value]) => <li key={key}>{changeLabels[key] ?? key}: <del>{changeValue(key, script[key as keyof ManagedScript])}</del> → <ins>{changeValue(key, value)}</ins></li>)}</ul>}
    </div>
    {isAdmin && <ReviewActions scriptId={script.id} path={`/api/scripts/${script.id}/requests/${request.id}/review`} approveLabel={request.kind === "archive" ? "Archive script" : "Approve changes"} />}
    {request.requestedById === userId && <WithdrawButton scriptId={script.id} path={`/api/scripts/${script.id}/requests/${request.id}`} />}
  </div>;
}

/** The administrator's queue, above the library. Empty, it takes no room. */
export function ScriptReviewQueue() {
  const { openScriptDrawer } = useDrawers();
  const { data } = useScriptReviews();
  if (!data?.reviews.length) return null;
  return <section className="panel table-panel script-review-queue">
    <header><strong>Waiting for approval</strong><span>{data.reviews.length}</span></header>
    <div className="table-scroll"><table><thead><tr><th>Script</th><th>Request</th><th>By</th><th>Since</th></tr></thead><tbody>
      {data.reviews.map((item) => {
        const open = () => openScriptDrawer(item.scriptId, item.version);
        return <tr key={item.id} className="data-row" tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } }}>
          <td>{item.scriptName}</td>
          <td>{item.kind === "version" ? `Version ${item.version}` : item.kind === "archive" ? "Archive" : "Change details"}</td>
          <td>{item.requestedBy ?? "Deleted user"}</td>
          <td>{new Date(item.createdAt).toLocaleString()}</td>
        </tr>;
      })}
    </tbody></table></div>
  </section>;
}
