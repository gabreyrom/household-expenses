import { z } from "zod";
import { isOther, normalizeMerchant } from "./merchants.ts";
import { datesInOrder, pageParameters, userIdParameter } from "./list-queries.ts";

const MAX_FUTURE_MS = 5 * 60 * 1000;

// Removes the decimal point as text ("84.5" -> "8450"), so no floating-point
// arithmetic is involved. Expects input already checked by the amount regex.
function toCents(amount: string): number {
  const [whole = "", fraction = ""] = amount.split(".");
  return Number(whole + fraction.padEnd(2, "0"));
}

// Lowercased so a retry with different letter case is the same record.
export const uuidSchema = z.uuidv4().toLowerCase();

// One fixed-width UTC format, so text order in the database is date order.
export const timestampSchema = z.iso
  .datetime()
  .transform((value) => new Date(value).toISOString())
  .refine((value) => Date.parse(value) <= Date.now() + MAX_FUTURE_MS);

export const amountSchema = z
  .string()
  .regex(/^-?\d+(\.\d{1,2})?$/)
  .transform(toCents)
  .refine((cents) => Number.isSafeInteger(cents) && cents !== 0);

export const userIdSchema = z.int().positive();

// Cc = control characters, Cs = unpaired surrogates (malformed Unicode).
const merchantText = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value));

// Validated first, so normalization never hides an invalid character. "Other"
// is a menu option that asks for the real name, so it is not a merchant.
const merchantSchema = merchantText.transform(normalizeMerchant).refine((name) => !isOther(name));

const editableFields = z.strictObject({
  date_timestamp: timestampSchema,
  paid_by: userIdSchema,
  merchant: merchantSchema,
  amount: amountSchema,
});

export const transactionSchema = editableFields
  .extend({ transaction_id: uuidSchema })
  .transform(({ amount, ...rest }) => ({ ...rest, amount_cents: amount }));

export const transactionEditSchema = editableFields
  .partial()
  .refine((edit) => Object.keys(edit).length > 0, { path: ["$empty"] })
  .transform(({ amount, ...rest }) => ({ ...rest, amount_cents: amount }));

export const splitSchema = z.strictObject({ user_1_percent: z.int().min(0).max(100).multipleOf(5) });

export const transactionQuerySchema = z
  .strictObject({
    ...pageParameters,
    merchant: merchantText.optional(),
    user_id: userIdParameter.optional(),
    paid_by: userIdParameter.optional(),
  })
  .refine(datesInOrder, { path: ["$range"] });

export type Transaction = z.output<typeof transactionSchema>;
export type TransactionEdit = z.output<typeof transactionEditSchema>;
export type TransactionQuery = z.output<typeof transactionQuerySchema>;
