import type { Transaction } from "./transaction-schema.ts";

export type SaveResult = "created" | "duplicate" | "deleted" | "conflict";

export type DeletionState = {
  transaction_id: string;
  deleted_at: string | null;
  deleted_by: number | null;
};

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
  const deleted = await db
    .prepare(
      `SELECT deleted_at IS NOT NULL AS deleted FROM transactions
       WHERE transaction_id = ? AND date_timestamp = ? AND user_id = ?
         AND merchant = ? AND amount_cents = ?`,
    )
    .bind(...values)
    .first<number>("deleted");
  if (deleted === null) return "conflict";
  return deleted ? "deleted" : "duplicate";
}

// Each change is one atomic statement; null means the transaction does not exist.
// COALESCE keeps the first deletion's details when the request is repeated.
export function deleteTransaction(db: D1Database, id: string, userId: number) {
  return db
    .prepare(
      `UPDATE transactions
       SET deleted_at = COALESCE(deleted_at, ?), deleted_by = COALESCE(deleted_by, ?)
       WHERE transaction_id = ?
       RETURNING transaction_id, deleted_at, deleted_by`,
    )
    .bind(new Date().toISOString(), userId, id)
    .first<DeletionState>();
}

export function restoreTransaction(db: D1Database, id: string) {
  return db
    .prepare(
      `UPDATE transactions
       SET deleted_at = NULL, deleted_by = NULL
       WHERE transaction_id = ?
       RETURNING transaction_id, deleted_at, deleted_by`,
    )
    .bind(id)
    .first<DeletionState>();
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
