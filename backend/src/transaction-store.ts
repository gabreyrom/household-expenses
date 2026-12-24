import { listPage } from "./list-queries.ts";
import type { Transaction, TransactionEdit, TransactionQuery } from "./transaction-schema.ts";

export type SaveResult = "created" | "duplicate" | "deleted" | "conflict";

export type DeletionState = {
  transaction_id: string;
  deleted_at: string | null;
  deleted_by: number | null;
};

export type StoredTransaction = Transaction & DeletionState & { user_id: number };

const COLUMNS =
  "transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents, deleted_at, deleted_by";

export async function saveTransaction(
  db: D1Database,
  userId: number,
  transaction: Transaction,
): Promise<SaveResult> {
  const values = [
    transaction.transaction_id,
    transaction.date_timestamp,
    userId,
    transaction.paid_by,
    transaction.merchant,
    transaction.amount_cents,
  ];

  // The primary key decides which concurrent request wins.
  const insert = await db
    .prepare(
      `INSERT INTO transactions
         (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (transaction_id) DO NOTHING`,
    )
    .bind(...values)
    .run();
  if (insert.meta.changes === 1) return "created";

  // Compare inside SQL so another user's stored values are never read.
  const deleted = await db
    .prepare(
      `SELECT deleted_at IS NOT NULL AS deleted FROM transactions
       WHERE transaction_id = ? AND date_timestamp = ? AND user_id = ? AND paid_by = ?
         AND merchant = ? AND amount_cents = ?`,
    )
    .bind(...values)
    .first<number>("deleted");
  if (deleted === null) return "conflict";
  return deleted ? "deleted" : "duplicate";
}

export async function listTransactions(db: D1Database, query: TransactionQuery) {
  const { rows, next_cursor } = await listPage<StoredTransaction>(
    db,
    { table: "transactions", id: "transaction_id", columns: COLUMNS },
    query,
    [
      // instr() instead of LIKE, so % and _ have no special meaning.
      ["instr(lower(merchant), lower(?)) > 0", query.merchant],
      ["user_id = ?", query.user_id],
      ["paid_by = ?", query.paid_by],
    ],
  );
  return { transactions: rows, next_cursor };
}

/** Changes only the given fields of an active transaction, in one statement. */
export async function editTransaction(
  db: D1Database,
  id: string,
  edit: TransactionEdit,
): Promise<StoredTransaction | "deleted" | "missing"> {
  const updated = await db
    .prepare(
      `UPDATE transactions
       SET date_timestamp = COALESCE(?, date_timestamp), paid_by = COALESCE(?, paid_by),
           merchant = COALESCE(?, merchant), amount_cents = COALESCE(?, amount_cents)
       WHERE transaction_id = ? AND deleted_at IS NULL
       RETURNING ${COLUMNS}`,
    )
    .bind(
      edit.date_timestamp ?? null, edit.paid_by ?? null,
      edit.merchant ?? null, edit.amount_cents ?? null, id,
    )
    .first<StoredTransaction>();
  if (updated) return updated;

  // Rows are never physically removed, so an existing row was deleted just now.
  const exists = await db
    .prepare("SELECT 1 FROM transactions WHERE transaction_id = ?").bind(id).first();
  return exists ? "deleted" : "missing";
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
