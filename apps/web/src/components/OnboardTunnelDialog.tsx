import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ApiError, api } from "../api";
import type { CloudflareAccount, EnrollmentResult, ExecutionVariables, Tunnel } from "../types";
import { connectivityPayload, createCommandAgentDraftPublication } from "./ConnectivityEditor";
import { useDrawers } from "./DrawerContext";
import { FieldHelp } from "./FieldHelp";
import { Modal } from "./Modal";
import { SearchableSelect } from "./SearchableSelect";

// What a clone prefills: the identity fields this dialog shows, taken from the
// tunnel the operator cloned. The tunnel ID is the one value that cannot be
// reused, so it arrives suffixed and the operator edits it before submitting.
// The source's own execution variables ride along so the operator can choose,
// in the dialog, whether the clone starts with them.
export type TunnelCloneSource = {
  tenantCode: string;
  tunnelCode: string;
  displayName: string;
  zoneId: string;
  executionVariables: ExecutionVariables;
  secretVariables: string[];
};

// If no account/zone is picked, the server auto-picks the least-loaded active
// zone (selectZone, apps/server/src/lib/tunnels.ts). The zone can still be
// changed afterward from the drawer this opens into (Reassign zone).
export function OnboardTunnelDialog({ open, cloneSource, onClose }: { open: boolean; cloneSource?: TunnelCloneSource | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { openTunnelDrawer } = useDrawers();
  const [tenantCode, setTenantCode] = useState("");
  const [tunnelCode, setTunnelCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [zoneId, setZoneId] = useState("");
  const [cloneVariables, setCloneVariables] = useState(true);
  const [error, setError] = useState("");
  const { data: tenantCodesData } = useQuery({
    queryKey: ["tenant-codes"],
    queryFn: () => api.get<{ tenantCodes: string[] }>("/api/tunnels/tenant-codes"),
    enabled: open
  });
  const { data: accountsData } = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.get<{ accounts: CloudflareAccount[] }>("/api/accounts"),
    enabled: open
  });
  const zoneOptions = [
    { value: "", label: "Auto-select (least-loaded zone)" },
    ...(accountsData?.accounts.flatMap((account) => account.zones
      .filter((zone) => account.status === "active" && zone.status === "active")
      .map((zone) => ({ value: zone.id, label: `${account.name} / ${zone.name} · ${zone.tunnelCount}/${zone.softTunnelLimit}` }))) ?? [])
  ];
  useEffect(() => {
    if (!open) return;
    setTenantCode(cloneSource?.tenantCode ?? "");
    setTunnelCode(cloneSource ? `${cloneSource.tunnelCode}_copy` : "");
    setDisplayName(cloneSource?.displayName ?? "");
    setZoneId(cloneSource?.zoneId ?? "");
    setCloneVariables(true);
    setError("");
  }, [open, cloneSource]);
  const sourceVariableNames = Object.keys(cloneSource?.executionVariables ?? {});
  // A cloned zone can be one that is no longer selectable (its account or zone
  // went inactive). Leaving it set would show a blank control while still
  // submitting that zone, so fall back to auto-select once the accounts load.
  useEffect(() => {
    if (!open || !zoneId || !accountsData) return;
    if (!zoneOptions.some((option) => option.value === zoneId)) setZoneId("");
  }, [open, zoneId, accountsData, zoneOptions]);
  const reset = () => { setTenantCode(""); setTunnelCode(""); setDisplayName(""); setZoneId(""); setError(""); };
  const copyVariables = cloneVariables && sourceVariableNames.length > 0;
  const mutation = useMutation({
    mutationFn: async () => {
      const created = await api.post<{ tunnel: Tunnel }>("/api/tunnels", {
        tenantCode: tenantCode.trim(),
        tunnelCode: tunnelCode.trim(),
        displayName: displayName.trim(),
        zoneId: zoneId || undefined,
        publications: connectivityPayload([createCommandAgentDraftPublication()])
      });
      // The tunnel already exists by now, so a failed variable copy is reported
      // as a warning rather than failing the whole onboarding: the operator can
      // still set the variables from the drawer this opens into.
      let variablesCopied = true;
      if (copyVariables) {
        try {
          await api.put(`/api/tunnels/${created.tunnel.id}/execution-variables`, { variables: cloneSource!.executionVariables, secrets: cloneSource!.secretVariables });
        } catch {
          variablesCopied = false;
        }
      }
      const enrollment = await api.post<EnrollmentResult>(`/api/tunnels/${created.tunnel.id}/enrollments`, { expiresInHours: 24 });
      return { tunnel: created.tunnel, enrollment, variablesCopied };
    },
    onSuccess: async ({ tunnel, enrollment, variablesCopied }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["tunnels"] }),
        queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
        queryClient.invalidateQueries({ queryKey: ["tenant-codes"] })
      ]);
      toast.success("Tunnel ready for installation");
      if (!variablesCopied) toast.error("The tunnel was created, but its execution variables could not be copied");
      openTunnelDrawer(tunnel.id, "overall", { enrollmentId: enrollment.id });
      reset();
      onClose();
    },
    onError: (requestError) => setError(requestError instanceof ApiError ? requestError.message : "Unable to onboard tunnel")
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    if (!tenantCode.trim() || !tunnelCode.trim()) {
      setError("Enter a tenant code and tunnel ID");
      return;
    }
    if (displayName.trim().length < 2) {
      setError("Enter a display name of at least 2 characters");
      return;
    }
    mutation.mutate();
  };
  const close = () => { reset(); onClose(); };
  return <Modal open={open} title={cloneSource ? "Clone tunnel" : "Onboard tunnel"} onClose={close}>
    <form className="form-stack" onSubmit={submit}>
      {error && <div className="form-error">{error}</div>}
      <label className="field">
        <span className="field-label">Tenant code <FieldHelp text="A stable code assigned for the customer or tenant. It groups tunnels operationally but is not part of the generated subdomain. Pick an existing one or type a new one." /></span>
        <input list="onboard-tenant-codes" value={tenantCode} onChange={(event) => setTenantCode(event.target.value)} placeholder="TENANT" maxLength={80} required autoFocus />
        <datalist id="onboard-tenant-codes">{(tenantCodesData?.tenantCodes ?? []).map((code) => <option key={code} value={code} />)}</datalist>
      </label>
      <label className="field">
        <span className="field-label">Tunnel ID <FieldHelp text="The stable identifier used as the base subdomain name. It must be unique within the selected zone and should not change after onboarding." /></span>
        <input value={tunnelCode} onChange={(event) => setTunnelCode(event.target.value)} placeholder="001" maxLength={80} required />
      </label>
      <label className="field">
        <span className="field-label">Tunnel name <FieldHelp text="A human-readable name shown only in CFMan. Use the name operators use to recognize this location." /></span>
        <input value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="Tunnel 1" maxLength={160} required />
      </label>
      <label className="field">
        <span className="field-label">Account / zone <FieldHelp text="The Cloudflare account and zone that will host this tunnel's subdomain. Leave on auto-select to let CFMan pick the least-loaded active zone." /></span>
        <SearchableSelect name="onboardZoneId" options={zoneOptions} value={zoneId} ariaLabel="Account and zone assignment" emptyMessage="No matching account or zone" onValueChange={setZoneId} />
      </label>
      {cloneSource && <label className={`clone-variables-option${sourceVariableNames.length ? "" : " clone-variables-option-empty"}`}>
        <input type="checkbox" checked={copyVariables} disabled={!sourceVariableNames.length} onChange={(event) => setCloneVariables(event.target.checked)} />
        <span>{sourceVariableNames.length ? `Also clone the ${sourceVariableNames.length} execution variable${sourceVariableNames.length === 1 ? "" : "s"} of ${cloneSource.displayName}` : "The source tunnel has no execution variables to clone"}</span>
        <FieldHelp text="Copies the source tunnel's own execution variables onto the new tunnel. Variables inherited from the global, account, or zone level are not copied - the new tunnel inherits those on its own." />
      </label>}
      <div className="form-actions">
        <button className="button button-secondary" type="button" onClick={close}>Cancel</button>
        <button className="button button-primary" type="submit" disabled={mutation.isPending}>{mutation.isPending ? "Creating..." : "OK"}</button>
      </div>
    </form>
  </Modal>;
}
