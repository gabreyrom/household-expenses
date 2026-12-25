import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { type AppEnv, failure, UNAUTHORIZED } from "./http.ts";
import { sessionCookies, verifySession } from "./sessions.ts";
import { verifyShortcutToken } from "./shortcut-tokens.ts";

// Everything not listed here requires a verified session, including unknown paths.
const LOGIN_ENDPOINTS = ["POST /auth/login/start", "POST /auth/login"];
const SHORTCUT_ENDPOINTS = ["POST /transactions/prepare", "POST /transactions"];

/**
 * CSRF protection. Browsers set these headers themselves and other sites cannot
 * change them. Sec-Fetch-Site is the main signal; Origin is the fallback, and
 * must also match when both are present. Changes need at least one of them.
 */
function isSameOrigin(c: Context): boolean {
  const site = c.req.header("Sec-Fetch-Site");
  const origin = c.req.header("Origin");
  if (origin !== undefined && origin !== new URL(c.req.url).origin) return false;
  const isRead = c.req.method === "GET";
  // "none" means that the user opened the address directly.
  if (site !== undefined) return site === "same-origin" || (isRead && site === "none");
  return origin !== undefined || isRead;
}

export const authenticate = createMiddleware<AppEnv>(async (c, next) => {
  const endpoint = `${c.req.method} ${c.req.path}`;
  if (endpoint === "GET /health") return next();

  const authorization = c.req.header("Authorization");
  const cookies = sessionCookies(c);
  if (cookies.length > 1 || (cookies.length > 0 && authorization !== undefined)) {
    return c.json(failure("AMBIGUOUS_CREDENTIALS", "Send exactly one credential."), 400);
  }

  const isLogin = LOGIN_ENDPOINTS.includes(endpoint);
  if ((isLogin || cookies.length > 0) && !isSameOrigin(c)) {
    return c.json(failure("CSRF_REJECTED", "This request must come from the dashboard."), 403);
  }
  if (isLogin) return next();

  if (authorization !== undefined) {
    const userId = await verifyShortcutToken(c.env.DB, authorization);
    if (userId === null) return c.json(UNAUTHORIZED, 401);
    if (!SHORTCUT_ENDPOINTS.includes(endpoint)) {
      return c.json(failure("FORBIDDEN", "Shortcut tokens can only register transactions."), 403);
    }
    c.set("userId", userId);
    c.set("authSource", "shortcut");
    return next();
  }

  const session = cookies[0] ? await verifySession(c.env.DB, cookies[0]) : null;
  if (!session) return c.json(UNAUTHORIZED, 401);
  c.set("userId", session.userId);
  c.set("sessionExpiresAt", session.expiresAt);
  c.set("authSource", "dashboard");
  return next();
});
