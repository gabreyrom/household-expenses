import { listPage } from "./list-queries.ts";
import { normalizeMerchant, withoutApostrophes } from "./merchants.ts";
import type { Transaction, TransactionEdit, TransactionQuery } from "./transaction-schema.ts";

export type SaveResult = "created" | "duplicate" | "deleted" | "conflict";

export type DeletionState = {
  transaction_id: string;
  deleted_at: string | null;
  deleted_by: number | null;
};

export type StoredTransaction = Transaction & DeletionState & { user_id: number; user_1_percent: number };

const COLUMNS =
  "transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents, user_1_percent, deleted_at, deleted_by";

export async function saveTransaction(
  db: D1Database,
  userId: number,
  transaction: Transaction,
): Promise<SaveResult> {
  // The primary key decides which concurrent request wins.
  const insert = await db
    .prepare(
      `INSERT INTO transactions
         (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (transaction_id) DO NOTHING`,
    )
    .bind(
      transaction.transaction_id, transaction.date_timestamp, userId, transaction.paid_by,
      transaction.merchant, transaction.amount_cents,
    )
    .run();
  if (insert.meta.changes === 1) return "created";

  // Compare inside SQL so another user's stored values are never read. Only the
  // merchant is compared here, because rows from before normalization existed
  // may hold another spelling of the same name.
  const existing = await db
    .prepare(
      `SELECT deleted_at IS NOT NULL AS deleted, merchant FROM transactions
       WHERE transaction_id = ? AND date_timestamp = ? AND user_id = ? AND paid_by = ? AND amount_cents = ?`,
    )
    .bind(
      transaction.transaction_id, transaction.date_timestamp, userId, transaction.paid_by, transaction.amount_cents,
    )
    .first<{ deleted: number; merchant: string }>();
  if (!existing || normalizeMerchant(existing.merchant) !== transaction.merchant) return "conflict";
  return existing.deleted ? "deleted" : "duplicate";
}

/**
 * Finds every spelling: "trader joes" and "joe’s" both find "Trader Joe's", and
 * "CVS Pharmacy" finds "CVS". A search for only an apostrophe is taken literally.
 */
function merchantFilter(search: string | undefined): [condition: string, value: string | undefined] {
  const text = search && withoutApostrophes(normalizeMerchant(search));
  // instr() instead of LIKE, so % and _ have no special meaning.
  if (!text) return ["instr(merchant, ?) > 0", search];
  const stored = ["'", "’", "‘", "ʼ", "′", "´", "`", "＇"].reduce(
    (sql, apostrophe) => `replace(${sql}, '${apostrophe === "'" ? "''" : apostrophe}', '')`, "lower(merchant)",
  );
  // Names saved before normalization may contain repeated spaces.
  return [`instr(replace(replace(${stored}, '  ', ' '), '  ', ' '), lower(?)) > 0`, text];
}

export async function listTransactions(db: D1Database, query: TransactionQuery) {
  const { rows, next_cursor } = await listPage<StoredTransaction>(
    db,
    { table: "transactions", id: "transaction_id", columns: COLUMNS },
    query,
    [
      merchantFilter(query.merchant),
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

/** Changes the split of an active transaction, and reports the one that it replaced. */
export async function changeSplit(
  db: D1Database, id: string, percent: number,
): Promise<{ transaction: StoredTransaction; previousPercent: number } | "deleted" | "missing"> {
  // One transaction, so of several identical requests only the first sees a difference.
  const [before, updated] = await db.batch<any>([
    db.prepare("SELECT user_1_percent FROM transactions WHERE transaction_id = ?").bind(id),
    db.prepare(
      `UPDATE transactions SET user_1_percent = ?
       WHERE transaction_id = ? AND deleted_at IS NULL
       RETURNING ${COLUMNS}`,
    ).bind(percent, id),
  ]);
  const previous = before!.results[0];
  if (!previous) return "missing";
  const transaction: StoredTransaction | undefined = updated!.results[0];
  return transaction ? { transaction, previousPercent: previous.user_1_percent } : "deleted";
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
