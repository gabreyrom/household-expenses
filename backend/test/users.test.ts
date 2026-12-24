import assert from "node:assert/strict";
import { test } from "node:test";
import productionApp from "../src/index.ts";
import { appAs, assertFailure, call, dashboard, failingDb } from "./helpers.ts";

test("GET /users returns members in order", async () => {
  const { status, json, headers } = await call(dashboard(2), "GET", "/users");
  assert.equal(status, 200);
  assert.equal(headers.get("Cache-Control"), "no-store");
  assert.deepEqual(json, {
    success: true,
    data: { users: [{ user_id: 1, user_name: "test-user-1" }, { user_id: 2, user_name: "test-user-2" }] },
    message: "Users retrieved",
  });
});

test("GET /users requires the dashboard", async () => {
  assertFailure(await call(productionApp, "GET", "/users"), 401, "UNAUTHORIZED");
  assertFailure(await call(appAs(1, "shortcut"), "GET", "/users"), 403, "FORBIDDEN");
  assertFailure(await call(appAs(1, null), "GET", "/users"), 403, "FORBIDDEN");
});

test("GET /users hides database errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const lost = failingDb(new Error("D1_ERROR: Network connection lost."));
  assertFailure(await call(dashboard(1), "GET", "/users", undefined, lost), 503, "DATABASE_UNAVAILABLE");
  const broken = failingDb(new Error("D1_ERROR: no such table: users"));
  assertFailure(await call(dashboard(1), "GET", "/users", undefined, broken), 500, "INTERNAL_ERROR");
});
