import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pool, withTransaction } from "./database.js";
import { decryptSecret, encryptSecret, hashWithKey } from "./security.js";
import { createTotpSecret, encodeBase32, matchTotp } from "./totp.js";

type QueryExecutor = Pick<Pool | PoolClient, "query">;

const BACKUP_CODE_COUNT = 10;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export type SecondFactorResult =
  | { ok: true; method: "totp" | "backup_code" }
  | { ok: false; locked: boolean; error: string };

const isTotpCode = (code: string) => /^\d{6}$/.test(code);
// People type codes with spaces, without the dash, or in capitals.
const normalizeCode = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();

export async function getTwoFactorStatus(userId: string): Promise<{ enabled: boolean; enabledAt: Date | null; backupCodesLeft: number }> {
  const result = await pool.query(
    `SELECT enabled_at AS "enabledAt",
            (SELECT count(*)::int FROM user_backup_codes b WHERE b.user_id = f.user_id) AS "backupCodesLeft"
       FROM user_two_factor f
      WHERE user_id = $1 AND enabled_at IS NOT NULL`,
    [userId]
  );
  const row = result.rows[0];
  return { enabled: Boolean(row), enabledAt: row?.enabledAt ?? null, backupCodesLeft: row?.backupCodesLeft ?? 0 };
}

/** The new secret, or null when two-factor authentication is already on. */
export async function startTwoFactorSetup(userId: string): Promise<string | null> {
  const secret = createTotpSecret();
  const result = await pool.query(
    `INSERT INTO user_two_factor(user_id, secret_encrypted) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET secret_encrypted = EXCLUDED.secret_encrypted, created_at = now()
       WHERE user_two_factor.enabled_at IS NULL`,
    [userId, encryptSecret(secret)]
  );
  return result.rowCount ? secret : null;
}

/** Turns it on when the code proves the app has the secret; null when it does not. */
export async function confirmTwoFactorSetup(userId: string, code: string, client: PoolClient): Promise<string[] | null> {
  const pending = (await client.query(
    "SELECT secret_encrypted FROM user_two_factor WHERE user_id = $1 AND enabled_at IS NULL FOR UPDATE",
    [userId]
  )).rows[0];
  const normalized = normalizeCode(code);
  if (!pending || !isTotpCode(normalized)) return null;
  const step = matchTotp(decryptSecret(pending.secret_encrypted), normalized);
  if (step === null) return null;
  await client.query("UPDATE user_two_factor SET enabled_at = now(), last_used_step = $2 WHERE user_id = $1", [userId, step]);
  return replaceBackupCodes(userId, client);
}

/** The new codes, in the only form they can ever be read in. */
export async function replaceBackupCodes(userId: string, client: PoolClient): Promise<string[]> {
  // Seven bytes give twelve characters; ten of them are 50 random bits.
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, () => encodeBase32(randomBytes(7)).slice(0, 10));
  await client.query("DELETE FROM user_backup_codes WHERE user_id = $1", [userId]);
  await client.query(
    "INSERT INTO user_backup_codes(user_id, code_hash) SELECT $1, unnest($2::text[])",
    [userId, codes.map(hashWithKey)]
  );
  return codes.map((code) => `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase());
}

/**
 * Checks and spends a code from the app or a backup code. Guessing is limited
 * per user, not only per address, since six digits are few. Backup codes are
 * too long to guess, so they keep working while the app's codes are locked and
 * nobody can lock the user out entirely.
 */
export async function verifySecondFactor(userId: string, input: string): Promise<SecondFactorResult> {
  const code = normalizeCode(input);
  // The failure is returned rather than thrown: a rollback would forget it.
  return withTransaction(async (client): Promise<SecondFactorResult> => {
    const row = (await client.query(
      `SELECT secret_encrypted, last_used_step, failed_attempts, locked_until > now() AS locked
         FROM user_two_factor WHERE user_id = $1 AND enabled_at IS NOT NULL FOR UPDATE`,
      [userId]
    )).rows[0];
    if (!row) return { ok: false, locked: false, error: "Two-factor authentication is not on" };

    if (!isTotpCode(code)) {
      const used = await client.query("DELETE FROM user_backup_codes WHERE user_id = $1 AND code_hash = $2", [userId, hashWithKey(code)]);
      if (!used.rowCount) return { ok: false, locked: false, error: "The code is incorrect or was already used" };
      await client.query("UPDATE user_two_factor SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1", [userId]);
      return { ok: true, method: "backup_code" };
    }

    const lockedResult = { ok: false, locked: true, error: `Too many incorrect codes. Use a backup code, or try again in ${LOCK_MINUTES} minutes` } as const;
    if (row.locked) return lockedResult;
    const step = matchTotp(decryptSecret(row.secret_encrypted), code, Number(row.last_used_step));
    if (step !== null) {
      await client.query("UPDATE user_two_factor SET last_used_step = $2, failed_attempts = 0, locked_until = NULL WHERE user_id = $1", [userId, step]);
      return { ok: true, method: "totp" };
    }
    if (row.failed_attempts + 1 >= MAX_FAILED_ATTEMPTS) {
      await client.query(
        "UPDATE user_two_factor SET failed_attempts = 0, locked_until = now() + make_interval(mins => $2) WHERE user_id = $1",
        [userId, LOCK_MINUTES]
      );
      return lockedResult;
    }
    await client.query("UPDATE user_two_factor SET failed_attempts = failed_attempts + 1 WHERE user_id = $1", [userId]);
    return { ok: false, locked: false, error: "The code is incorrect or was already used" };
  });
}

/** False when it was not on. An unfinished setup is dropped either way. */
export async function removeTwoFactor(userId: string, executor: QueryExecutor = pool): Promise<boolean> {
  const result = await executor.query("DELETE FROM user_two_factor WHERE user_id = $1 RETURNING enabled_at", [userId]);
  return Boolean(result.rows[0]?.enabled_at);
}
