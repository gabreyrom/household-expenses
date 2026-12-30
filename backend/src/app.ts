import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { auth } from "./auth.ts";
import { balances } from "./balances.ts";
import { type AppEnv, failure, handleError, logFailure } from "./http.ts";
import { push } from "./push.ts";
import { settlements } from "./settlements.ts";
import { transactions } from "./transactions.ts";
import { users } from "./users.ts";

const limitBody = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (c) => c.json(failure("BODY_TOO_LARGE", "The request body is too large."), 413),
  });

/**
 * Builds the API around the middleware that identifies the caller and rejects
 * everyone else. index.ts, the only entry point, always passes the real one.
 */
export function createApp(authenticate: MiddlewareHandler<AppEnv>) {
  const app = new Hono<AppEnv>();
  app.onError(handleError);
  app.notFound((c) => c.json(failure("NOT_FOUND", "This endpoint does not exist."), 404));

  app.use(secureHeaders({
    contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    xFrameOptions: "DENY",
  }));
  app.use(async (c, next) => {
    c.header("Cache-Control", "no-store");
    const { protocol, hostname } = new URL(c.req.url);
    if (protocol !== "https:" && hostname !== "localhost" && hostname !== "127.0.0.1") {
      return c.json(failure("HTTPS_REQUIRED", "Use HTTPS."), 403);
    }
    await next();
  });
  app.use(authenticate);
  app.use("/auth/*", limitBody(1024));
  app.use(limitBody(16 * 1024));

  app.get("/health", async (c) => {
    try {
      const value = await c.env.DB
        .prepare("SELECT 1 AS connection_test")
        .first<number>("connection_test");
      if (value === 1) return c.json({ status: "ok", database: "connected" });
    } catch {
      // Reported below, without the original error.
    }
    logFailure("HEALTH_CHECK_FAILED", c);
    return c.json({ status: "error", database: "error" }, 503);
  });

  app.route("/", auth);
  app.route("/", transactions);
  app.route("/", users);
  app.route("/", settlements);
  app.route("/", balances);
  app.route("/", push);
  return app;
}
