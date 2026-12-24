import { z } from "zod";

const MAX_FUTURE_MS = 5 * 60 * 1000;

// Removes the decimal point as text ("84.5" -> "8450"), so no floating-point
// arithmetic is involved. Expects input already checked by the amount regex.
function toCents(amount: string): number {
  const [whole = "", fraction = ""] = amount.split(".");
  return Number(whole + fraction.padEnd(2, "0"));
}

// Lowercased so a retry with different letter case is the same transaction.
export const transactionIdSchema = z.uuidv4().toLowerCase();

export const transactionSchema = z
  .strictObject({
    transaction_id: transactionIdSchema,
    // One fixed-width UTC format, so text order in the database is date order.
    date_timestamp: z.iso
      .datetime()
      .transform((value) => new Date(value).toISOString())
      .refine((value) => Date.parse(value) <= Date.now() + MAX_FUTURE_MS),
    // Cc = control characters, Cs = unpaired surrogates (malformed Unicode).
    merchant: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value)),
    amount: z
      .string()
      .regex(/^-?\d+(\.\d{1,2})?$/)
      .transform(toCents)
      .refine((cents) => Number.isSafeInteger(cents) && cents !== 0),
  })
  .transform(({ amount, ...rest }) => ({ ...rest, amount_cents: amount }));

export type Transaction = z.output<typeof transactionSchema>;
