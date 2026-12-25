import { normalizeMerchant } from "../../backend/src/merchants.ts";
import { abortRequests, api, fetchAll, SessionEnded } from "./api.ts";
import { dayOf } from "./dates.ts";
import type { Balances, Member, StoredSettlement, StoredTransaction, User } from "./types.ts";

// Everything lives in these variables only. Nothing is ever written to storage.

export type Transaction = StoredTransaction & { id: string; day: string };
export type Settlement = StoredSettlement & { id: string; day: string };
export type List = "transactions" | "settlements";
export type Data = {
  members: Member[];
  balances: Balances;
  transactions: Transaction[];
  settlements: Settlement[];
  /** Only present after someone chose the Deleted filter. */
  deleted: { transactions?: Transaction[]; settlements?: Settlement[] };
};

export const state = {
  user: null as User | null,
  data: null as Data | null,
  loading: false,
  /** Why the last load failed: null, or "saved" when a change had just succeeded. */
  failure: null as null | "load" | "saved",
};

let latest = 0;
const wanted = new Set<List>();
let onChange = () => {};
export const whenStateChanges = (listener: () => void) => { onChange = listener; };

// Names saved before normalization existed are shown and grouped by their
// canonical name. The stored record is not changed.
const loadTransactions = async (status: string): Promise<Transaction[]> =>
  (await fetchAll<StoredTransaction>("transactions", "transaction_id", status)).map((row) => ({
    ...row, id: row.transaction_id, day: dayOf(row.date_timestamp), merchant: normalizeMerchant(row.merchant),
  }));

const loadSettlements = async (status: string): Promise<Settlement[]> =>
  (await fetchAll<StoredSettlement>("settlements", "settlement_id", status)).map((row) => ({
    ...row, id: row.settlement_id, day: dayOf(row.date_timestamp),
  }));

/**
 * Loads everything, and shows it only once all of it has arrived, so no total is
 * ever partial. If a newer load starts meanwhile, this one's result is ignored.
 */
export async function loadAll({ afterSaving = false } = {}) {
  const mine = ++latest;
  state.loading = true;
  onChange();
  try {
    const [{ users: members }, balances, transactions, settlements, deletedTransactions, deletedSettlements] =
      await Promise.all([
        api<{ users: Member[] }>("GET", "/users"),
        api<Balances>("GET", "/balances"),
        loadTransactions("active"),
        loadSettlements("active"),
        wanted.has("transactions") ? loadTransactions("deleted") : undefined,
        wanted.has("settlements") ? loadSettlements("deleted") : undefined,
      ]);
    if (mine !== latest) return;
    const deleted = { transactions: deletedTransactions, settlements: deletedSettlements };
    state.data = { members, balances, transactions, settlements, deleted };
    state.failure = null;
  } catch (error) {
    if (error instanceof SessionEnded || mine !== latest) return;
    state.failure = afterSaving || state.failure === "saved" ? "saved" : "load";
  }
  state.loading = false;
  onChange();
}

/** Loads deleted records the first time someone asks for them; later loads then include them. */
export function wantDeleted(list: List) {
  if (wanted.has(list)) return;
  wanted.add(list);
  void loadAll();
}

/** Forgets everything about the household. */
export function clearState() {
  latest++;
  abortRequests();
  wanted.clear();
  Object.assign(state, { user: null, data: null, loading: false, failure: null });
}

export const nameOf = (userId: number): string =>
  state.data?.members.find(({ user_id }) => user_id === userId)?.user_name ?? "";
export const otherMember = (userId: number): number =>
  state.data!.members.find(({ user_id }) => user_id !== userId)!.user_id;
