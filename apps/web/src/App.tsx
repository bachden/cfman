import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Globe2 } from "lucide-react";
import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { api } from "./api";
import { AppShell } from "./components/AppShell";
import { CurrentUserContext } from "./components/CurrentUser";
import { DrawerProvider } from "./components/DrawerProvider";
import { AccountsPage } from "./pages/AccountsPage";
import { AuditPage } from "./pages/AuditPage";
import { ConnectClientPage } from "./pages/ConnectClientPage";
import { DashboardPage } from "./pages/DashboardPage";
import { LoginPage } from "./pages/LoginPage";
import { ProfilePage } from "./pages/ProfilePage";
import { SettingsPage } from "./pages/SettingsPage";
import { TunnelsPage } from "./pages/TunnelsPage";
import { UsersPage } from "./pages/UsersPage";
import type { AppSettings, User } from "./types";

const ScriptsPage = lazy(() => import("./pages/ScriptsPage").then((module) => ({ default: module.ScriptsPage })));
const AutomationPage = lazy(() => import("./pages/AutomationPage").then((module) => ({ default: module.AutomationPage })));
const FilesPage = lazy(() => import("./pages/FilesPage").then((module) => ({ default: module.FilesPage })));

function PublicBaseUrlBanner() {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<{ settings: AppSettings }>("/api/settings")
  });
  const currentOrigin = window.location.origin;
  const hostname = window.location.hostname.toLowerCase();
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost");
  const update = useMutation({
    mutationFn: () => api.put<{ settings: AppSettings }>("/api/settings", { publicBaseUrl: currentOrigin }),
    onSuccess: (result) => {
      queryClient.setQueryData(["settings"], result);
      void queryClient.invalidateQueries();
      toast.success("Public base URL updated");
    },
    onError: () => toast.error("Unable to update public base URL")
  });
  if (isLoopback || !data || (data.settings.configured && data.settings.publicBaseUrl === currentOrigin)) return null;
  return <div className="public-base-url-banner" role="status"><Globe2 size={16} /><span>{data.settings.configured ? "Current host differs from the configured public base URL." : "Public base URL has not been configured."}</span><code>{currentOrigin}</code><button type="button" disabled={update.isPending} onClick={() => update.mutate()}><Check size={14} />{update.isPending ? "Updating..." : "Use current host"}</button></div>;
}

export default function App() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["auth", "me"],
    queryFn: () => api.get<{ user: User }>("/api/auth/me"),
    retry: false
  });
  if (isLoading) return <div className="app-loading"><div className="brand-spinner" /><span>cfman</span></div>;
  if (isError || !data) return <LoginPage onLogin={(user) => queryClient.setQueryData(["auth", "me"], { user })} />;
  const updatePasswordState = () => queryClient.setQueryData<{ user: User }>(["auth", "me"], (current) => current ? { user: { ...current.user, mustChangePassword: false } } : current);
  if (window.location.pathname === "/oauth/authorize") return <CurrentUserContext.Provider value={data.user}><ConnectClientPage /></CurrentUserContext.Provider>;
  const isAdmin = data.user.role !== "staff";
  return <CurrentUserContext.Provider value={data.user}><AppShell><DrawerProvider>{isAdmin && <PublicBaseUrlBanner />}{data.user.mustChangePassword && <button className="password-banner" onClick={() => navigate("/profile", { state: { changePassword: true } })}><AlertTriangle size={16} /><span>You are still using the password you were given.</span><strong>Change password</strong></button>}<Suspense fallback={<div className="app-loading"><div className="brand-spinner" /><span>Loading script editor...</span></div>}><Routes>{isAdmin && <><Route path="/" element={<DashboardPage />} /><Route path="/accounts" element={<AccountsPage />} /><Route path="/users" element={<UsersPage />} /><Route path="/audit" element={<AuditPage />} /><Route path="/settings" element={<SettingsPage />} /></>}{data.user.permissions.viewAutomation && <Route path="/automation" element={<AutomationPage />} />}<Route path="/tunnels" element={<TunnelsPage />} /><Route path="/scripts" element={<ScriptsPage />} /><Route path="/files" element={<FilesPage />} /><Route path="/profile" element={<ProfilePage onLogout={() => queryClient.removeQueries({ queryKey: ["auth", "me"] })} onPasswordChanged={updatePasswordState} />} /><Route path="*" element={<Navigate to={isAdmin ? "/" : "/tunnels"} replace />} /></Routes></Suspense></DrawerProvider></AppShell></CurrentUserContext.Provider>;
}
