import type { Outstanding } from "./types.ts";
import { usd } from "./money.ts";
import { nameOf } from "./state.ts";

/** For showing records. New payments are always sent as "zelle". */
export const METHODS: Record<string, string> = {
  cash: "Cash", zelle: "Zelle", venmo: "Venmo", bank_transfer: "Bank transfer", other: "Other",
};

export const owes = (outstanding: Outstanding | null) =>
  outstanding ? `${nameOf(outstanding.from_user_id)} owes ${nameOf(outstanding.to_user_id)}` : "All settled";

export const owesHowMuch = (outstanding: Outstanding | null) =>
  outstanding ? `${owes(outstanding)} ${usd(outstanding.amount_cents)}` : owes(null);
