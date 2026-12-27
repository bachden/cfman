import { createContext, useContext } from "react";
import type { StaffPermissions, Tunnel, User, UserRole } from "../types";

export const CurrentUserContext = createContext<User | null>(null);

export const ROLE_LABELS: Record<UserRole, string> = { owner: "Owner", admin: "Admin", staff: "Staff" };

/** Full access includes maintenance; Operate needs the permission for it. */
export const mayMaintain = (permissions: StaffPermissions, tunnel: Tunnel) => tunnel.accessLevel === "full" || (permissions.maintain && tunnel.accessLevel === "operate");

// Only decides what is worth showing: the API refuses staff on its own.
export function useCurrentUser(): User & { isAdmin: boolean; isOwner: boolean } {
  const user = useContext(CurrentUserContext);
  if (!user) throw new Error("useCurrentUser must be used by a signed-in page");
  return { ...user, isAdmin: user.role !== "staff", isOwner: user.role === "owner" };
}
