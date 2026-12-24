import { Hono } from "hono";
import { type AppEnv, transactions } from "./transactions.ts";

const app = new Hono<AppEnv>();

app.get("/health", async (c) => {
  try {
    const value = await c.env.DB
      .prepare("SELECT 1 AS connection_test")
      .first<number>("connection_test");
    if (value === 1) return c.json({ status: "ok", database: "connected" });
  } catch (error) {
    console.error("Health check failed", error);
  }
  return c.json({ status: "error", database: "error" }, 503);
});

app.route("/", transactions);

export default app;
