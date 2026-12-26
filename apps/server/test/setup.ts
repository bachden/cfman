// Preloaded into every test process. Each test file gets a schema of its own,
// empty at the start of each run, so files can run side by side.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

const file = process.argv[1] ?? "";
// The runner process loads this too, and it has no test file of its own.
if (process.env.NODE_TEST_CONTEXT && file.endsWith(".test.ts")) {
  dotenv.config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)), quiet: true });
  const schema = `test_${basename(file, ".test.ts").replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;
  process.env.DATABASE_SCHEMA = schema;
  if (process.env.DATABASE_URL) {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  }
}
