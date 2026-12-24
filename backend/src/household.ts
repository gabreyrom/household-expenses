// The financial model is defined for exactly these two people. User 1 (Gabriel)
// absorbs the remaining cent when the shared total is odd; user 2 is Conner.
export const HOUSEHOLD_USER_IDS = [1, 2];

export class InvalidHouseholdError extends Error {
  constructor() {
    super("The users table must contain exactly user IDs 1 and 2");
  }
}

/** SQL condition; every financial write includes it, so an invalid household blocks the write. */
export const HOUSEHOLD_IS_VALID =
  "(SELECT COUNT(*) = 2 AND MIN(user_id) = 1 AND MAX(user_id) = 2 FROM users)";

/**
 * Runs statements in one transaction together with the household check, so all
 * of them see the same moment. Throws if the household is invalid.
 */
export async function householdBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<D1Result<any>[]> {
  const [check, ...results] = await db.batch<any>([
    db.prepare(`SELECT ${HOUSEHOLD_IS_VALID} AS valid`),
    ...statements,
  ]);
  if (check?.results[0]?.valid !== 1) throw new InvalidHouseholdError();
  return results;
}
