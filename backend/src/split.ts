// The rule for dividing one transaction, shared by the API and the frontend: it
// imports nothing. BALANCES_CTE applies the same rule in SQL.

export const EQUAL_SPLIT = 50;

/**
 * Each user's part, in cents. User 2's is truncated toward zero and user 1 has
 * the rest, so both always add up to the amount. Dividing the dollars and the
 * cents separately keeps every step exact, even for the largest amounts.
 */
export function sharesOf(cents: number, user1Percent: number): [user1: number, user2: number] {
  const percent = 100 - user1Percent;
  const rest = cents % 100;
  const second = ((cents - rest) / 100) * percent + Math.trunc((rest * percent) / 100) || 0; // never -0
  return [cents - second, second];
}

export const shareOf = (userId: number, cents: number, user1Percent: number) =>
  sharesOf(cents, user1Percent)[userId === 1 ? 0 : 1];
