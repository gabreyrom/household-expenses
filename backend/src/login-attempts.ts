const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export type Account = { user_id: number; password_verifier: string };

/**
 * Counts an attempt BEFORE the password is checked, and returns the account, or
 * null if it does not exist or is locked. Counting and checking the lock are one
 * statement, so parallel attempts cannot get past the limit. A successful login
 * then resets the count.
 *
 * Failures 5, 6, 7, 8 and 9+ lock for 1, 2, 4, 8 and 15 minutes. Attempts made
 * while locked are not counted. After a day without failures, counting restarts,
 * so an occasional typo does not eventually lock anyone out.
 */
export async function reserveLoginAttempt(db: D1Database, username: string): Promise<Account | null> {
  const now = Date.now();
  const at = (milliseconds: number) => new Date(milliseconds).toISOString();
  const [reserved] = await db.batch<Account>([
    db.prepare(`
      UPDATE credentials SET (failed_attempts, locked_until) = (
        SELECT failures, CASE
          WHEN failures < 5 THEN ?2
          WHEN failures = 5 THEN ?3
          WHEN failures = 6 THEN ?4
          WHEN failures = 7 THEN ?5
          WHEN failures = 8 THEN ?6
          ELSE ?7 END
        FROM (SELECT CASE WHEN locked_until <= ?8 THEN 1 ELSE failed_attempts + 1 END AS failures)
      )
      WHERE username = ?1 AND (locked_until IS NULL OR locked_until <= ?2)
      RETURNING user_id, password_verifier`)
      .bind(username, at(now), ...[1, 2, 4, 8, 15].map((minutes) => at(now + minutes * MINUTE)), at(now - DAY)),
    // Unknown and locked accounts also cost one write, so response times do not
    // reveal which usernames exist. This statement changes no value.
    db.prepare(`UPDATE credentials SET failed_attempts = failed_attempts
      WHERE changes() = 0 AND user_id = (SELECT MIN(user_id) FROM credentials)`),
  ]);
  return reserved!.results[0] ?? null;
}
