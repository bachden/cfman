import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import pg, { type PoolClient } from "pg";
import { config } from "../config.js";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  options: `-c search_path=${config.DATABASE_SCHEMA},public`,
  max: 12,
  idleTimeoutMillis: 30_000
});

export async function withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function createDatabaseIfMissing(): Promise<void> {
  const safeSchema = config.DATABASE_SCHEMA.replaceAll('"', '""');
  const client = new pg.Client({ connectionString: config.DATABASE_URL });
  await client.connect();
  try {
    // Two processes starting on one database would otherwise race: neither
    // statement is safe to run twice at once, despite IF NOT EXISTS. The
    // extension belongs to the whole database, so it does not go in the schema
    // of whichever process came first.
    await client.query("SELECT pg_advisory_lock(hashtextextended('cfman:create-database', 0))");
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${safeSchema}"`);
    await client.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
  } finally {
    await client.end();
  }
}

export async function runMigrations(): Promise<void> {
  await createDatabaseIfMissing();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const migrationDirectory = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
  const files = (await readdir(migrationDirectory)).filter((file) => file.endsWith(".sql")).sort();

  for (const file of files) {
    const name = basename(file);
    const existing = await pool.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
    if (existing.rowCount) continue;
    const sql = await readFile(join(migrationDirectory, file), "utf8");
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [name]);
    });
  }
}

// Checked by role, not by name: ownership can move to another account, and root
// can then be deleted without coming back on the next start.
export async function seedRootUser(): Promise<void> {
  const existing = await pool.query("SELECT 1 FROM users WHERE role = 'owner'");
  if (existing.rowCount) return;
  const passwordHash = await bcrypt.hash("12345678", 12);
  await pool.query(
    "INSERT INTO users(username, password_hash, must_change_password, role) VALUES ('root', $1, true, 'owner')",
    [passwordHash]
  );
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
