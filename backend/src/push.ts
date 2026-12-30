import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { hashToken } from "./crypto.ts";
import {
  type AppEnv, type AuthorizedEnv, failure, fieldFailure, INVALID_JSON, logFailure, readJson, requireDashboard,
  UNAUTHORIZED, validationFailure,
} from "./http.ts";
import { sessionCookies } from "./sessions.ts";
import { isPublicKey, isPushService, vapidKeys } from "./web-push.ts";

const MAX_DEVICES = 10; // per person; the oldest is replaced

const endpoint = z.string().max(1024).refine(isPushService);
const subscriptionSchema = z.strictObject({
  endpoint,
  keys: z.strictObject({ p256dh: z.string().regex(/^B[\w-]{86}$/), auth: z.string().regex(/^[\w-]{22}$/) }),
});
const deviceSchema = z.strictObject({ endpoint: endpoint.nullable() });

const limitChanges = createMiddleware<AuthorizedEnv>(async (c, next) => {
  const { success } = await c.env.PUSH_RATE_LIMITER.limit({ key: `user-${c.get("userId")}` });
  if (!success) {
    logFailure("PUSH_RATE_LIMITED", c);
    c.header("Retry-After", "60");
    return c.json(failure("TOO_MANY_REQUESTS", "Too many notification changes. Wait a minute."), 429);
  }
  await next();
});

const sessionHash = (c: Context) => hashToken(sessionCookies(c)[0] ?? "");

// Part of each write, so a request that overlaps with signing out cannot win.
const SESSION_EXISTS = "EXISTS (SELECT 1 FROM sessions WHERE token_hash = ?1)";

export const push = new Hono<AppEnv>();

push.get("/push/key", requireDashboard, (c) => {
  const keys = vapidKeys(c.env.VAPID_KEYS);
  if (keys) return c.json({ success: true, data: { public_key: keys.publicKey }, message: "Key retrieved" });
  logFailure("PUSH_NOT_CONFIGURED", c);
  return c.json(failure("PUSH_NOT_CONFIGURED", "Notifications are not set up yet."), 503);
});

/** Turns notifications on for this device and the signed-in person. */
push.post("/push/subscriptions", requireDashboard, limitChanges, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = subscriptionSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);
  const { endpoint, keys } = parsed.data;
  if (!(await isPublicKey(keys.p256dh))) return c.json(fieldFailure("keys"), 400);

  const session = await sessionHash(c);
  const userId = c.get("userId");
  const [saved] = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO push_subscriptions (endpoint, user_id, session_hash, p256dh, auth, created_at)
       SELECT ?2, ?3, ?1, ?4, ?5, ?6 WHERE ${SESSION_EXISTS}
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, session_hash = excluded.session_hash,
         p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at
       RETURNING user_id`,
    ).bind(session, endpoint, userId, keys.p256dh, keys.auth, new Date().toISOString()),
    // A device has one subscription at a time.
    c.env.DB.prepare("DELETE FROM push_subscriptions WHERE session_hash = ? AND endpoint != ?").bind(session, endpoint),
    c.env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE user_id = ?1 AND endpoint NOT IN (
         SELECT endpoint FROM push_subscriptions WHERE user_id = ?1
         ORDER BY endpoint = ?2 DESC, created_at DESC LIMIT ${MAX_DEVICES})`,
    ).bind(userId, endpoint),
  ]);
  if (saved!.results.length === 0) return c.json(UNAUTHORIZED, 401);
  return c.json({ success: true, data: { enabled: true }, message: "Notifications enabled" });
});

/**
 * Reports whether this device's subscription belongs to the signed-in person, and
 * ties it to the current session. Removes it if it belongs to someone else, and
 * whatever this device used before.
 */
push.post("/push/subscriptions/sync", requireDashboard, limitChanges, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = deviceSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);

  const session = await sessionHash(c);
  const userId = c.get("userId");
  const [, , current] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM push_subscriptions WHERE session_hash = ? AND endpoint IS NOT ?")
      .bind(session, parsed.data.endpoint),
    c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id != ?")
      .bind(parsed.data.endpoint, userId),
    c.env.DB.prepare(
      `UPDATE push_subscriptions SET session_hash = ?1
       WHERE endpoint = ?2 AND user_id = ?3 AND ${SESSION_EXISTS} RETURNING user_id`,
    ).bind(session, parsed.data.endpoint, userId),
  ]);
  return c.json({ success: true, data: { enabled: current!.results.length > 0 }, message: "Notifications checked" });
});

push.delete("/push/subscriptions", requireDashboard, limitChanges, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = deviceSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);
  await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND (endpoint = ? OR session_hash = ?)")
    .bind(c.get("userId"), parsed.data.endpoint, await sessionHash(c)).run();
  return c.json({ success: true, data: { enabled: false }, message: "Notifications disabled" });
});
