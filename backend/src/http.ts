import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { routePath } from "hono/route";
import type { z } from "zod";
import { InvalidHouseholdError } from "./household.ts";
import { MissingSecretError } from "./password-verifier.ts";

type AuthSource = "dashboard" | "shortcut";

// These variables are only set by authenticate.ts, from the verified credential.
export type AppEnv = {
  Bindings: Env;
  Variables: { userId?: number; authSource?: AuthSource; sessionExpiresAt?: string };
};

// Past an authorization check, TypeScript knows that userId is present.
export type AuthorizedEnv = AppEnv & { Variables: { userId: number } };

export const failure = (code: string, message: string, details?: object) => ({
  success: false,
  error: { code, message, ...(details && { details }) },
});

export const UNAUTHORIZED = failure("UNAUTHORIZED", "Authentication is required.");

// --- Authorization: every private route names one of these checks ---

const allow = (sources: AuthSource[], message: string) =>
  createMiddleware<AuthorizedEnv>(async (c, next) => {
    if (c.get("userId") === undefined) {
      return c.json(UNAUTHORIZED, 401);
    }
    const source = c.get("authSource");
    if (source === undefined || !sources.includes(source)) {
      return c.json(failure("FORBIDDEN", message), 403);
    }
    await next();
  });

export const requireDashboard = allow(
  ["dashboard"], "This action is only available from the dashboard.",
);
export const requireShortcut = allow(
  ["shortcut"], "This action is only available from a Shortcut.",
);
export const requireDashboardOrShortcut = allow(
  ["dashboard", "shortcut"], "This credential cannot register transactions.",
);

// --- Input ---

/** The parsed JSON body, or undefined (which JSON cannot express) if malformed. */
export const readJson = (c: Context): Promise<unknown> => c.req.json().catch(() => undefined);

/** Query parameters as an object, or undefined if any parameter is repeated. */
export function readQuery(c: Context): Record<string, string> | undefined {
  const entries = [...new URL(c.req.url).searchParams];
  return new Set(entries.map(([name]) => name)).size === entries.length
    ? Object.fromEntries(entries)
    : undefined;
}

export const INVALID_JSON = failure("INVALID_JSON", "The request body must be valid JSON.");
export const INVALID_QUERY = failure("INVALID_QUERY", "The query contains an unknown or repeated parameter.");

const USER_ID_RULE = "must identify a household user.";
const DATE_RULE = "must be a calendar date such as 2026-12-31, from 1900 to 2999.";
const FIELD_FAILURES: Record<string, [code: string, message: string]> = {
  transaction_id: ["INVALID_TRANSACTION_ID", "transaction_id must be a UUID v4."],
  settlement_id: ["INVALID_SETTLEMENT_ID", "settlement_id must be a UUID v4."],
  date_timestamp: [
    "INVALID_DATE_TIMESTAMP",
    "date_timestamp must be a UTC time such as 2026-12-23T22:30:00Z, at most five minutes in the future.",
  ],
  username: ["INVALID_USERNAME", "username must be 1 to 64 characters of text."],
  password_key: ["INVALID_PASSWORD_KEY", "password_key must be 64 lowercase hexadecimal characters."],
  merchant: ["INVALID_MERCHANT", "merchant must be 1 to 100 characters of text without control characters."],
  amount: [
    "INVALID_AMOUNT",
    "amount must be a decimal string with up to two decimal places, such as \"84.50\". It cannot be zero, and settlements must be positive.",
  ],
  user_id: ["INVALID_USER_ID", `user_id ${USER_ID_RULE}`],
  paid_by: ["INVALID_PAID_BY", `paid_by ${USER_ID_RULE}`],
  from_user_id: ["INVALID_FROM_USER_ID", `from_user_id ${USER_ID_RULE}`],
  to_user_id: ["INVALID_TO_USER_ID", `to_user_id ${USER_ID_RULE}`],
  payment_method: ["INVALID_PAYMENT_METHOD", "payment_method must be cash, zelle, venmo, bank_transfer or other."],
  confirmed_overpayment_cents: [
    "INVALID_CONFIRMED_OVERPAYMENT", "confirmed_overpayment_cents must be a whole number of cents, zero or more.",
  ],
  confirmed_duplicate_ids: [
    "INVALID_CONFIRMED_DUPLICATES", "confirmed_duplicate_ids must be a list of at most 100 settlement UUIDs.",
  ],
  user_1_percent: ["INVALID_SPLIT", "user_1_percent must be a multiple of 5 from 0 to 100."],
  endpoint: ["INVALID_ENDPOINT", "endpoint must be the address of a supported browser's push service."],
  keys: ["INVALID_KEYS", "keys must be the p256dh and auth keys of a push subscription."],
  start_date: ["INVALID_START_DATE", `start_date ${DATE_RULE}`],
  end_date: ["INVALID_END_DATE", `end_date ${DATE_RULE}`],
  status: ["INVALID_STATUS", "status must be active, deleted or all."],
  limit: ["INVALID_LIMIT", "limit must be a whole number from 1 to 1000."],
  cursor: ["INVALID_CURSOR", "cursor must be the next_cursor value from a previous page."],
  // Rules about several fields together, reported under these path names.
  $empty: ["EMPTY_UPDATE", "At least one editable field is required."],
  $range: ["INVALID_DATE_RANGE", "start_date must not be after end_date."],
  $same_user: ["SAME_USER", "from_user_id and to_user_id must be different."],
};

export const fieldFailure = (field: string) => {
  const known = FIELD_FAILURES[field];
  return known
    ? failure(...known)
    : failure("INVALID_REQUEST", "The request body must be a JSON object.");
};

/** Describes the first problem that Zod found. */
export function validationFailure(error: z.ZodError) {
  const issue = error.issues[0];
  return issue?.code === "unrecognized_keys"
    ? failure("UNEXPECTED_FIELD", "The request contains a field that is not allowed.")
    : fieldFailure(String(issue?.path[0]));
}

export const queryFailure = (error: z.ZodError) =>
  error.issues[0]?.code === "unrecognized_keys" ? INVALID_QUERY : validationFailure(error);

// --- Errors ---

// Temporary failures documented by Cloudflare; anything else is unexpected.
// https://developers.cloudflare.com/d1/observability/debug-d1/
const TEMPORARY_D1_ERRORS = [
  "Network connection lost",
  "D1 DB is overloaded",
  "reset because its code was updated",
  "caused object to be reset",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue",
];

/**
 * Logs a predefined code and the route pattern, for example
 * "DATABASE_ERROR PATCH /transactions/:id". Error messages, URLs, headers and
 * bodies are never logged, because they can contain financial data or credentials.
 */
export const logFailure = (code: string, c: Context) =>
  console.error(`${code} ${c.req.method} ${routePath(c, -1)}`);

export function handleError(error: Error, c: Context) {
  if (error instanceof InvalidHouseholdError) {
    logFailure("INVALID_HOUSEHOLD_CONFIGURATION", c);
    return c.json(
      failure("INVALID_HOUSEHOLD_CONFIGURATION", "The household is not set up correctly, so nothing was changed."),
      500,
    );
  }
  if (error instanceof MissingSecretError) {
    logFailure("AUTH_NOT_CONFIGURED", c);
    return c.json(failure("AUTH_NOT_CONFIGURED", "Login is not set up correctly."), 500);
  }
  if (TEMPORARY_D1_ERRORS.some((text) => error.message.includes(text))) {
    logFailure("DATABASE_UNAVAILABLE", c);
    return c.json(failure("DATABASE_UNAVAILABLE", "The database is temporarily unavailable. Try again."), 503);
  }
  logFailure(error.message.startsWith("D1_") ? "DATABASE_ERROR" : "UNEXPECTED_ERROR", c);
  return c.json(failure("INTERNAL_ERROR", "An unexpected error occurred."), 500);
}
