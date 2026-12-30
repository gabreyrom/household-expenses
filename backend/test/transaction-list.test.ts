import assert from "node:assert/strict";
import { test } from "node:test";
import productionApp from "../src/index.ts";
import { appAs, assertFailure, call, dashboard, DB, failingDb, send } from "./helpers.ts";

type Seed = { id: string; at?: string; user?: number; payer?: number; merchant?: string; cents?: number; deleted?: boolean };
const seed = (...rows: Seed[]) =>
  DB.batch(rows.map(({ id, at = "2026-06-15T12:00:00.000Z", user = 1, payer = 1, merchant = "Shop", cents = 100, deleted }) =>
    DB.prepare("INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, 50)")
      .bind(id, at, user, payer, merchant, cents, deleted ? "2026-06-16T00:00:00.000Z" : null, deleted ? 2 : null)));

async function list(params: Record<string, string> = {}) {
  const { status, json } = await call(dashboard(1), "GET", `/transactions?${new URLSearchParams(params)}`);
  assert.equal(status, 200, JSON.stringify(json));
  return json.data as { transactions: any[]; next_cursor: string | null };
}
const ids = async (params: Record<string, string> = {}) =>
  (await list(params)).transactions.map((row) => row.transaction_id).join("");

test("an empty dataset is a successful empty page", async () => {
  const { status, json, headers } = await call(dashboard(1), "GET", "/transactions");
  assert.equal(status, 200);
  assert.equal(headers.get("Cache-Control"), "no-store");
  assert.deepEqual(json, {
    success: true, data: { transactions: [], next_cursor: null }, message: "Transactions retrieved",
  });
});

test("rows include every field, in integer cents and UTC", async () => {
  await seed({ id: "a", user: 1, payer: 2, merchant: "Café", cents: -1234 });
  assert.deepEqual((await list()).transactions, [{
    transaction_id: "a", date_timestamp: "2026-06-15T12:00:00.000Z", user_id: 1, paid_by: 2,
    merchant: "Café", amount_cents: -1234, user_1_percent: 50, deleted_at: null, deleted_by: null,
  }]);
});

test("newest first, with the ID breaking ties", async () => {
  await seed(
    { id: "b" }, { id: "d", at: "2026-06-14T00:00:00.000Z" }, { id: "a" }, { id: "c" },
    { id: "e", at: "2026-06-16T00:00:00.000Z" },
  );
  assert.equal(await ids(), "ecbad");
});

test("status, user, payer and merchant filters work alone and combined", async () => {
  await seed(
    { id: "a", user: 1, payer: 1, merchant: "Target Store 123" },
    { id: "b", user: 1, payer: 2, merchant: "TARGET" },
    { id: "c", user: 2, payer: 1, merchant: "Trader Joe's" },
    { id: "d", user: 2, payer: 2, merchant: "target", deleted: true },
  );
  assert.equal(await ids(), "cba");
  assert.equal(await ids({ status: "active" }), "cba");
  assert.equal(await ids({ status: "deleted" }), "d");
  assert.equal(await ids({ status: "all" }), "dcba");
  assert.equal(await ids({ user_id: "1" }), "ba");
  assert.equal(await ids({ paid_by: "1" }), "ca");
  assert.equal(await ids({ user_id: "1", paid_by: "2" }), "b");
  assert.equal(await ids({ merchant: " tArGeT " }), "ba");
  assert.equal(await ids({ merchant: "joe's" }), "c");
  assert.equal(await ids({ merchant: "target", status: "all", user_id: "2", start_date: "2026-06-15", end_date: "2026-06-15" }), "d");
  assert.equal(await ids({ user_id: "99" }), "");
});

test("wildcards and SQL in merchant are plain text", async () => {
  await seed({ id: "a", merchant: "100% Fresh_Food" }, { id: "b", merchant: "Shop" });
  assert.equal(await ids({ merchant: "%" }), "a");
  assert.equal(await ids({ merchant: "_" }), "a");
  assert.equal(await ids({ merchant: "S%p" }), "");
  assert.equal(await ids({ merchant: "' OR 1=1 --" }), "");
  assert.equal(await ids({ merchant: "'; DROP TABLE transactions; --" }), "");
  assert.equal(await ids({ merchant: "x".repeat(100) }), "");
  assert.equal(await ids(), "ba");
});

test("dates are inclusive New York days on both sides of each boundary", async () => {
  for (const [day, before, first, last, after] of [
    ["2026-01-15", "2026-01-15T04:59:59.999Z", "2026-01-15T05:00:00.000Z", "2026-01-16T04:59:59.999Z", "2026-01-16T05:00:00.000Z"],
    ["2026-07-15", "2026-07-15T03:59:59.999Z", "2026-07-15T04:00:00.000Z", "2026-07-16T03:59:59.999Z", "2026-07-16T04:00:00.000Z"],
    // 23-hour day
    ["2026-03-08", "2026-03-08T04:59:59.999Z", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z", "2026-03-09T04:00:00.000Z"],
    // 25-hour day
    ["2026-11-01", "2026-11-01T03:59:59.999Z", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z", "2026-11-02T05:00:00.000Z"],
    ["2028-02-29", "2028-02-29T04:59:59.999Z", "2028-02-29T05:00:00.000Z", "2028-03-01T04:59:59.999Z", "2028-03-01T05:00:00.000Z"],
  ] as const) {
    await DB.prepare("DELETE FROM transactions").run();
    await seed({ id: "1", at: before }, { id: "2", at: first }, { id: "3", at: last }, { id: "4", at: after });
    assert.equal(await ids({ start_date: day, end_date: day }), "32", day);
    assert.equal(await ids({ start_date: day }), "432", day);
    assert.equal(await ids({ end_date: day }), "321", day);
  }
});

test("invalid, unknown and repeated parameters are rejected", async () => {
  for (const [query, code] of [
    ["start_date=2026-02-30", "INVALID_START_DATE"], ["start_date=2026-1-1", "INVALID_START_DATE"],
    ["start_date=2026-01-01T00:00:00Z", "INVALID_START_DATE"], ["start_date=1899-12-31", "INVALID_START_DATE"],
    ["end_date=", "INVALID_END_DATE"], ["end_date=3000-01-01", "INVALID_END_DATE"],
    ["start_date=2026-01-02&end_date=2026-01-01", "INVALID_DATE_RANGE"],
    ["merchant=", "INVALID_MERCHANT"], ["merchant=%20", "INVALID_MERCHANT"], ["merchant=%00", "INVALID_MERCHANT"],
    [`merchant=${"x".repeat(101)}`, "INVALID_MERCHANT"],
    ["user_id=0", "INVALID_USER_ID"], ["user_id=1.5", "INVALID_USER_ID"], ["user_id=1%20OR%201=1", "INVALID_USER_ID"],
    ["user_id=99999999999999999999", "INVALID_USER_ID"], ["paid_by=x", "INVALID_PAID_BY"],
    ["status=ACTIVE", "INVALID_STATUS"], ["status=", "INVALID_STATUS"],
    ["limit=0", "INVALID_LIMIT"], ["limit=1001", "INVALID_LIMIT"], ["limit=-1", "INVALID_LIMIT"], ["limit=1e2", "INVALID_LIMIT"],
    ["cursor=", "INVALID_CURSOR"], ["cursor=abc", "INVALID_CURSOR"], ["cursor=x_y", "INVALID_CURSOR"],
    ["cursor=2026-01-01T00:00:00.000Z", "INVALID_CURSOR"], ["cursor=2026-01-01T00:00:00.000Z_", "INVALID_CURSOR"],
    ["star_date=2026-01-01", "INVALID_QUERY"], ["__proto__=1", "INVALID_QUERY"],
    ["status=all&status=active", "INVALID_QUERY"], ["limit=1&limit=1", "INVALID_QUERY"],
  ] as const) {
    assertFailure(await call(dashboard(1), "GET", `/transactions?${query}`), 400, code);
  }
});

async function allPages(params: Record<string, string>) {
  const pages: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await list({ ...params, ...(cursor && { cursor }) });
    pages.push(page.transactions.map((row) => row.transaction_id).join(""));
    cursor = page.next_cursor;
  } while (cursor);
  return pages;
}

test("pages cover every row once, including tied timestamps", async () => {
  await seed(..."abcdefg".split("").map((id) => ({ id })), { id: "z", at: "2026-06-14T12:00:00.000Z" });
  assert.deepEqual(await allPages({ limit: "3" }), ["gfe", "dcb", "az"]);
  assert.deepEqual(await allPages({ limit: "4" }), ["gfed", "cbaz"]); // exact multiple: no empty page
  assert.deepEqual(await allPages({ limit: "8" }), ["gfedcbaz"]);
  assert.deepEqual(await allPages({ limit: "2", end_date: "2026-06-15", start_date: "2026-06-15" }), ["gf", "ed", "cb", "a"]);
});

test("rows added or deleted between pages do not shift later pages", async () => {
  await seed({ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" });
  const first = await list({ limit: "2" });
  assert.equal(first.transactions.map((row) => row.transaction_id).join(""), "dc");
  await seed({ id: "new", at: "2026-06-16T00:00:00.000Z" });
  await DB.prepare("UPDATE transactions SET deleted_at = 't', deleted_by = 1 WHERE transaction_id = 'c'").run();
  assert.equal(await ids({ limit: "2", cursor: first.next_cursor! }), "ba");
});

test("the default page is 100 and the maximum 1000", async () => {
  await DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
     INSERT INTO transactions SELECT 'id' || i, '2026-06-15T12:00:00.000Z', 1, 1, 'Shop', i, NULL, NULL, 50 FROM n`,
  ).run();
  assert.equal((await list()).transactions.length, 100);
  const first = await list({ limit: "1000" });
  assert.equal(first.transactions.length, 1000);
  const second = await list({ limit: "1000", cursor: first.next_cursor! });
  assert.equal(second.transactions.length, 1);
  assert.equal(second.next_cursor, null);
  const all = [...first.transactions, ...second.transactions];
  assert.equal(new Set(all.map((row) => row.transaction_id)).size, 1001);
  assert.equal(all.reduce((sum, row) => sum + row.amount_cents, 0), 501501);
});

test("deletion and restoration move a transaction between lists", async () => {
  const id = "550e8400-e29b-41d4-a716-446655440000";
  await seed({ id });
  await send(dashboard(1), "delete", id);
  assert.equal(await ids(), "");
  assert.equal(await ids({ status: "deleted" }), id);
  await send(dashboard(1), "restore", id);
  assert.equal(await ids(), id);
});

test("GET /transactions requires the dashboard", async () => {
  assertFailure(await call(productionApp, "GET", "/transactions"), 401, "UNAUTHORIZED");
  assertFailure(await call(appAs(1, "shortcut"), "GET", "/transactions"), 403, "FORBIDDEN");
  assertFailure(await call(appAs(1, null), "GET", "/transactions?limit=x"), 403, "FORBIDDEN");
});

test("GET /transactions hides database errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const lost = failingDb(new Error("D1_ERROR: Network connection lost."));
  assertFailure(await call(dashboard(1), "GET", "/transactions", undefined, lost), 503, "DATABASE_UNAVAILABLE");
  const broken = failingDb(new Error("D1_ERROR: no such column: paid_by"));
  assertFailure(await call(dashboard(1), "GET", "/transactions", undefined, broken), 500, "INTERNAL_ERROR");
});
