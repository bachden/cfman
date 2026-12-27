import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudCog } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "../api";
import { ROLE_LABELS, useCurrentUser } from "../components/CurrentUser";

const describe = (error: unknown) => error instanceof ApiError ? error.fields?.[0]?.message ?? error.message : "Unable to reach CFMan. Try again.";

/** Where an MCP client sends the browser, for the user to let it in or not. */
export function ConnectClientPage() {
  const user = useCurrentUser();
  const queryClient = useQueryClient();
  const [query] = useState(() => window.location.search);
  const [answer, setAnswer] = useState<"approved" | "denied" | null>(null);
  const { data, error } = useQuery({
    queryKey: ["mcp-connect", query],
    queryFn: () => api.get<{ clientName: string; redirectTarget: string }>(`/api/oauth/authorize${query}`),
    retry: false
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.post<{ redirectTo: string }>("/api/oauth/authorize", { approve, request: Object.fromEntries(new URLSearchParams(query)) }),
    onSuccess: ({ redirectTo }, approve) => {
      // Stays on screen when the address opens a desktop app.
      setAnswer(approve ? "approved" : "denied");
      window.location.assign(redirectTo);
    },
    onError: (failure) => {
      if (failure instanceof ApiError && failure.status === 401) void queryClient.resetQueries({ queryKey: ["auth", "me"] });
    }
  });
  const switchUser = useMutation({
    mutationFn: () => api.post("/api/auth/logout"),
    onSettled: () => queryClient.resetQueries({ queryKey: ["auth", "me"] })
  });

  return <div className="connect-page">
    <main className="connect-panel">
      <div className="connect-brand"><span><CloudCog size={19} /></span><strong>cfman</strong></div>
      {answer ? <>
        <h1>{answer === "approved" ? "Access allowed" : "Access denied"}</h1>
        <p>Return to {data?.clientName ?? "the client"}. You can close this window.</p>
      </> : error ? <>
        <h1>Unable to connect</h1>
        <div className="form-error" role="alert">{describe(error)}</div>
      </> : !data ? <p>Loading...</p> : <>
        <h1>Allow {data.clientName} to use CFMan?</h1>
        <p>It connects over MCP and can do what you can as {ROLE_LABELS[user.role]}{user.role === "staff" ? "." : ", which includes running scripts on every tunnel."} You can disconnect it at any time in My profile.</p>
        <dl>
          <div><dt>Signed in as</dt><dd>{user.username} <button className="connect-switch" type="button" disabled={switchUser.isPending || decide.isPending} onClick={() => switchUser.mutate()}>Switch user</button></dd></div>
          <div><dt>Access goes to</dt><dd><code>{data.redirectTarget}</code></dd></div>
        </dl>
        <p className="field-note">The client chose its own name, and CFMan cannot verify it. Allow it only if you just started connecting it yourself.</p>
        {decide.error && <div className="form-error" role="alert">{describe(decide.error)}</div>}
        <div className="form-actions">
          <button className="button button-secondary cancel-button-left" type="button" disabled={decide.isPending} onClick={() => decide.mutate(false)}>Deny</button>
          <button className="button button-primary" type="button" disabled={decide.isPending} onClick={() => decide.mutate(true)}>{decide.isPending ? "Please wait..." : "Allow"}</button>
        </div>
      </>}
    </main>
  </div>;
}
