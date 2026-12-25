import type { PoolClient } from "pg";

export type UserRole = "owner" | "admin" | "staff";

export type AuthUser = {
  id: string;
  username: string;
  role: UserRole;
  mustChangePassword: boolean;
  sessionId: string | null;
};

export type DatabaseClient = PoolClient;

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}
