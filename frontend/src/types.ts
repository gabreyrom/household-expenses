// What the API returns. Fields that the frontend does not use are left out.

export type User = { user_id: number; user_name: string; expires_at: string };
export type Member = { user_id: number; user_name: string };
export type Outstanding = { from_user_id: number; to_user_id: number; amount_cents: number };
export type Balances = {
  total_expenses_cents: number;
  users: { user_id: number; allocated_share_cents: number; balance_cents: number }[];
  outstanding: Outstanding | null;
};
export type StoredTransaction = {
  transaction_id: string; date_timestamp: string; user_id: number; paid_by: number;
  merchant: string; amount_cents: number; deleted_at: string | null;
};
export type StoredSettlement = {
  settlement_id: string; date_timestamp: string; from_user_id: number; to_user_id: number;
  amount_cents: number; payment_method: string; created_at: string; deleted_at: string | null;
};
