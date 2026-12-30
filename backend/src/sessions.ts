import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { hashToken, randomHex } from "./crypto.ts";

const MINUTE = 60_000;
export const ABSOLUTE_LIFETIME = 7 * 24 * 60 * MINUTE;
export const INACTIVITY_TIMEOUT = 24 * 60 * MINUTE;
// Activity is saved at most once a minute, so a session can end up to one
// minute early, never late, and normal use does not write on every request.
export const ACTIVITY_PRECISION = MINUTE;

// The browser only accepts the __Host- prefix with Secure, Path=/ and no Domain.
const COOKIE = "__Host-session";
const COOKIE_OPTIONS = { path: "/", secure: true, httpOnly: true, sameSite: "Strict" } as const;

const ago = (milliseconds: number) => new Date(Date.now() - milliseconds).toISOString();
const expiry = (createdAt: string) => new Date(Date.parse(createdAt) + ABSOLUTE_LIFETIME).toISOString();

/** Every session cookie in the request. More than one means that they conflict. */
export const sessionCookies = (c: Context): string[] =>
  (c.req.header("Cookie") ?? "").split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${COOKIE}=`))
    .map((pair) => pair.slice(COOKIE.length + 1));

export const setSessionCookie = (c: Context, token: string) =>
  setCookie(c, COOKIE, token, { ...COOKIE_OPTIONS, maxAge: ABSOLUTE_LIFETIME / 1000 });

export const clearSessionCookie = (c: Context) => deleteCookie(c, COOKIE, COOKIE_OPTIONS);

/**
 * Creates a session, but only while the password that was checked is still the
 * current one: a reset that happens during a login wins. Returns null in that case.
 */
export async function createSession(
  db: D1Database, userId: number, passwordVerifier: string, replaces: string[],
) {
  const token = randomHex(32);
  const now = ago(0);
  const [created] = await db.batch([
    db.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at)
      SELECT ?1, user_id, ?2, ?2 FROM credentials WHERE user_id = ?3 AND password_verifier = ?4`)
      .bind(await hashToken(token), now, userId, passwordVerifier),
    db.prepare(`UPDATE credentials SET failed_attempts = 0, locked_until = NULL
      WHERE user_id = ? AND password_verifier = ?`).bind(userId, passwordVerifier),
    db.prepare("DELETE FROM sessions WHERE created_at <= ? OR last_seen_at <= ?")
      .bind(ago(ABSOLUTE_LIFETIME), ago(INACTIVITY_TIMEOUT)),
    // Logging in again on the same device replaces its earlier session.
    ...await Promise.all(replaces.map(async (old) =>
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashToken(old)))),
  ]);
  return created!.meta.changes === 1 ? { token, expires_at: expiry(now) } : null;
}

/** The session's user, or null if it is unknown, revoked or past either limit. */
export async function verifySession(db: D1Database, token: string) {
  const tokenHash = await hashToken(token);
  const session = await db.prepare(
    "SELECT user_id, created_at, last_seen_at FROM sessions WHERE token_hash = ? AND created_at > ? AND last_seen_at > ?",
  ).bind(tokenHash, ago(ABSOLUTE_LIFETIME), ago(INACTIVITY_TIMEOUT))
    .first<{ user_id: number; created_at: string; last_seen_at: string }>();
  if (!session) return null;

  if (session.last_seen_at <= ago(ACTIVITY_PRECISION)) {
    // created_at never changes, so activity cannot extend the absolute limit.
    await db.prepare("UPDATE sessions SET last_seen_at = MAX(last_seen_at, ?) WHERE token_hash = ?")
      .bind(ago(0), tokenHash).run();
  }
  return { userId: session.user_id, expiresAt: expiry(session.created_at) };
}

/** Ends the session and, in the same transaction, this device's notifications. */
export async function revokeSession(db: D1Database, token: string) {
  const tokenHash = await hashToken(token);
  await db.batch(["DELETE FROM sessions WHERE token_hash = ?", "DELETE FROM push_subscriptions WHERE session_hash = ?"]
    .map((sql) => db.prepare(sql).bind(tokenHash)));
}
