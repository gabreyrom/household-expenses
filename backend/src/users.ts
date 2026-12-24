import { Hono } from "hono";
import { type AppEnv, requireDashboard } from "./http.ts";

export const userExists = async (db: D1Database, userId: number): Promise<boolean> =>
  (await db.prepare("SELECT 1 FROM users WHERE user_id = ?").bind(userId).first()) !== null;

export const users = new Hono<AppEnv>();

users.get("/users", requireDashboard, async (c) => {
  const { results } = await c.env.DB
    .prepare("SELECT user_id, user_name FROM users ORDER BY user_id")
    .all<{ user_id: number; user_name: string }>();
  c.header("Cache-Control", "no-store");
  return c.json({ success: true, data: { users: results }, message: "Users retrieved" });
});
