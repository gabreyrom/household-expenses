import type { Balances, Outstanding } from "./types.ts";

export type Change =
  | { kind: "expense"; paid_by: number; cents: number }
  | { kind: "settlement"; from: number; to: number; cents: number };

/**
 * What GET /balances would probably answer after a change that has not been made
 * yet. Only for previews, always labelled as an estimate: real balances come from
 * the server. backend/test/estimate.test.ts checks this against the real rules.
 */
export function estimateAfter(balances: Balances, change: Change): Outstanding | null {
  const second = balances.users.find(({ user_id }) => user_id === 2)!;
  let { balance_cents } = second;
  if (change.kind === "settlement") {
    balance_cents += change.from === 2 ? change.cents : -change.cents;
  } else {
    // User 2's share is half of the total, truncated toward zero.
    const share = Math.trunc((balances.total_expenses_cents + change.cents) / 2);
    balance_cents += second.allocated_share_cents - share + (change.paid_by === 2 ? change.cents : 0);
  }
  if (balance_cents === 0) return null;
  const [from_user_id, to_user_id] = balance_cents < 0 ? [2, 1] : [1, 2];
  return { from_user_id, to_user_id, amount_cents: Math.abs(balance_cents) };
}
