import type { PoolClient } from "pg";
import { z } from "zod";
import {
  executionVariablesSchema,
  getGlobalSecretVariables,
  referencedNames,
  type ArgumentBindings,
  type ExecutionVariables,
  type ScriptArgument,
  type VariableSource
} from "./execution-variables.js";

/** What history shows in place of a value that came from a secret variable. */
export const SECRET_MASK = "••••••";

export const variablesUpdateSchema = z.object({
  variables: executionVariablesSchema,
  secrets: z.array(z.string().trim().max(100)).max(100).optional()
    .describe("Names whose value staff cannot read or map to an argument, and which run history masks. Omit to keep the marks as they are; a renamed variable has to be listed again.")
});

/** The names to mark, given who asked: leaving `secrets` out keeps the marks of variables that are still there. */
export function nextSecrets(current: string[], update: z.infer<typeof variablesUpdateSchema>): string[] {
  const wanted = new Set((update.secrets ?? current).map((name) => name.toUpperCase()));
  return Object.keys(update.variables).filter((name) => wanted.has(name.toUpperCase()));
}

/** The variables with the value of every secret one left empty. */
export function withoutSecretValues(variables: ExecutionVariables, secrets: Iterable<string>): ExecutionVariables {
  const hidden = new Set([...secrets].map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(variables).map(([name, value]) => [name, hidden.has(name.toUpperCase()) ? "" : value]));
}

/**
 * An update by someone who cannot read secrets. They were shown an empty value,
 * so sending that back means unchanged, and they cannot take the mark off,
 * which would show them the value. Replacing or removing one is up to them.
 */
export function keepSecrets(stored: ExecutionVariables, marked: string[], update: z.infer<typeof variablesUpdateSchema>): z.infer<typeof variablesUpdateSchema> {
  const values = new Map(marked.map((name) => [name.toUpperCase(), stored[name] ?? ""]));
  return {
    variables: Object.fromEntries(Object.entries(update.variables).map(([name, value]) => [name, value || (values.get(name.toUpperCase()) ?? "")])),
    ...(update.secrets ? { secrets: [...update.secrets, ...marked] } : {})
  };
}

const TABLES = { account: "cloudflare_accounts", zone: "zones", tunnel: "tunnels", computer: "enrollments" } as const;
const TUNNELS_IN_SCOPE: Record<Exclude<VariableSource, "built-in">, string> = {
  global: "$1::text IS NULL",
  account: "ce.tunnel_id IN (SELECT id FROM tunnels WHERE account_id = $1::uuid)",
  zone: "ce.tunnel_id IN (SELECT id FROM tunnels WHERE zone_id = $1::uuid)",
  tunnel: "ce.tunnel_id = $1::uuid",
  computer: "ce.enrollment_id = $1::uuid"
};

export async function saveScopeVariables(
  client: PoolClient,
  scope: keyof typeof TABLES,
  id: string,
  requested: z.infer<typeof variablesUpdateSchema>,
  fromStaff = false
): Promise<{ variables: ExecutionVariables; secrets: string[] }> {
  const table = TABLES[scope];
  const current = await client.query(`SELECT execution_variables, secret_variables FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  const { execution_variables: stored = {}, secret_variables: marked = [] } = current.rows[0] ?? {};
  const update = fromStaff ? keepSecrets(stored, marked, requested) : requested;
  const secrets = nextSecrets(marked, update);
  await client.query(`UPDATE ${table} SET execution_variables = $1, secret_variables = $2, updated_at = now() WHERE id = $3`, [update.variables, secrets, id]);
  await maskHistory(client, scope, id, update.variables, secrets);
  return { variables: update.variables, secrets };
}

export async function saveGlobalVariables(
  client: PoolClient,
  update: z.infer<typeof variablesUpdateSchema>,
  userId: string
): Promise<{ variables: ExecutionVariables; secrets: string[] }> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('cfman:global-variables', 0))");
  const secrets = nextSecrets(await getGlobalSecretVariables(client), update);
  for (const [key, value] of [["execution_variables", update.variables], ["secret_execution_variables", secrets]] as const) {
    await client.query(
      `INSERT INTO app_settings(key, value, updated_by, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), userId]
    );
  }
  await maskHistory(client, "global", null, update.variables, secrets);
  return { variables: update.variables, secrets };
}

// Runs from before a variable was marked recorded its value. Those arguments
// are masked too: the ones mapped to the variable, and any that contain its
// value. A very short value is only followed by name, since it would match
// unrelated arguments.
async function maskHistory(client: PoolClient, scope: keyof typeof TUNNELS_IN_SCOPE, id: string | null, variables: ExecutionVariables, secrets: string[]): Promise<void> {
  if (!secrets.length) return;
  const names = secrets.map((name) => name.toUpperCase());
  const values = secrets.map((name) => variables[name] ?? "").filter((value) => value.length >= 6);
  await client.query(
    `UPDATE tunnel_command_executions ce
        SET environment_variables = ce.environment_variables || found.masked
       FROM (
         SELECT ce.id, jsonb_object_agg(argument.key, $5::text) AS masked
           FROM tunnel_command_executions ce, jsonb_each_text(ce.environment_variables) argument
          WHERE ${TUNNELS_IN_SCOPE[scope]}
            AND argument.value <> $5
            AND ((ce.argument_sources->argument.key->>'scope' = $2 AND ce.argument_sources->argument.key->>'variable' = ANY($3::text[]))
                 OR EXISTS (SELECT 1 FROM unnest($4::text[]) secret WHERE strpos(argument.value, secret) > 0))
          GROUP BY ce.id
       ) found
      WHERE found.id = ce.id`,
    [id, scope, names, values, SECRET_MASK]
  );
}

type SecretUse = { argumentsList: ScriptArgument[]; bindings: ArgumentBindings; secrets: Set<string> };

function secretsBehind(argument: ScriptArgument, bindings: ArgumentBindings, secrets: Set<string>): string[] {
  const binding = Object.entries(bindings).find(([name]) => name.toUpperCase() === argument.name.toUpperCase())?.[1];
  const names = binding?.type === "variable" ? [binding.variable.toUpperCase()] : referencedNames(binding ? binding.value : argument.defaultValue);
  return names.filter((name) => secrets.has(name));
}

/** The resolved arguments as history may keep them. */
export function maskSecretArguments(values: ExecutionVariables, { argumentsList, bindings, secrets }: SecretUse): ExecutionVariables {
  const masked = argumentsList.filter((argument) => secretsBehind(argument, bindings, secrets).length).map((argument) => argument.name.toUpperCase());
  return { ...values, ...Object.fromEntries(masked.map((name) => [name, SECRET_MASK])) };
}

/**
 * Refuses arguments through which the requester would hand themselves a
 * secret. A default that an administrator approved with its script may use
 * one, so it passes when `approvedDefaults` is set.
 */
export function assertNoSecretArguments({ argumentsList, bindings, secrets }: SecretUse, approvedDefaults: boolean): void {
  for (const argument of argumentsList) {
    const binding = Object.entries(bindings).find(([name]) => name.toUpperCase() === argument.name.toUpperCase())?.[1];
    const isDefault = !binding || (binding.type === "custom" && binding.value === argument.defaultValue);
    if (isDefault && approvedDefaults) continue;
    const [secret] = secretsBehind(argument, bindings, secrets);
    if (secret) throw new Error(`${secret} is a secret variable. Only an administrator can map it to ${argument.name}; an approved script can use it in a default value`);
  }
}

