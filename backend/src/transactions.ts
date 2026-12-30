import { type Context, Hono } from "hono";
import {
  type AppEnv,
  type AuthorizedEnv,
  failure,
  fieldFailure,
  INVALID_JSON,
  INVALID_QUERY,
  queryFailure,
  readJson,
  readQuery,
  requireDashboard,
  requireDashboardOrShortcut,
  requireShortcut,
  validationFailure,
} from "./http.ts";
import { describeSplit, describeTransaction, notifyOther } from "./notifications.ts";
import {
  splitSchema,
  transactionEditSchema,
  transactionQuerySchema,
  transactionSchema,
  uuidSchema,
} from "./transaction-schema.ts";
import {
  changeSplit,
  type DeletionState,
  deleteTransaction,
  editTransaction,
  listTransactions,
  restoreTransaction,
  saveTransaction,
} from "./transaction-store.ts";
import { userExists } from "./users.ts";

const NOT_FOUND = failure("TRANSACTION_NOT_FOUND", "No transaction has this transaction_id.");
const DELETED = failure("TRANSACTION_DELETED", "Restore this transaction before editing it.");

export const transactions = new Hono<AppEnv>();

// Shortcuts cannot easily create a UUID v4 or a UTC time. Nothing is saved or
// reserved: the ID only matters once POST /transactions uses it.
transactions.post("/transactions/prepare", requireShortcut, (c) =>
  c.json({
    success: true,
    data: { transaction_id: crypto.randomUUID(), date_timestamp: new Date().toISOString() },
    message: "Transaction prepared",
  }));

transactions.post("/transactions", requireDashboardOrShortcut, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = transactionSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);
  if (!(await userExists(c.env.DB, parsed.data.paid_by))) return c.json(fieldFailure("paid_by"), 400);

  switch (await saveTransaction(c.env.DB, c.get("userId"), parsed.data)) {
    case "created":
      notifyOther(c, describeTransaction(parsed.data));
      return c.json({ success: true, data: parsed.data, message: "Transaction registered successfully" }, 201);
    case "duplicate":
      return c.json({ success: true, data: parsed.data, message: "Transaction already registered" }, 200);
    case "deleted":
      return c.json(failure("TRANSACTION_DELETED", "This transaction was registered and later deleted."), 409);
    case "conflict":
      return c.json(
        failure("TRANSACTION_CONFLICT", "transaction_id is already used by a different transaction."),
        409,
      );
  }
});

transactions.get("/transactions", requireDashboard, async (c) => {
  const query = readQuery(c);
  if (!query) return c.json(INVALID_QUERY, 400);
  const parsed = transactionQuerySchema.safeParse(query);
  if (!parsed.success) return c.json(queryFailure(parsed.error), 400);

  const data = await listTransactions(c.env.DB, parsed.data);
  return c.json({ success: true, data, message: "Transactions retrieved" });
});

transactions.patch("/transactions/:id", requireDashboard, async (c) => {
  const id = uuidSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json(fieldFailure("transaction_id"), 400);
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const edit = transactionEditSchema.safeParse(body);
  if (!edit.success) return c.json(validationFailure(edit.error), 400);
  const { paid_by } = edit.data;
  if (paid_by !== undefined && !(await userExists(c.env.DB, paid_by))) {
    return c.json(fieldFailure("paid_by"), 400);
  }

  const result = await editTransaction(c.env.DB, id.data, edit.data);
  if (result === "missing") return c.json(NOT_FOUND, 404);
  if (result === "deleted") return c.json(DELETED, 409);
  return c.json({ success: true, data: result, message: "Transaction updated" });
});

// Separate from other edits: only this change notifies the other person.
transactions.put("/transactions/:id/split", requireDashboard, async (c) => {
  const id = uuidSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json(fieldFailure("transaction_id"), 400);
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const split = splitSchema.safeParse(body);
  if (!split.success) return c.json(validationFailure(split.error), 400);

  const result = await changeSplit(c.env.DB, id.data, split.data.user_1_percent);
  if (result === "missing") return c.json(NOT_FOUND, 404);
  if (result === "deleted") return c.json(DELETED, 409);
  const { transaction, previousPercent } = result;
  if (transaction.user_1_percent !== previousPercent) notifyOther(c, describeSplit(transaction, previousPercent));
  return c.json({ success: true, data: transaction, message: "Split updated" });
});

async function changeDeletion(
  c: Context<AuthorizedEnv>,
  change: (db: D1Database, id: string, userId: number) => Promise<DeletionState | null>,
  message: string,
) {
  const id = uuidSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json(fieldFailure("transaction_id"), 400);

  const data = await change(c.env.DB, id.data, c.get("userId"));
  return data ? c.json({ success: true, data, message }) : c.json(NOT_FOUND, 404);
}

transactions.delete("/transactions/:id", requireDashboard, (c) =>
  changeDeletion(c, deleteTransaction, "Transaction deleted"));

transactions.post("/transactions/:id/restore", requireDashboard, (c) =>
  changeDeletion(c, restoreTransaction, "Transaction restored"));
