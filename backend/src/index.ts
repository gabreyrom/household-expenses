import { Hono } from "hono";
import { balances } from "./balances.ts";
import { type AppEnv, handleError } from "./http.ts";
import { settlements } from "./settlements.ts";
import { transactions } from "./transactions.ts";
import { users } from "./users.ts";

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
app.route("/", users);
app.route("/", settlements);
app.route("/", balances);
app.onError(handleError);

export default app;
