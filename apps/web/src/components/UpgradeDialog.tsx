import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "../api";
import type { ComponentUpgradeDetail, ComponentVersion, Tunnel, UpgradeComponent } from "../types";
import { Modal } from "./Modal";
import { StatusBadge } from "./StatusBadge";

const componentNames: Record<UpgradeComponent, string> = { command_agent: "Command agent", cloudflared: "cloudflared" };

type BulkUpgradeResponse = { started: number; failed: number; results: Array<{ tunnelId: string; started: boolean; error?: string }> };

export function componentVersion(tunnel: Tunnel, component: UpgradeComponent): ComponentVersion | null {
  return (component === "command_agent" ? tunnel.components?.commandAgent : tunnel.components?.cloudflared) ?? null;
}

export function upgradeInProgress(tunnel: Tunnel): boolean {
  return tunnel.latestUpgrade?.status === "scheduled" || tunnel.latestUpgrade?.status === "running";
}

// The one rendering of a component's state, so the tunnel list, the drawer and
// the dialog cannot disagree. Null when nothing on the machine can be upgraded.
export function ComponentStatusBadge({ tunnel, component }: { tunnel: Tunnel; component: UpgradeComponent }) {
  const info = tunnel.commandAgent ? componentVersion(tunnel, component) : null;
  if (!info) return null;
  const upgrade = tunnel.latestUpgrade;
  const installed = info.version ?? "unknown version";
  if (upgrade?.component === component && upgradeInProgress(tunnel)) {
    return <span title={`${upgrade.fromVersion ?? "unknown version"} to ${upgrade.targetVersion}`}><StatusBadge status="updating" label="updating..." /></span>;
  }
  if (info.outdated) return <span title={`Installed: ${installed}. Available: ${info.target}`}><StatusBadge status="pending" label="update available" /></span>;
  if (info.outdated === null) return <span title="The installed version was never reported"><StatusBadge status="unknown" /></span>;
  return <span title={`Installed: ${installed}`}><StatusBadge status="ready" label="up to date" /></span>;
}

export function ComponentVersionLabel({ tunnel, component }: { tunnel: Tunnel; component: UpgradeComponent }) {
  return <span className="component-version">
    <code>{componentVersion(tunnel, component)?.version ?? "Unknown"}</code>
    <ComponentStatusBadge tunnel={tunnel} component={component} />
  </span>;
}

// Opened from a tunnel it covers that machine alone and shows its history;
// opened from the inventory it offers every machine that can be reached.
export function UpgradeDialog({ open, tunnels, single = false, initialComponent = "command_agent", onClose }: {
  open: boolean;
  tunnels: Tunnel[];
  single?: boolean;
  initialComponent?: UpgradeComponent;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [component, setComponent] = useState<UpgradeComponent>(initialComponent);
  const [version, setVersion] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!open) return;
    setComponent(initialComponent);
    setVersion("");
    setErrors({});
    setSelected(new Set());
  }, [open, initialComponent]);
  const candidates = tunnels.filter((tunnel) => tunnel.commandAgent && tunnel.components);
  const chosen = single ? candidates : candidates.filter((tunnel) => selected.has(tunnel.id));
  const startable = chosen.filter((tunnel) => !upgradeInProgress(tunnel));
  const current = single && candidates[0] ? componentVersion(candidates[0], component) : null;
  const target = component === "cloudflared" && version.trim() ? version.trim() : current?.target;
  const upToDate = Boolean(current?.version && current.version === target);
  // Only one upgrade runs on a machine at a time, so the other component's
  // tab is blocked too. Naming the one that is running keeps the button from
  // reading as a contradiction next to this component's own last result.
  const running = single && candidates[0] && upgradeInProgress(candidates[0]) ? candidates[0].latestUpgrade : null;
  const configured = candidates[0]?.components?.cloudflared.target ?? "";
  const history = useQuery({
    queryKey: ["tunnel-upgrades", tunnels[0]?.id],
    queryFn: () => api.get<{ upgrades: ComponentUpgradeDetail[] }>(`/api/tunnels/${tunnels[0]!.id}/upgrades?limit=5`),
    enabled: open && single && tunnels.length > 0,
    refetchInterval: (query) => query.state.data?.upgrades.some((upgrade) => ["scheduled", "running"].includes(upgrade.status)) ? 2000 : false
  });
  const start = useMutation({
    mutationFn: () => api.post<BulkUpgradeResponse>("/api/tunnels/upgrades/bulk", {
      tunnelIds: startable.map((tunnel) => tunnel.id),
      component,
      ...(component === "cloudflared" && version.trim() ? { version: version.trim() } : {})
    }),
    onSuccess: async (result) => {
      setErrors(Object.fromEntries(result.results.flatMap((item) => item.error ? [[item.tunnelId, item.error]] : [])));
      setSelected(new Set());
      if (result.started) toast.success(`Upgrade started on ${result.started} machine${result.started === 1 ? "" : "s"}`);
      if (result.failed) toast.error(single ? result.results[0]?.error ?? "The upgrade could not be started" : `${result.failed} machine${result.failed === 1 ? "" : "s"} did not start the upgrade`);
      await Promise.all(["tunnels", "upgrade-candidates", "tunnel-detail", "tunnel-upgrades"].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "The upgrade could not be started")
  });
  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const outdated = candidates.filter((tunnel) => componentVersion(tunnel, component)?.outdated && !upgradeInProgress(tunnel));

  return <Modal open={open} title={single ? `Upgrade \u00b7 ${tunnels[0]?.displayName ?? ""}` : "Upgrade machines"} onClose={onClose} width="wide">
    <div className="upgrade-dialog">
      <div className="segmented">{(["command_agent", "cloudflared"] as const).map((item) => <button key={item} type="button" className={component === item ? "active" : ""} onClick={() => { setComponent(item); setErrors({}); }}>{componentNames[item]}</button>)}</div>
      {component === "cloudflared" && <label className="field">Version<input value={version} onChange={(event) => setVersion(event.target.value)} placeholder={`${configured} (set on this server)`} spellCheck={false} /><span className="field-note">Leave empty for the version set on this server, or enter a release number or <code>latest</code>.</span></label>}
      <div className="inline-note"><AlertTriangle size={15} /><span>{component === "cloudflared"
        ? "Everything published through the tunnel is interrupted for some seconds. If the tunnel does not come back, the machine restores its current version by itself."
        : "Scripts cannot run on the machine for some seconds. If the new agent does not start, the machine restores its current one by itself."} An upgrade can take a few minutes.</span></div>
      {single
        ? candidates[0] && <dl className="detail-list"><div><dt>Installed</dt><dd><ComponentVersionLabel tunnel={candidates[0]} component={component} /></dd></div><div><dt>Upgrades to</dt><dd><code>{target}</code></dd></div></dl>
        : <>
          <div className="upgrade-list-head"><span>{candidates.length} machine{candidates.length === 1 ? "" : "s"} with a command agent in this view, {selected.size} selected</span><button className="button button-secondary button-small" type="button" disabled={!outdated.length} onClick={() => setSelected(new Set(outdated.map((tunnel) => tunnel.id)))}>Select outdated ({outdated.length})</button></div>
          <div className="upgrade-list">{candidates.length ? candidates.map((tunnel) => {
            const last = tunnel.latestUpgrade;
            const problem = errors[tunnel.id] ?? (last?.component === component && last.status !== "succeeded" ? last.error : null);
            return <label key={tunnel.id} className="upgrade-row">
              <input type="checkbox" checked={selected.has(tunnel.id)} disabled={upgradeInProgress(tunnel)} onChange={() => toggle(tunnel.id)} />
              <span className="upgrade-row-name"><strong>{tunnel.displayName}</strong>{problem && <small>{problem}</small>}</span>
              <ComponentVersionLabel tunnel={tunnel} component={component} />
              {last?.component === component && last.status !== "succeeded" && !upgradeInProgress(tunnel) && <StatusBadge status={last.status} />}
            </label>;
          }) : <div className="quiet-empty">No machine in this view can be upgraded remotely</div>}</div>
        </>}
      <div className="form-actions"><button className="button button-secondary" type="button" onClick={onClose}>Close</button><button className="button button-primary" type="button" disabled={!startable.length || start.isPending || upToDate} onClick={() => start.mutate()}><ArrowUpCircle size={15} />{start.isPending ? "Starting..." : upToDate ? "Up to date" : running ? `${componentNames[running.component]} upgrade in progress` : single && !startable.length && candidates.length ? "Upgrade in progress" : single ? "Upgrade" : `Upgrade ${startable.length || ""} selected`}</button></div>
      {single && Boolean(history.data?.upgrades.length) && <section className="enrollment-log-section"><h4>Recent upgrades</h4><div className="diagnostic-run-list">{history.data!.upgrades.map((upgrade) => <section className="diagnostic-run" key={upgrade.id}>
        <header><div><strong>{componentNames[upgrade.component]} {upgrade.fromVersion ?? "unknown"} to {upgrade.targetVersion}</strong><span>{new Date(upgrade.createdAt).toLocaleString()}{upgrade.requestedBy ? ` by ${upgrade.requestedBy}` : ""}</span></div><StatusBadge status={upgrade.status} /></header>
        <ol className="upgrade-events">{upgrade.events.map((event, index) => <li key={index}><time>{new Date(event.at).toLocaleTimeString()}</time><span>{event.message}</span></li>)}{upgrade.error && upgrade.events.at(-1)?.message !== upgrade.error && <li><span>{upgrade.error}</span></li>}</ol>
      </section>)}</div></section>}
    </div>
  </Modal>;
}
