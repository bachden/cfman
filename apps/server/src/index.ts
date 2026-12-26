import { buildApp } from "./app.js";
import { config } from "./config.js";
import { runMigrations, seedRootUser } from "./lib/database.js";
import { reconcileAutomationSchedules, startAutomationScheduler } from "./lib/automation/scheduler.js";
import { reconcileInterruptedPrompts } from "./lib/notification-prompts.js";
import { scheduleRemoteAccessSync } from "./lib/remote-access.js";
import { runStartupReconciliation, scheduleExpiredEnrollmentSweep, scheduleUpgradeSweep } from "./lib/reconciliation.js";
import { disableCloudflareManPublicHostnameWaf } from "./lib/route-waf.js";

await runMigrations();
await seedRootUser();
await runStartupReconciliation();
const publicHostnameWaf = await disableCloudflareManPublicHostnameWaf();
if (publicHostnameWaf.failures.length) {
  console.error("Unable to disable WAF on the CFMan public hostname", publicHostnameWaf.failures);
}
scheduleExpiredEnrollmentSweep();
scheduleUpgradeSweep();
scheduleRemoteAccessSync();
await reconcileAutomationSchedules();
// A question whose script died with the process can never be answered.
await reconcileInterruptedPrompts();
startAutomationScheduler();

const app = await buildApp();
await app.listen({ host: config.SERVER_HOST, port: config.SERVER_PORT });

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
