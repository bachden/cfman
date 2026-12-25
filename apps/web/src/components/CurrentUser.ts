import { createContext, useContext } from "react";
import type { User, UserRole } from "../types";

export const CurrentUserContext = createContext<User | null>(null);

export const ROLE_LABELS: Record<UserRole, string> = { owner: "Owner", admin: "Admin", staff: "Staff" };

// Only decides what is worth showing: the API refuses staff on its own.
export function useCurrentUser(): User & { isAdmin: boolean; isOwner: boolean } {
  const user = useContext(CurrentUserContext);
  if (!user) throw new Error("useCurrentUser must be used by a signed-in page");
  return { ...user, isAdmin: user.role !== "staff", isOwner: user.role === "owner" };
}
