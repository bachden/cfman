import { z } from "zod";

export const usernameSchema = z.string().trim().min(2).max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/, "Use letters, numbers, dots, hyphens, underscores, or @");
