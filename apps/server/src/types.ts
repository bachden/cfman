import type { PoolClient } from "pg";

export type UserRole = "owner" | "admin" | "staff";

export type AuthUser = {
  id: string;
  username: string;
  role: UserRole;
  mustChangePassword: boolean;
  /** Comes from Keycloak, which then decides their role and has their password. */
  sso: boolean;
  /** Who a staff member is to Cloudflare Access. */
  email: string | null;
  /** Null when the request came in with an MCP token. */
  sessionId: string | null;
  mcpTokenId?: string;
};

export type DatabaseClient = PoolClient;

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}
