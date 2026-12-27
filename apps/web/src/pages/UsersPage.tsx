import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft, KeyRound, Mail, Plus, Search, ShieldCheck, SlidersHorizontal, Smartphone, Trash2, UserCog } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { api } from "../api";
import { ROLE_LABELS, useCurrentUser } from "../components/CurrentUser";
import { Modal } from "../components/Modal";
import { PageHeader } from "../components/PageHeader";
import { cfmanSelfPublication } from "../components/StatusBadge";
import type { AccessLevel, AppSettings, ManagedUser, StaffPermissions, Tunnel, TunnelGrant } from "../types";

const LEVELS: Array<{ value: AccessLevel; label: string; help: string }> = [
  { value: "view", label: "View", help: "see its state, routes, and what ran on it" },
  { value: "operate", label: "Operate", help: "also run approved scripts, and cancel their own runs" },
  { value: "full", label: "Full", help: "everything on the tunnel except deleting it: inline scripts, file transfer, remote desktop and SSH, enrolling and unenrolling, connectivity, WAF, variables, and maintenance" }
];

type PendingRemoteAccess = { tunnelId: string; displayName: string; error: string | null };

type Dialog = { kind: "access" | "permissions" | "email" | "password" | "two-factor" | "role" | "delete" | "transfer"; user: ManagedUser };

const field = (event: FormEvent<HTMLFormElement>, name: string) => new FormData(event.currentTarget).get(name)?.toString() ?? "";

function tunnelCount(user: ManagedUser): string {
  if (user.role !== "staff") return "All";
  const full = user.tunnels.filter((grant) => grant.level === "full").length;
  return `${user.tunnels.length}${full ? ` · ${full} full` : ""}`;
}

export function UsersPage() {
  const queryClient = useQueryClient();
  const me = useCurrentUser();
  const [creating, setCreating] = useState(false);
  const [newRole, setNewRole] = useState("staff");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: ["users"],
    queryFn: () => api.get<{ users: ManagedUser[]; pendingRemoteAccess: PendingRemoteAccess[] }>("/api/users"),
    refetchInterval: (query) => query.state.data?.pendingRemoteAccess.length ? 2_000 : false
  });
  const pendingAccess = data?.pendingRemoteAccess ?? [];
  const failedAccess = pendingAccess.filter((item) => item.error);

  const action = useMutation({
    mutationFn: ({ run }: { run: () => Promise<unknown>; done: string }) => run(),
    onSuccess: async (_result, { done }) => {
      setCreating(false);
      setDialog(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["users"] }),
        queryClient.invalidateQueries({ queryKey: ["auth", "me"] }),
        queryClient.invalidateQueries({ queryKey: ["settings"] })
      ]);
      toast.success(done);
    },
    onError: (failure) => toast.error(failure instanceof Error ? failure.message : "Unable to update the user")
  });

  // Admins manage staff, the owner manages admins as well, nobody the owner.
  const manageable = (user: ManagedUser) => user.role === "staff" || (user.role === "admin" && me.isOwner);
  const target = dialog?.user;
  const close = () => setDialog(null);
  const cancel = <button className="button button-secondary cancel-button-left" type="button" onClick={() => { close(); setCreating(false); }}>Cancel</button>;

  return <div className="page">
    <PageHeader title="Users" eyebrow="Accounts and access" actions={<button className="button button-primary" type="button" onClick={() => { setNewRole("staff"); setCreating(true); }}><Plus size={16} />Add user</button>} />
    {pendingAccess.length > 0 && <div className={failedAccess.length ? "inline-alert" : "inline-note"} role="status">
      {failedAccess.length
        ? <span>Who may open remote desktop and SSH in Cloudflare does not match what is set here on some tunnels. cfman tries again every five minutes.{failedAccess.map((item) => <span className="remote-access-failure" key={item.tunnelId}><strong>{item.displayName}</strong>: {item.error}</span>)}</span>
        : <span>Updating who may open remote desktop and SSH in Cloudflare on {pendingAccess.length} tunnel{pendingAccess.length === 1 ? "" : "s"}...</span>}
    </div>}
    <section className="panel table-panel">
      <div className="table-scroll"><table><thead><tr><th>User</th><th>Role</th><th>2FA</th><th>Tunnels</th><th>Last sign-in</th><th>Added</th><th aria-label="Actions" /></tr></thead><tbody>
        {isLoading || error
          ? <tr><td colSpan={7}><div className="quiet-empty">{error instanceof Error ? error.message : "Loading users..."}</div></td></tr>
          : data?.users.map((user) => <tr key={user.id}>
            <td><div className="primary-cell"><strong>{user.username}{user.id === me.id ? " (you)" : ""}</strong>{user.sso && <span>Signs in with Keycloak</span>}{user.email && <span>{user.email}</span>}{user.mustChangePassword && <span>Has not changed the initial password</span>}</div></td>
            <td><span className="scope-badge">{ROLE_LABELS[user.role]}</span></td>
            <td>{user.sso ? "In Keycloak" : user.twoFactorEnabled ? "On" : "Off"}</td>
            <td>{tunnelCount(user)}</td>
            <td>{user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "Never"}</td>
            <td>{new Date(user.createdAt).toLocaleString()}</td>
            <td><div className="file-row-actions">
              {user.role === "staff" && <button className="icon-button" type="button" title="Choose tunnels" aria-label={`Choose tunnels of ${user.username}`} onClick={() => setDialog({ kind: "access", user })}><SlidersHorizontal size={15} /></button>}
              {user.role === "staff" && <button className="icon-button" type="button" title="Permissions" aria-label={`Permissions of ${user.username}`} onClick={() => setDialog({ kind: "permissions", user })}><ShieldCheck size={15} /></button>}
              {user.role === "staff" && <button className="icon-button" type="button" title="Email for remote access" aria-label={`Email of ${user.username}`} onClick={() => setDialog({ kind: "email", user })}><Mail size={15} /></button>}
              {manageable(user) && !user.sso && <button className="icon-button" type="button" title="Reset password" aria-label={`Reset password of ${user.username}`} onClick={() => setDialog({ kind: "password", user })}><KeyRound size={15} /></button>}
              {manageable(user) && user.twoFactorEnabled && <button className="icon-button" type="button" title="Reset two-factor authentication" aria-label={`Reset two-factor authentication of ${user.username}`} onClick={() => setDialog({ kind: "two-factor", user })}><Smartphone size={15} /></button>}
              {me.isOwner && user.role !== "owner" && <button className="icon-button" type="button" title={user.sso ? "Change role" : user.role === "admin" ? "Make staff" : "Make admin"} aria-label={`${user.sso ? "Change role" : user.role === "admin" ? "Make staff" : "Make admin"}: ${user.username}`} onClick={() => setDialog({ kind: "role", user })}><UserCog size={15} /></button>}
              {me.isOwner && user.role !== "owner" && !user.sso && <button className="icon-button" type="button" title="Transfer ownership" aria-label={`Transfer ownership to ${user.username}`} onClick={() => setDialog({ kind: "transfer", user })}><ArrowRightLeft size={15} /></button>}
              {manageable(user) && <button className="icon-button" type="button" title="Delete user" aria-label={`Delete ${user.username}`} onClick={() => setDialog({ kind: "delete", user })}><Trash2 size={15} /></button>}
            </div></td>
          </tr>)}
      </tbody></table></div>
    </section>

    <Modal open={creating} title="Add user" onClose={() => setCreating(false)}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        const body = { username: field(event, "username").trim(), password: field(event, "password"), role: field(event, "role"), ...(newRole === "staff" && field(event, "email").trim() ? { email: field(event, "email").trim() } : {}) };
        action.mutate({ run: () => api.post("/api/users", body), done: `Added ${body.username}` });
      }}>
        <label className="field"><span className="field-label">Username</span><input name="username" autoComplete="off" minLength={2} maxLength={80} required autoFocus /></label>
        <label className="field"><span className="field-label">Initial password</span><input name="password" type="text" autoComplete="off" minLength={10} maxLength={200} required /></label>
        <label className="field"><span className="field-label">Role</span><select name="role" value={newRole} onChange={(event) => setNewRole(event.target.value)}><option value="staff">Staff</option>{me.isOwner && <option value="admin">Admin</option>}</select></label>
        {newRole === "staff" && <label className="field"><span className="field-label">Email (optional)</span><input name="email" type="email" autoComplete="off" maxLength={254} placeholder="Only needed for remote desktop and SSH" /></label>}
        <p className="field-note">Staff can read Files, write in a folder of their own, and propose changes to scripts, which you approve. They reach no tunnel until you choose some for them here.{me.isOwner ? " An admin can do everything except add or remove admins." : " Only the owner can add an admin."} Pass the password on yourself; they are asked to change it. At least 10 characters.</p>
        <div className="form-actions">{cancel}<button className="button button-primary" type="submit" disabled={action.isPending}>{action.isPending ? "Adding..." : "Add user"}</button></div>
      </form>
    </Modal>

    {dialog?.kind === "access" && target && <AccessDialog user={target} saving={action.isPending} onClose={close} onSave={(access) => action.mutate({ run: () => api.put(`/api/users/${target.id}/access`, access), done: `Updated tunnels of ${target.username}` })} />}

    {dialog?.kind === "permissions" && target && <PermissionsDialog user={target} saving={action.isPending} onClose={close} onSave={(permissions) => action.mutate({ run: () => api.put(`/api/users/${target.id}/permissions`, permissions), done: `Updated permissions of ${target.username}` })} />}

    <Modal open={dialog?.kind === "email"} title={`Email · ${target?.username ?? ""}`} onClose={close}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        const email = field(event, "email").trim() || null;
        action.mutate({ run: () => api.put(`/api/users/${target!.id}/email`, { email }), done: email ? `Updated email of ${target!.username}` : `Removed email of ${target!.username}` });
      }}>
        <label className="field"><span className="field-label">Email</span><input name="email" type="email" autoComplete="off" maxLength={254} defaultValue={target?.email ?? ""} autoFocus /></label>
        <p className="field-note">The address they sign in to Cloudflare Access with. It opens browser remote desktop and SSH on the tunnels they have at Full access, and stops doing so when they lose it. Leave it empty if they need neither.</p>
        {target && <OperatorWarning user={target} />}
        <div className="form-actions">{cancel}<button className="button button-primary" type="submit" disabled={action.isPending}>{action.isPending ? "Saving..." : "Save email"}</button></div>
      </form>
    </Modal>

    <Modal open={dialog?.kind === "password"} title={`Reset password · ${target?.username ?? ""}`} onClose={close}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        const password = field(event, "password");
        action.mutate({ run: () => api.post(`/api/users/${target!.id}/reset-password`, { password }), done: `Password of ${target!.username} reset` });
      }}>
        <label className="field"><span className="field-label">New password</span><input name="password" type="text" autoComplete="off" minLength={10} maxLength={200} required autoFocus /></label>
        <p className="field-note">{target?.username} is signed out everywhere, their MCP tokens are deleted, and they are asked to change this password. At least 10 characters.</p>
        <div className="form-actions">{cancel}<button className="button button-primary" type="submit" disabled={action.isPending}>{action.isPending ? "Resetting..." : "Reset password"}</button></div>
      </form>
    </Modal>

    <Modal open={dialog?.kind === "two-factor"} title={`Reset two-factor authentication · ${target?.username ?? ""}`} onClose={close}>
      <div className="form-stack">
        <p className="field-note">For someone who lost both their authenticator app and their backup codes. {target?.username} can then sign in with their password alone, until they set it up again. Make sure the request really comes from them.</p>
        <div className="form-actions">{cancel}<button className="button button-danger" type="button" disabled={action.isPending} onClick={() => action.mutate({ run: () => api.post(`/api/users/${target!.id}/reset-two-factor`), done: `Two-factor authentication of ${target!.username} is off` })}>{action.isPending ? "Resetting..." : "Reset"}</button></div>
      </div>
    </Modal>

    <Modal open={dialog?.kind === "role" && target?.sso === true} title={`Change role · ${target?.username ?? ""}`} onClose={close}>
      <div className="form-stack">
        <p className="field-note">{target?.username} signs in with Keycloak, so their role can only be changed there. Give them the other role in Keycloak; it applies here the next time they sign in.</p>
        <div className="form-actions"><button className="button button-primary" type="button" onClick={close}>Close</button></div>
      </div>
    </Modal>

    <Modal open={dialog?.kind === "role" && !target?.sso} title={`${target?.role === "admin" ? "Make staff" : "Make admin"} · ${target?.username ?? ""}`} onClose={close}>
      <div className="form-stack">
        <p className="field-note">{target?.role === "admin"
          ? `${target.username} can read Files and write in a folder of their own, and reaches no tunnel until you choose some for them.`
          : `${target?.username} will be able to do everything except add or remove admins. Their list of tunnels, their staff permissions, and their email are cleared.`}</p>
        <div className="form-actions">{cancel}<button className="button button-primary" type="button" disabled={action.isPending} onClick={() => {
          const role = target!.role === "admin" ? "staff" : "admin";
          action.mutate({ run: () => api.patch(`/api/users/${target!.id}/role`, { role }), done: `${target!.username} is now ${role}` });
        }}>{target?.role === "admin" ? "Make staff" : "Make admin"}</button></div>
      </div>
    </Modal>

    <Modal open={dialog?.kind === "transfer"} title={`Transfer ownership · ${target?.username ?? ""}`} onClose={close}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        const password = field(event, "password");
        action.mutate({ run: () => api.post("/api/users/transfer-ownership", { userId: target!.id, password }), done: `${target!.username} is now the owner` });
      }}>
        <p className="field-note">{target?.username} becomes the owner and you become an admin. Only the new owner can undo this.</p>
        <label className="field"><span className="field-label">Your password</span><input name="password" type="password" autoComplete="current-password" required autoFocus /></label>
        <div className="form-actions">{cancel}<button className="button button-danger" type="submit" disabled={action.isPending}>{action.isPending ? "Transferring..." : "Transfer ownership"}</button></div>
      </form>
    </Modal>

    <Modal open={dialog?.kind === "delete"} title={`Delete ${target?.username ?? ""}`} onClose={close}>
      <div className="form-stack">
        <p className="field-note">They are signed out and their MCP tokens stop working immediately. What they did stays in the audit log under their name. This cannot be undone.{target?.sso && " If they still have a role in Keycloak, they are added again, without their tunnels and permissions, the next time they sign in. Take the role away there first."}</p>
        <div className="form-actions">{cancel}<button className="button button-danger" type="button" disabled={action.isPending} onClick={() => action.mutate({ run: () => api.delete(`/api/users/${target!.id}`), done: `Deleted ${target!.username}` })}>{action.isPending ? "Deleting..." : "Delete user"}</button></div>
      </div>
    </Modal>
  </div>;
}

function OperatorWarning({ user }: { user: ManagedUser }) {
  if (!user.operatorOf.length) return null;
  return <p className="field-note access-self-warning">{user.email} is also a support email of {user.operatorOf.join(", ")}, which opens remote desktop and SSH on every tunnel there, whatever is set here. Remove it under Accounts to limit them to their tunnels.</p>;
}

function PermissionsDialog({ user, saving, onClose, onSave }: { user: ManagedUser; saving: boolean; onClose: () => void; onSave: (permissions: StaffPermissions) => void }) {
  const [maintain, setMaintain] = useState(user.permissions.maintain);
  const [viewAutomation, setViewAutomation] = useState(user.permissions.viewAutomation);
  const [wholeStore, setWholeStore] = useState(user.permissions.folders.includes(""));
  const [folders, setFolders] = useState(user.permissions.folders.filter(Boolean).join("\n"));
  return <Modal open title={`Permissions · ${user.username}`} onClose={onClose}>
    <form className="form-stack" onSubmit={(event) => {
      event.preventDefault();
      onSave({ maintain, viewAutomation, folders: wholeStore ? [""] : folders.split("\n").map((folder) => folder.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean) });
    }}>
      <label className="permission-row"><input type="checkbox" checked={maintain} onChange={(event) => setMaintain(event.target.checked)} />
        <span>Maintain tunnels<small>Upgrade the command agent and cloudflared, retry remote desktop and SSH, and issue diagnostic commands, on tunnels they have at Operate. Full includes this.</small></span></label>
      <label className="permission-row"><input type="checkbox" checked={viewAutomation} onChange={(event) => setViewAutomation(event.target.checked)} />
        <span>View automation<small>Read every rule, its script, and what its runs printed, tunnels they were not given included. They cannot change or run a rule.</small></span></label>
      <label className="permission-row"><input type="checkbox" checked={wholeStore} onChange={(event) => setWholeStore(event.target.checked)} />
        <span>Change every file<small>Otherwise they read all of Files but upload, rename, and delete only in <code>{user.ownFolder}</code> and the folders below.</small></span></label>
      {!wholeStore && <label className="field"><span className="field-label">Folders they may change, one per line</span><textarea className="automation-message-input" rows={4} value={folders} placeholder="installers" onChange={(event) => setFolders(event.target.value)} /></label>}
      <div className="form-actions">
        <button className="button button-secondary cancel-button-left" type="button" onClick={onClose}>Cancel</button>
        <button className="button button-primary" type="submit" disabled={saving}>{saving ? "Saving..." : "Save permissions"}</button>
      </div>
    </form>
  </Modal>;
}

function AccessDialog({ user, saving, onClose, onSave }: { user: ManagedUser; saving: boolean; onClose: () => void; onSave: (access: { tunnels: TunnelGrant[] }) => void }) {
  const [levels, setLevels] = useState<Record<string, AccessLevel>>(() => Object.fromEntries(user.tunnels.map((grant) => [grant.tunnelId, grant.level])));
  // What a newly ticked tunnel gets, and what "Give to shown" sets.
  const [level, setLevel] = useState<AccessLevel>("operate");
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<{ settings: AppSettings }>("/api/settings") });
  const setLevelOf = (ids: string[], next: AccessLevel | null) => setLevels((current) => {
    const changed = { ...current };
    for (const id of ids) if (next) changed[id] = next; else delete changed[id];
    return changed;
  });
  const [search, setSearch] = useState("");
  const { data: tunnels, error } = useQuery({
    queryKey: ["tunnels", "all"],
    queryFn: async () => {
      const all: Tunnel[] = [];
      for (let page = 1, last = 1; page <= last; page += 1) {
        const result = await api.get<{ tunnels: Tunnel[]; pagination: { totalPages: number } }>(`/api/tunnels?page=${page}&pageSize=100`);
        all.push(...result.tunnels);
        last = result.pagination.totalPages;
      }
      return all.sort((a, b) => a.tenantCode.localeCompare(b.tenantCode) || a.displayName.localeCompare(b.displayName));
    }
  });
  const term = search.trim().toLowerCase();
  const visible = (tunnels ?? []).filter((tunnel) => !term || `${tunnel.displayName} ${tunnel.tenantCode} ${tunnel.tunnelCode}`.toLowerCase().includes(term));
  const visibleIds = visible.map((tunnel) => tunnel.id);
  const selfInFull = (tunnels ?? []).find((tunnel) => levels[tunnel.id] === "full" && cfmanSelfPublication(tunnel, settings?.settings.publicBaseUrl));
  const levelOptions = LEVELS.map(({ value, label }) => <option key={value} value={value}>{label}</option>);
  return <Modal open title={`Tunnels · ${user.username}`} width="wide" onClose={onClose}>
    <div className="form-stack">
      <ul className="field-note access-levels">{LEVELS.map(({ value, label, help }) => <li key={value}><strong>{label}</strong>: {help}</li>)}</ul>
      <p className="field-note">Scripts run and files move as <code>SYSTEM</code> or root, so Full is control of the machine. {user.email ? <>Remote desktop and SSH open for <code>{user.email}</code> on the tunnels they have at Full.</> : "Remote desktop and SSH also need their email, which is not set."} When you take Full away, a session that is already open can last up to 8 hours if Cloudflare does not let cfman end it.</p>
      <OperatorWarning user={user} />
      <div className="access-picker-head">
        <label className="search-box"><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter tunnels" /></label>
        <span>{Object.keys(levels).length} selected</span>
        <select value={level} aria-label="Access level to give" onChange={(event) => setLevel(event.target.value as AccessLevel)}>{levelOptions}</select>
        <button className="button button-secondary button-small" type="button" disabled={!visible.length} onClick={() => setLevelOf(visibleIds, level)}>Give to shown</button>
        <button className="button button-secondary button-small" type="button" disabled={!visibleIds.some((id) => levels[id])} onClick={() => setLevelOf(visibleIds, null)}>Clear shown</button>
      </div>
      <div className="storage-picker-list access-picker-list">
        {error ? <div className="quiet-empty">{error instanceof Error ? error.message : "Unable to load tunnels"}</div>
          : !tunnels ? <div className="quiet-empty">Loading tunnels...</div>
            : !visible.length ? <div className="quiet-empty">No tunnels match</div>
              : visible.map((tunnel) => <div key={tunnel.id} className="storage-picker-row">
                <label><input type="checkbox" checked={Boolean(levels[tunnel.id])} onChange={(event) => setLevelOf([tunnel.id], event.target.checked ? level : null)} />
                  <span>{tunnel.displayName}</span><small>{tunnel.tenantCode} · {tunnel.tunnelCode}</small></label>
                <select value={levels[tunnel.id] ?? ""} aria-label={`Access to ${tunnel.displayName}`} onChange={(event) => setLevelOf([tunnel.id], (event.target.value || null) as AccessLevel | null)}><option value="">No access</option>{levelOptions}</select>
              </div>)}
      </div>
      {selfInFull && <p className="field-note access-self-warning">{selfInFull.displayName} is the machine cfman itself runs on. Full access to it is control of cfman and of every tunnel.</p>}
      <div className="form-actions">
        <button className="button button-secondary cancel-button-left" type="button" onClick={onClose}>Cancel</button>
        <button className="button button-primary" type="button" disabled={saving} onClick={() => onSave({ tunnels: Object.entries(levels).map(([tunnelId, granted]) => ({ tunnelId, level: granted })) })}>{saving ? "Saving..." : "Save tunnels"}</button>
      </div>
    </div>
  </Modal>;
}
