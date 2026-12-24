import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import {
  type AppEnv, failure, INVALID_JSON, logFailure, readJson, requireDashboard, validationFailure,
} from "./http.ts";
import { reserveLoginAttempt } from "./login-attempts.ts";
import { PASSWORD_ITERATIONS } from "./password-key.ts";
import { checkPasswordKey, fakeSalt, secretKey } from "./password-verifier.ts";
import { clearSessionCookie, createSession, revokeSession, sessionCookies, setSessionCookie } from "./sessions.ts";

// One message for a wrong password, an unknown username and a locked account.
const LOGIN_FAILED = failure(
  "LOGIN_FAILED", "Login failed. Check your username and password. After several attempts, wait 15 minutes.",
);

const NO_VERIFIER = "0".repeat(64);

/** The sender's address. An IPv6 customer controls a whole /64 network, so that counts as one sender. */
export function senderKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [start = "", end = ""] = ip.split("::");
  const head = start.split(":").filter(Boolean);
  const tail = end.split(":").filter(Boolean);
  const zeros = Array(Math.max(0, 8 - head.length - tail.length)).fill("0");
  return [...head, ...zeros, ...tail].slice(0, 4).join(":");
}

// Runs before the body is parsed and before any database query. Cloudflare sets
// this header itself, so a client cannot choose its own address.
const limitLogins = createMiddleware<AppEnv>(async (c, next) => {
  const key = senderKey(c.req.header("CF-Connecting-IP") ?? "unknown");
  const { success } = await c.env.LOGIN_RATE_LIMITER.limit({ key });
  if (!success) {
    logFailure("LOGIN_RATE_LIMITED", c);
    c.header("Retry-After", "60");
    return c.json(failure("TOO_MANY_REQUESTS", "Too many login requests. Wait a minute."), 429);
  }
  await next();
});

const username = z.string().trim().toLowerCase().min(1).max(64);
const startSchema = z.strictObject({ username });
const loginSchema = z.strictObject({ username, password_key: z.string().regex(/^[0-9a-f]{64}$/) });

const userName = (db: D1Database, userId: number) =>
  db.prepare("SELECT user_name FROM users WHERE user_id = ?").bind(userId).first<string>("user_name");

export const auth = new Hono<AppEnv>();

auth.post("/auth/login/start", limitLogins, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = startSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);

  // Always calculated, so known and unknown usernames take the same work.
  const fake = await fakeSalt(await secretKey(c.env.LOGIN_SALT_KEY), parsed.data.username);
  const real = await c.env.DB.prepare("SELECT password_salt FROM credentials WHERE username = ?")
    .bind(parsed.data.username).first<string>("password_salt");
  const data = { salt: real ?? fake, iterations: PASSWORD_ITERATIONS };
  return c.json({ success: true, data, message: "Login started" });
});

auth.post("/auth/login", limitLogins, async (c) => {
  const body = await readJson(c);
  if (body === undefined) return c.json(INVALID_JSON, 400);
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) return c.json(validationFailure(parsed.error), 400);

  const key = await secretKey(c.env.PASSWORD_HMAC_KEY); // a missing secret must not cost an attempt
  const account = await reserveLoginAttempt(c.env.DB, parsed.data.username);
  // Without an account, the same check still runs, and "account &&" below rejects it.
  const matches = await checkPasswordKey(key, parsed.data.password_key, account?.password_verifier ?? NO_VERIFIER);
  const session = account && matches
    ? await createSession(c.env.DB, account.user_id, account.password_verifier, sessionCookies(c))
    : null;
  if (!account || !session) {
    logFailure("LOGIN_FAILED", c);
    return c.json(LOGIN_FAILED, 401);
  }

  setSessionCookie(c, session.token);
  const data = {
    user_id: account.user_id,
    user_name: await userName(c.env.DB, account.user_id),
    expires_at: session.expires_at,
  };
  return c.json({ success: true, data, message: "Logged in" });
});

auth.post("/auth/logout", requireDashboard, async (c) => {
  for (const token of sessionCookies(c)) await revokeSession(c.env.DB, token);
  clearSessionCookie(c);
  return c.json({ success: true, data: null, message: "Logged out" });
});

auth.get("/auth/me", requireDashboard, async (c) => {
  const data = {
    user_id: c.get("userId"),
    user_name: await userName(c.env.DB, c.get("userId")),
    expires_at: c.get("sessionExpiresAt"),
  };
  return c.json({ success: true, data, message: "Session is active" });
});
