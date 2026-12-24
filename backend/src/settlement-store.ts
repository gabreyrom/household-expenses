import { BALANCES_CTE, safeCents } from "./balances.ts";
import { HOUSEHOLD_IS_VALID, householdBatch } from "./household.ts";
import { listPage } from "./list-queries.ts";
import type { SettlementQuery, SettlementRequest } from "./settlement-schema.ts";

const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

type NewSettlement = SettlementRequest["settlement"] & { created_by: number; created_at: string };

type DeletionState = { settlement_id: string; deleted_at: string | null; deleted_by: number | null };

export type StoredSettlement = NewSettlement & DeletionState;

type Overpayment = { owed_cents: number; overpayment_cents: number };

export type SettlementResult =
  | { status: "created" | "duplicate"; settlement: NewSettlement }
  | { status: "deleted" | "conflict" }
  | { status: "possible_duplicate"; matching_settlements: object[]; overpayment: Overpayment | null }
  | { status: "overpayment"; overpayment: Overpayment };

// Numbered parameters, shared by the insert and the matching query.
const MATCHES = `
  from_user_id = ?3 AND to_user_id = ?4 AND amount_cents = ?5 AND payment_method = ?6
  AND created_at >= ?7 AND deleted_at IS NULL`;

export async function saveSettlement(
  db: D1Database,
  userId: number,
  { settlement, confirmed }: SettlementRequest,
): Promise<SettlementResult> {
  const now = Date.now();
  const created_at = new Date(now).toISOString();
  const windowStart = new Date(now - DUPLICATE_WINDOW_MS).toISOString();
  const values = [
    settlement.settlement_id, settlement.date_timestamp, settlement.from_user_id,
    settlement.to_user_id, settlement.amount_cents, settlement.payment_method,
  ];

  // All rules are conditions of the INSERT itself, so nothing can change between
  // checking and saving. The other queries, in the same transaction, only explain
  // why nothing was inserted.
  const [insert, sameId, matching, sender] = await householdBatch(db, [
    db.prepare(
      `WITH ${BALANCES_CTE}
       INSERT INTO settlements
         (settlement_id, date_timestamp, from_user_id, to_user_id, amount_cents, payment_method,
          created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8, ?9
       WHERE ${HOUSEHOLD_IS_VALID}
         AND NOT EXISTS (
           SELECT 1 FROM settlements
           WHERE ${MATCHES} AND settlement_id NOT IN (SELECT value FROM json_each(?10))
         )
         AND ?5 - MAX(0, -(SELECT balance FROM balances WHERE user_id = ?3)) <= ?11
       ON CONFLICT (settlement_id) DO NOTHING`,
    ).bind(
      ...values, windowStart, userId, created_at,
      JSON.stringify(confirmed.duplicate_ids), confirmed.overpayment_cents,
    ),
    db.prepare(
      `SELECT created_at, deleted_at IS NOT NULL AS deleted,
         date_timestamp = ?2 AND from_user_id = ?3 AND to_user_id = ?4 AND amount_cents = ?5
           AND payment_method = ?6 AND created_by = ?7 AS identical
       FROM settlements WHERE settlement_id = ?1`,
    ).bind(...values, userId),
    db.prepare(
      `SELECT settlement_id, date_timestamp, created_by, created_at FROM settlements
       WHERE ${MATCHES} AND settlement_id != ?1
       ORDER BY created_at, settlement_id`,
    ).bind(...values, windowStart),
    db.prepare(
      `WITH ${BALANCES_CTE}
       SELECT CAST(MAX(0, -balance) AS TEXT) AS owed FROM balances WHERE user_id = ?`,
    ).bind(settlement.from_user_id),
  ]);

  const saved = { ...settlement, created_by: userId, created_at };
  if (insert!.meta.changes === 1) return { status: "created", settlement: saved };

  const existing = sameId!.results[0];
  if (existing) {
    if (!existing.identical) return { status: "conflict" };
    if (existing.deleted) return { status: "deleted" };
    return { status: "duplicate", settlement: { ...saved, created_at: existing.created_at } };
  }

  const owed_cents = safeCents(sender!.results[0].owed);
  const overpayment_cents = settlement.amount_cents - owed_cents;
  const overpayment = overpayment_cents > confirmed.overpayment_cents
    ? { owed_cents, overpayment_cents }
    : null;
  const matching_settlements = matching!.results;
  if (matching_settlements.some((match) => !confirmed.duplicate_ids.includes(match.settlement_id))) {
    return { status: "possible_duplicate", matching_settlements, overpayment };
  }
  if (overpayment) return { status: "overpayment", overpayment };
  throw new Error("The settlement was not saved for an unknown reason");
}

export async function listSettlements(db: D1Database, query: SettlementQuery) {
  const { rows, next_cursor } = await listPage<StoredSettlement>(
    db,
    {
      table: "settlements",
      id: "settlement_id",
      columns: `settlement_id, date_timestamp, from_user_id, to_user_id, amount_cents, payment_method,
        created_by, created_at, deleted_at, deleted_by`,
    },
    query,
    [
      ["from_user_id = ?", query.from_user_id],
      ["to_user_id = ?", query.to_user_id],
      ["payment_method = ?", query.payment_method],
    ],
  );
  return { settlements: rows, next_cursor };
}

async function changeDeletion(db: D1Database, update: D1PreparedStatement) {
  const [result] = await householdBatch(db, [update]);
  return (result!.results[0] ?? null) as DeletionState | null;
}

// COALESCE keeps the first deletion's details when the request is repeated.
export const deleteSettlement = (db: D1Database, id: string, userId: number) =>
  changeDeletion(db, db.prepare(
    `UPDATE settlements
     SET deleted_at = COALESCE(deleted_at, ?), deleted_by = COALESCE(deleted_by, ?)
     WHERE settlement_id = ? AND ${HOUSEHOLD_IS_VALID}
     RETURNING settlement_id, deleted_at, deleted_by`,
  ).bind(new Date().toISOString(), userId, id));

export const restoreSettlement = (db: D1Database, id: string) =>
  changeDeletion(db, db.prepare(
    `UPDATE settlements
     SET deleted_at = NULL, deleted_by = NULL
     WHERE settlement_id = ? AND ${HOUSEHOLD_IS_VALID}
     RETURNING settlement_id, deleted_at, deleted_by`,
  ).bind(id));
