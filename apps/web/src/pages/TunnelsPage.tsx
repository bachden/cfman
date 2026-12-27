import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpCircle, ChevronLeft, ChevronRight, Copy, Plus, RefreshCw, Search, TerminalSquare } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { api } from "../api";
import { mayMaintain, useCurrentUser } from "../components/CurrentUser";
import { useDrawers, type TunnelDrawerTab } from "../components/DrawerContext";
import { OnboardTunnelDialog, type TunnelCloneSource } from "../components/OnboardTunnelDialog";
import { PageHeader } from "../components/PageHeader";
import { SearchableSelect } from "../components/SearchableSelect";
import { StatusBadge, isCfmanSelfTunnel, tunnelNeedsFastPolling, tunnelOnlineStatus } from "../components/StatusBadge";
import { ComponentStatusBadge, UpgradeDialog, upgradeInProgress } from "../components/UpgradeDialog";
import type { AppSettings, Tunnel } from "../types";

export type { TunnelDrawerTab };

type TunnelListResponse = {
  tunnels: Tunnel[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

type TunnelRefreshResponse = {
  success: boolean;
  refreshed: number;
  failed: number;
  results: Array<{ tunnelId: string; success: boolean; error?: string }>;
};

export function TunnelsPage() {
  const queryClient = useQueryClient();
  const { openTunnelDrawer } = useDrawers();
  const { isAdmin, permissions } = useCurrentUser();
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState<TunnelCloneSource | null>(null);
  const [search, setSearch] = useState("");
  const [tenantCode, setTenantCode] = useState("");
  const [cfTunnelStatus, setCfTunnelStatus] = useState("");
  const [enrollmentStatus, setEnrollmentStatus] = useState("");
  const [page, setPage] = useState(1);
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(new Set());
  const pageSize = 25;
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (search) params.set("search", search);
  if (tenantCode) params.set("tenantCode", tenantCode);
  if (cfTunnelStatus) params.set("cfTunnelStatus", cfTunnelStatus);
  if (enrollmentStatus) params.set("enrollmentStatus", enrollmentStatus);
  const { data, isLoading } = useQuery({
    queryKey: ["tunnels", search, tenantCode, cfTunnelStatus, enrollmentStatus, page, pageSize],
    queryFn: () => api.get<TunnelListResponse>(`/api/tunnels?${params.toString()}`),
    refetchInterval: (query) => query.state.data?.tunnels.some((tunnel) => tunnelNeedsFastPolling(tunnel)) ? 2000 : false
  });
  // The dialog covers everything the current filters match, not just this page.
  const { data: upgradeData } = useQuery({
    queryKey: ["upgrade-candidates", search, tenantCode, cfTunnelStatus, enrollmentStatus],
    queryFn: async () => {
      const matches: Tunnel[] = [];
      const query = new URLSearchParams(params);
      query.set("pageSize", "100");
      for (let next = 1, last = 1; next <= last; next += 1) {
        query.set("page", String(next));
        const result = await api.get<TunnelListResponse>(`/api/tunnels?${query}`);
        matches.push(...result.tunnels);
        last = result.pagination.totalPages;
      }
      return matches.filter((tunnel) => mayMaintain(permissions, tunnel));
    },
    enabled: upgradeOpen,
    refetchInterval: (query) => query.state.data?.some((tunnel) => upgradeInProgress(tunnel)) ? 3000 : false
  });
  const { data: tenantCodesData } = useQuery({
    queryKey: ["tenant-codes"],
    queryFn: () => api.get<{ tenantCodes: string[] }>("/api/tunnels/tenant-codes")
  });
  const { data: settingsData } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<{ settings: AppSettings }>("/api/settings") });
  const tenantCodeOptions = useMemo(() => [{ value: "", label: "Any tenant" }, ...(tenantCodesData?.tenantCodes ?? []).map((code) => ({ value: code, label: code }))], [tenantCodesData]);
  const invalidateTunnels = (tunnelIds: string[]) => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["tunnels"] }),
    ...tunnelIds.map((tunnelId) => queryClient.invalidateQueries({ queryKey: ["tunnel-detail", tunnelId] })),
    queryClient.invalidateQueries({ queryKey: ["dashboard"] })
  ]);
  const refreshTunnels = async (tunnelIds: string[]) => {
    try {
      const result = await api.post<TunnelRefreshResponse>("/api/tunnels/refresh", { tunnelIds, scope: "status" });
      if (result.failed > 0) {
        const reason = result.results.find((item) => item.error)?.error;
        toast.error(`Unable to refresh ${result.failed} tunnel${result.failed === 1 ? "" : "s"}${reason ? `: ${reason}` : ""}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to refresh connectivity status");
    } finally {
      setRefreshingIds((current) => {
        const next = new Set(current);
        for (const id of tunnelIds) next.delete(id);
        return next;
      });
      await invalidateTunnels(tunnelIds);
    }
    // The list only shows Cloudflare's tunnel status, so probing every published
    // endpoint continues in the background instead of holding up the refresh.
    await api.post<TunnelRefreshResponse>("/api/tunnels/refresh", { tunnelIds, scope: "endpoints" }).catch(() => undefined);
    await invalidateTunnels(tunnelIds);
  };
  const refreshAll = () => {
    const ids = data?.tunnels.map((tunnel) => tunnel.id) ?? [];
    if (!ids.length) return;
    setRefreshingIds(new Set(ids));
    void refreshTunnels(ids);
  };
  useEffect(() => setPage(1), [search, tenantCode, cfTunnelStatus, enrollmentStatus]);
  const pagination = data?.pagination;
  const firstResult = pagination && pagination.total > 0 ? (pagination.page - 1) * pagination.pageSize + 1 : 0;
  const lastResult = pagination ? Math.min(pagination.page * pagination.pageSize, pagination.total) : 0;
  return (
    <div className="page">
      <PageHeader title="Tunnels" eyebrow="Tunnel inventory" actions={<><button className="button button-secondary" onClick={refreshAll} disabled={refreshingIds.size > 0 || !data?.tunnels.length}><RefreshCw size={15} className={refreshingIds.size > 0 ? "spin-icon" : undefined} />{refreshingIds.size > 0 ? "Refreshing..." : "Refresh"}</button>{(permissions.maintain || data?.tunnels.some((tunnel) => mayMaintain(permissions, tunnel))) && <button className="button button-secondary" type="button" onClick={() => setUpgradeOpen(true)} disabled={!data?.tunnels.some((tunnel) => mayMaintain(permissions, tunnel))}><ArrowUpCircle size={15} />Upgrade</button>}{isAdmin && <button className="button button-primary" type="button" onClick={() => { setCloneSource(null); setOnboardOpen(true); }}><Plus size={16} />Onboard tunnel</button>}</>} />
      <OnboardTunnelDialog open={onboardOpen} cloneSource={cloneSource} onClose={() => { setOnboardOpen(false); setCloneSource(null); }} />
      <UpgradeDialog open={upgradeOpen} tunnels={upgradeData ?? []} onClose={() => setUpgradeOpen(false)} />
      <div className="toolbar">
        <label className="search-box"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search tunnels or hostnames" /></label>
        <div className="toolbar-tenant-filter"><SearchableSelect name="tenantCodeFilter" options={tenantCodeOptions} value={tenantCode} ariaLabel="Filter by tenant code" emptyMessage="No matching tenant" onValueChange={setTenantCode} /></div>
        <select value={cfTunnelStatus} onChange={(event) => setCfTunnelStatus(event.target.value)} aria-label="Filter connectivity status"><option value="">All connectivity statuses</option><option value="not_created">Not created</option><option value="inactive">Inactive</option><option value="healthy">Healthy</option><option value="degraded">Degraded</option><option value="down">Down</option><option value="unknown">Unknown</option></select>
        <select value={enrollmentStatus} onChange={(event) => setEnrollmentStatus(event.target.value)} aria-label="Filter enrollment status"><option value="">All enrollment statuses</option><option value="active">Active</option><option value="verified">Verified</option><option value="waiting_for_new_enrollment">Waiting for new enrollment</option><option value="url_issued">URL issued</option><option value="claimed">Claimed</option><option value="provisioning">Provisioning</option><option value="connector_online">Connector online</option><option value="unenrolled">Unenrolled</option><option value="expired">Expired</option><option value="failed">Failed</option><option value="revoked">Revoked</option></select>
        <span className="result-count">{pagination?.total ?? 0} tunnels</span>
      </div>
      <section className="panel table-panel tunnel-table-panel">
        <div className="table-scroll"><table><thead><tr><th>Tunnel</th><th>Assignment</th><th>Connectivity</th><th>Enrollment</th><th>Command agent</th><th>cloudflared</th><th>Commands</th><th aria-label="Tunnel actions" /></tr></thead><tbody>
          {isLoading ? <tr><td colSpan={8}><div className="quiet-empty">Loading tunnels...</div></td></tr> : data?.tunnels.length === 0 ? <tr><td colSpan={8}><div className="quiet-empty">{isAdmin || search || tenantCode || cfTunnelStatus || enrollmentStatus ? "No tunnels match this view" : "No tunnels have been shared with you yet. Ask an administrator for access."}</div></td></tr> : data?.tunnels.map((tunnel) => {
            const refreshing = refreshingIds.has(tunnel.id);
            const isCfmanSelf = isCfmanSelfTunnel(tunnel, settingsData?.settings.publicBaseUrl);
            return <tr key={tunnel.id} className="data-row" onClick={() => openTunnelDrawer(tunnel.id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openTunnelDrawer(tunnel.id); } }} tabIndex={0}><td><div className="primary-cell"><strong>{tunnel.displayName}{isCfmanSelf && <span className="cfman-self-tag" title="This tunnel is CFMan's own self-hosted target">CFMAN SELF</span>}</strong><span>{tunnel.tenantCode} · {tunnel.tunnelCode}</span></div></td><td><div className="primary-cell"><strong>{tunnel.accountName}</strong><span>{tunnel.zoneName}</span></div></td><td>{refreshing ? <StatusBadge status="refreshing" /> : <div className="connectivity-cell"><StatusBadge status={tunnelOnlineStatus(tunnel.cfTunnelStatus)} />{tunnel.wafWarning && <span className="connectivity-warning-icon" title={tunnel.wafWarning}><AlertTriangle size={14} aria-label="WAF warning" /></span>}</div>}</td><td>{refreshing ? <StatusBadge status="refreshing" /> : <StatusBadge status={tunnel.onboardingStatus} />}</td><td><ComponentStatusBadge tunnel={tunnel} component="command_agent" /></td><td><ComponentStatusBadge tunnel={tunnel} component="cloudflared" /></td><td>{tunnel.commandAgent && <button className="icon-button command-agent-table-action" type="button" title="Open Connect tab" aria-label={`Open Connect tab for ${tunnel.displayName}`} onClick={(event) => { event.stopPropagation(); openTunnelDrawer(tunnel.id, "connect"); }}><TerminalSquare size={17} /></button>}</td><td onClick={(event) => event.stopPropagation()}>{isAdmin && <button className="icon-button" type="button" title="Clone tunnel" aria-label={`Clone ${tunnel.displayName}`} onClick={() => { setCloneSource({ tenantCode: tunnel.tenantCode, tunnelCode: tunnel.tunnelCode, displayName: tunnel.displayName, zoneId: tunnel.zoneId, executionVariables: tunnel.executionVariables, secretVariables: tunnel.secretVariables }); setOnboardOpen(true); }}><Copy size={16} /></button>}</td></tr>;
          })}
        </tbody></table></div>
        {pagination && pagination.total > 0 && <div className="table-pagination"><span>{firstResult}-{lastResult} of {pagination.total}</span><div><button className="icon-button" title="Previous page" aria-label="Previous page" disabled={pagination.page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}><ChevronLeft size={17} /></button><span>Page {pagination.page} of {pagination.totalPages}</span><button className="icon-button" title="Next page" aria-label="Next page" disabled={pagination.page >= pagination.totalPages} onClick={() => setPage((current) => current + 1)}><ChevronRight size={17} /></button></div></div>}
      </section>
    </div>
  );
}
