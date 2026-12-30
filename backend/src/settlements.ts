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
  validationFailure,
} from "./http.ts";
import { describeSettlement, notifyOther } from "./notifications.ts";
import { settlementQuerySchema, settlementSchema } from "./settlement-schema.ts";
import {
  deleteSettlement,
  listSettlements,
  restoreSettlement,
  saveSettlement,
} from "./settlement-store.ts";
import { uuidSchema } from "./transaction-schema.ts";

export const settlements = new Hono<AppEnv>();

settlements.post("/settlements", requireDashboard, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = settlementSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);

  const result = await saveSettlement(c.env.DB, c.get("userId"), parsed.data);
  switch (result.status) {
    case "created":
      notifyOther(c, describeSettlement(result.settlement));
      return c.json({ success: true, data: result.settlement, message: "Settlement registered successfully" }, 201);
    case "duplicate":
      return c.json({ success: true, data: result.settlement, message: "Settlement already registered" }, 200);
    case "deleted":
      return c.json(failure("SETTLEMENT_DELETED", "This settlement was registered and later deleted."), 409);
    case "conflict":
      return c.json(
        failure("SETTLEMENT_CONFLICT", "settlement_id is already used by a different settlement."),
        409,
      );
    case "possible_duplicate":
      return c.json(failure(
        "POTENTIAL_DUPLICATE_SETTLEMENT",
        "The same payment was registered within the last five minutes. Confirm that this is another payment.",
        { matching_settlements: result.matching_settlements, overpayment: result.overpayment },
      ), 409);
    case "overpayment":
      return c.json(failure(
        "OVERPAYMENT_CONFIRMATION_REQUIRED",
        "This payment is more than the sender currently owes.",
        result.overpayment,
      ), 409);
  }
});

settlements.get("/settlements", requireDashboard, async (c) => {
  const query = readQuery(c);
  if (!query) return c.json(INVALID_QUERY, 400);
  const parsed = settlementQuerySchema.safeParse(query);
  if (!parsed.success) return c.json(queryFailure(parsed.error), 400);

  const data = await listSettlements(c.env.DB, parsed.data);
  return c.json({ success: true, data, message: "Settlements retrieved" });
});

async function changeDeletion(
  c: Context<AuthorizedEnv>,
  change: (db: D1Database, id: string, userId: number) => Promise<object | null>,
  message: string,
) {
  const id = uuidSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json(fieldFailure("settlement_id"), 400);

  const data = await change(c.env.DB, id.data, c.get("userId"));
  return data
    ? c.json({ success: true, data, message })
    : c.json(failure("SETTLEMENT_NOT_FOUND", "No settlement has this settlement_id."), 404);
}

settlements.delete("/settlements/:id", requireDashboard, (c) =>
  changeDeletion(c, deleteSettlement, "Settlement deleted"));

settlements.post("/settlements/:id/restore", requireDashboard, (c) =>
  changeDeletion(c, restoreSettlement, "Settlement restored"));
