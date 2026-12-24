import { z } from "zod";
import { HOUSEHOLD_USER_IDS } from "./household.ts";
import { datesInOrder, pageParameters, userIdParameter } from "./list-queries.ts";
import { amountSchema, timestampSchema, userIdSchema, uuidSchema } from "./transaction-schema.ts";

const householdUserId = userIdSchema.refine((id) => HOUSEHOLD_USER_IDS.includes(id));

// Also enforced by a CHECK in the database; adding a method needs a migration.
const paymentMethod = z.enum(["cash", "zelle", "venmo", "bank_transfer", "other"]);

export const settlementSchema = z
  .strictObject({
    settlement_id: uuidSchema,
    date_timestamp: timestampSchema,
    from_user_id: householdUserId,
    to_user_id: householdUserId,
    amount: amountSchema.refine((cents) => cents > 0),
    payment_method: paymentMethod,
    // Confirmations repeat what a previous 409 reported, so they approve only that.
    confirmed_overpayment_cents: z.int().nonnegative().default(0),
    confirmed_duplicate_ids: z.array(uuidSchema).max(100).default([]),
  })
  .refine((s) => s.from_user_id !== s.to_user_id, { path: ["$same_user"] })
  .transform(({ amount, confirmed_overpayment_cents, confirmed_duplicate_ids, ...rest }) => ({
    settlement: { ...rest, amount_cents: amount },
    confirmed: { overpayment_cents: confirmed_overpayment_cents, duplicate_ids: confirmed_duplicate_ids },
  }));

export const settlementQuerySchema = z
  .strictObject({
    ...pageParameters,
    from_user_id: userIdParameter.optional(),
    to_user_id: userIdParameter.optional(),
    payment_method: paymentMethod.optional(),
  })
  .refine(datesInOrder, { path: ["$range"] });

export type SettlementRequest = z.output<typeof settlementSchema>;
export type SettlementQuery = z.output<typeof settlementQuerySchema>;
