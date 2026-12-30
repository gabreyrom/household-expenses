import type { Context } from "hono";
import { usd } from "../../frontend/src/money.ts";
import { HOUSEHOLD_USER_IDS } from "./household.ts";
import { type AuthorizedEnv, logFailure } from "./http.ts";
import { normalizeMerchant } from "./merchants.ts";
import { EQUAL_SPLIT, shareOf } from "./split.ts";
import { type PushTarget, sendPush, vapidKeys } from "./web-push.ts";

/** Writes the text for its reader, given who made the change. */
type Describe = (actorName: string, reader: number) => string;

type Money = { merchant: string; amount_cents: number };

export const describeTransaction = ({ merchant, amount_cents }: Money): Describe => (actor, reader) => {
  const share = usd(Math.abs(shareOf(reader, amount_cents, EQUAL_SPLIT)));
  const amount = usd(Math.abs(amount_cents));
  return amount_cents < 0
    ? `${actor} added a ${amount} refund at ${merchant}.\nYour share of the refund is ${share}.`
    : `${actor} added ${amount} at ${merchant}.\nYour share is ${share}.`;
};

export const describeSplit = (
  { merchant, amount_cents, user_1_percent }: Money & { user_1_percent: number }, previousPercent: number,
): Describe => (actor, reader) => {
  const [before, after] = [previousPercent, user_1_percent]
    .map((percent) => usd(Math.abs(shareOf(reader, amount_cents, percent))));
  const share = amount_cents < 0 ? "Your share of the refund" : "Your share";
  return `${actor} updated the split at ${normalizeMerchant(merchant)}.\n${share} changed from ${before} to ${after}.`;
};

const METHODS: Record<string, string> = {
  cash: " in cash", zelle: " via Zelle", venmo: " via Venmo", bank_transfer: " by bank transfer", other: "",
};

export const describeSettlement = (
  { from_user_id, amount_cents, payment_method }: { from_user_id: number; amount_cents: number; payment_method: string },
): Describe => (actor, reader) => {
  const payment = `${usd(amount_cents)} payment${METHODS[payment_method] ?? ""}`;
  return from_user_id === reader ? `${actor} recorded your ${payment}.` : `${actor} recorded a ${payment}.`;
};

async function deliver(c: Context<AuthorizedEnv>, describe: Describe) {
  const actor = c.get("userId");
  const reader = HOUSEHOLD_USER_IDS.find((id) => id !== actor)!;
  const [names, devices] = await c.env.DB.batch<any>([
    c.env.DB.prepare("SELECT user_name FROM users WHERE user_id = ?").bind(actor),
    c.env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?").bind(reader),
  ]);
  const targets: PushTarget[] = devices!.results;
  if (targets.length === 0) return;
  const keys = vapidKeys(c.env.VAPID_KEYS);
  if (!keys) return logFailure("PUSH_NOT_CONFIGURED", c);

  // The tag is unique, so a message that a push service repeats is shown once.
  const message = JSON.stringify({
    title: "DuoExpenses", body: describe(names!.results[0].user_name, reader), tag: crypto.randomUUID(),
  });
  const subject = new URL(c.req.url).origin; // push services require an address of the sender
  await Promise.all(targets.map(async (target) => {
    const result = await sendPush(target, message, keys, subject).catch(() => "failed");
    if (result === "failed") logFailure("PUSH_FAILED", c);
    if (result === "gone") {
      await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(target.endpoint).run();
    }
  }));
}

/**
 * Tells the other person about a change that has already been saved. Runs after
 * the response, is tried once, and can never make the request fail.
 */
export function notifyOther(c: Context<AuthorizedEnv>, describe: Describe) {
  const delivery = deliver(c, describe).catch(() => logFailure("PUSH_FAILED", c));
  try {
    c.executionCtx.waitUntil(delivery);
  } catch {
    // Only tests run without an execution context.
  }
}
