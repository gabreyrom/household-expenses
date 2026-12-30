import { Hono } from "hono";
import { householdBatch } from "./household.ts";
import { type AppEnv, requireDashboard } from "./http.ts";

/**
 * The only definition of a balance, shared by GET /balances and the overpayment
 * check. Defines a `balances` table with one row per user, from active records.
 *
 * SQLite integer division truncates toward zero. All 50/50 transactions are added
 * first and divided once, so their odd cents do not accumulate. Any other split is
 * divided per transaction, as in split.ts. User 1 always takes the rest.
 */
export const BALANCES_CTE = `
  ledger AS (
    SELECT user_id,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions
        WHERE deleted_at IS NULL AND paid_by = users.user_id) AS paid,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM settlements
        WHERE deleted_at IS NULL AND from_user_id = users.user_id) AS sent,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM settlements
        WHERE deleted_at IS NULL AND to_user_id = users.user_id) AS received
    FROM users
  ),
  household AS (
    SELECT SUM(paid) AS total,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions
        WHERE deleted_at IS NULL AND user_1_percent = 50) AS equally_split,
      (SELECT COALESCE(SUM(amount_cents * (100 - user_1_percent) / 100), 0) FROM transactions
        WHERE deleted_at IS NULL AND user_1_percent != 50) AS custom_share
    FROM ledger
  ),
  shares AS (
    SELECT ledger.*, total, equally_split,
      CASE user_id WHEN 1 THEN total - equally_split / 2 - custom_share
        ELSE equally_split / 2 + custom_share END AS share
    FROM ledger, household
  ),
  balances AS (SELECT *, paid - share + sent - received AS balance FROM shares)`;

/**
 * SQLite adds with 64-bit integers, but JavaScript numbers are exact only up to
 * 2^53. Sums travel as text and are refused rather than silently rounded.
 */
export function safeCents(text: string): number {
  const cents = Number(text);
  if (!Number.isSafeInteger(cents)) throw new Error("A balance exceeds the safe integer range");
  return cents;
}

const asText = (column: string) => `CAST(${column} AS TEXT) AS ${column}`;

export async function calculateBalances(db: D1Database) {
  // One statement, so every figure describes the same moment.
  const [result] = await householdBatch(db, [
    db.prepare(
      `WITH ${BALANCES_CTE}
       SELECT user_id, ${["total", "equally_split", "paid", "share", "sent", "received", "balance"].map(asText).join(", ")}
       FROM balances ORDER BY user_id`,
    ),
  ]);
  const rows = result!.results;
  const users = rows.map((row) => ({
    user_id: row.user_id as number,
    expenses_paid_cents: safeCents(row.paid),
    allocated_share_cents: safeCents(row.share),
    settlements_sent_cents: safeCents(row.sent),
    settlements_received_cents: safeCents(row.received),
    balance_cents: safeCents(row.balance),
  }));
  const debtor = users.find((user) => user.balance_cents < 0);
  const creditor = users.find((user) => user.balance_cents > 0);
  return {
    total_expenses_cents: safeCents(rows[0].total),
    equally_split_cents: safeCents(rows[0].equally_split),
    users,
    outstanding: debtor && creditor
      ? { from_user_id: debtor.user_id, to_user_id: creditor.user_id, amount_cents: creditor.balance_cents }
      : null,
  };
}

export const balances = new Hono<AppEnv>();

balances.get("/balances", requireDashboard, async (c) => {
  const data = await calculateBalances(c.env.DB);
  return c.json({ success: true, data, message: "Balances calculated" });
});
