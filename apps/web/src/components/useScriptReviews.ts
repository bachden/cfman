import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import type { ScriptReviewItem } from "../types";
import { useCurrentUser } from "./CurrentUser";

// Apart from ScriptReview.tsx, which brings the script editor with it: the
// menu needs only the number.
export function useScriptReviews() {
  const { isAdmin } = useCurrentUser();
  return useQuery({
    queryKey: ["scripts", "reviews"],
    queryFn: () => api.get<{ reviews: ScriptReviewItem[] }>("/api/scripts/reviews"),
    enabled: isAdmin,
    refetchInterval: 60_000
  });
}
