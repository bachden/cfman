import { writeAudit } from "./lib/audit.js";
import { closeDatabase, createDatabaseIfMissing, pool, runMigrations, seedRootUser } from "./lib/database.js";
import { removeTwoFactor } from "./lib/two-factor.js";

const command = process.argv[2];

try {
  if (command === "create") {
    await createDatabaseIfMissing();
    console.log("Database schema is ready.");
  } else if (command === "migrate") {
    await runMigrations();
    console.log("Migrations applied.");
  } else if (command === "seed") {
    await seedRootUser();
    console.log("Root user is ready.");
  } else if (command === "reset-2fa") {
    // The way back in for the owner, whom nobody can reset from the web app.
    const username = process.argv[3];
    if (!username) throw new Error("Usage: reset-2fa <username>");
    const user = (await pool.query("SELECT id, username FROM users WHERE lower(username) = lower($1)", [username])).rows[0];
    if (!user) throw new Error(`There is no user named ${username}`);
    if (await removeTwoFactor(user.id)) {
      await writeAudit({ action: "user.two_factor_reset", entityType: "user", entityId: user.id, details: { username: user.username, via: "command line" } });
      console.log(`Two-factor authentication is off for ${user.username}.`);
    } else {
      console.log(`${user.username} does not use two-factor authentication.`);
    }
  } else {
    throw new Error("Expected one of: create, migrate, seed, reset-2fa");
  }
} finally {
  await closeDatabase();
}
