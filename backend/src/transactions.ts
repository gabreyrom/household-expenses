import { Hono } from "hono";
import type { z } from "zod";
import { transactionSchema } from "./transaction-schema.ts";
import { isTemporaryDatabaseError, saveTransaction } from "./transaction-store.ts";

// userId must only ever be set by authentication middleware.
export type AppEnv = { Bindings: Env; Variables: { userId?: number } };

const failure = (code: string, message: string) => ({
  success: false,
  error: { code, message },
});

const FIELD_FAILURES = new Map<PropertyKey | undefined, ReturnType<typeof failure>>([
  ["transaction_id", failure("INVALID_TRANSACTION_ID", "transaction_id must be a UUID v4.")],
  ["date_timestamp", failure(
    "INVALID_DATE_TIMESTAMP",
    "date_timestamp must be a UTC time such as 2026-12-23T22:30:00Z, at most five minutes in the future.",
  )],
  ["merchant", failure(
    "INVALID_MERCHANT",
    "merchant must be 1 to 100 characters of text without control characters.",
  )],
  ["amount", failure(
    "INVALID_AMOUNT",
    "amount must be a nonzero decimal string with up to two decimal places, such as \"84.50\".",
  )],
]);

function validationFailure(error: z.ZodError) {
  const issue = error.issues[0];
  if (issue?.code === "unrecognized_keys") {
    return failure("UNEXPECTED_FIELD", "The request contains a field that is not allowed.");
  }
  return FIELD_FAILURES.get(issue?.path[0])
    ?? failure("INVALID_REQUEST", "The request body must be a JSON object.");
}

export const transactions = new Hono<AppEnv>();

transactions.post("/transactions", async (c) => {
  const userId = c.get("userId");
  if (userId === undefined) {
    return c.json(failure("UNAUTHORIZED", "Authentication is required."), 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(failure("INVALID_JSON", "The request body must be valid JSON."), 400);
  }

  const parsed = transactionSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);

  const result = await saveTransaction(c.env.DB, userId, parsed.data);
  if (result === "conflict") {
    return c.json(
      failure("TRANSACTION_CONFLICT", "transaction_id is already used by a different transaction."),
      409,
    );
  }
  return result === "created"
    ? c.json({ success: true, data: parsed.data, message: "Transaction registered successfully" }, 201)
    : c.json({ success: true, data: parsed.data, message: "Transaction already registered" }, 200);
});

transactions.onError((error, c) => {
  console.error("POST /transactions failed", error);
  return isTemporaryDatabaseError(error)
    ? c.json(failure("DATABASE_UNAVAILABLE", "The database is temporarily unavailable. Try again."), 503)
    : c.json(failure("INTERNAL_ERROR", "An unexpected error occurred."), 500);
});
