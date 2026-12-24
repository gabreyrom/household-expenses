import type { Transaction } from "./transaction-schema.ts";

export type SaveResult = "created" | "duplicate" | "conflict";

export async function saveTransaction(
  db: D1Database,
  userId: number,
  transaction: Transaction,
): Promise<SaveResult> {
  const values = [
    transaction.transaction_id,
    transaction.date_timestamp,
    userId,
    transaction.merchant,
    transaction.amount_cents,
  ];

  // The primary key decides which concurrent request wins.
  const insert = await db
    .prepare(
      `INSERT INTO transactions
         (transaction_id, date_timestamp, user_id, merchant, amount_cents)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (transaction_id) DO NOTHING`,
    )
    .bind(...values)
    .run();
  if (insert.meta.changes === 1) return "created";

  // Compare inside SQL so another user's stored values are never read.
  const identical = await db
    .prepare(
      `SELECT 1 AS found FROM transactions
       WHERE transaction_id = ? AND date_timestamp = ? AND user_id = ?
         AND merchant = ? AND amount_cents = ?`,
    )
    .bind(...values)
    .first();
  return identical ? "duplicate" : "conflict";
}

// Temporary failures documented by Cloudflare; anything else is unexpected.
// https://developers.cloudflare.com/d1/observability/debug-d1/
const TEMPORARY_D1_ERRORS = [
  "Network connection lost",
  "D1 DB is overloaded",
  "reset because its code was updated",
  "caused object to be reset",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue",
];

export function isTemporaryDatabaseError(error: Error): boolean {
  return TEMPORARY_D1_ERRORS.some((text) => error.message.includes(text));
}
