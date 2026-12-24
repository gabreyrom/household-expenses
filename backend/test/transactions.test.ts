import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { getPlatformProxy } from "wrangler";
import productionApp from "../src/index.ts";
import { type AppEnv, transactions } from "../src/transactions.ts";

// In-memory D1: never reads or writes .wrangler/state or the remote database.
const proxy = await getPlatformProxy<Env>({ persist: false, remoteBindings: false });
const { DB } = proxy.env;
after(() => proxy.dispose());

const schema = readFileSync("../database/schema.sql", "utf8");
await DB.batch(
  schema.split(";").filter((sql) => sql.trim()).map((sql) => DB.prepare(sql)),
);
await DB.prepare("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')").run();
beforeEach(async () => {
  await DB.prepare("DELETE FROM transactions").run();
});

// Test-only identity: this app exists only here and wraps the real route.
function appAs(userId: number) {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("userId", userId);
    await next();
  });
  return app.route("/", transactions);
}

const newBody = (changes: object = {}) => ({
  transaction_id: crypto.randomUUID() as string,
  date_timestamp: "2026-12-23T22:30:00Z",
  merchant: "Target",
  amount: "84.50",
  ...changes,
});

async function post(
  app: Hono<AppEnv>,
  body: unknown,
  { db = DB, headers = {} }: { db?: D1Database; headers?: Record<string, string> } = {},
) {
  const response = await app.request(
    "/transactions",
    { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) },
    { DB: db },
  );
  return { status: response.status, json: (await response.json()) as any };
}

const rows = async () =>
  (await DB.prepare("SELECT * FROM transactions").all()).results;

function assertFailure(result: Awaited<ReturnType<typeof post>>, status: number, code: string) {
  assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result.json), ["success", "error"]);
  assert.equal(result.json.success, false);
  assert.equal(result.json.error.code, code);
  assert.deepEqual(Object.keys(result.json.error), ["code", "message"]);
}

test("201 stores and returns the normalized transaction", async () => {
  const body = newBody({ merchant: " Target ", amount: "084.50" });
  const data = {
    transaction_id: body.transaction_id,
    date_timestamp: "2026-12-23T22:30:00.000Z",
    merchant: "Target",
    amount_cents: 8450,
  };
  assert.deepEqual(await post(appAs(1), body), {
    status: 201,
    json: { success: true, data, message: "Transaction registered successfully" },
  });
  assert.deepEqual(await rows(), [{ ...data, user_id: 1 }]);
});

test("refunds, historical dates and the largest amount are stored", async () => {
  assert.equal((await post(appAs(1), newBody({ amount: "-12.34" }))).status, 201);
  assert.equal((await post(appAs(1), newBody({ date_timestamp: "1999-01-01T00:00:00Z" }))).status, 201);
  assert.equal((await post(appAs(1), newBody({ amount: "90071992547409.91" }))).status, 201);
  const amounts = (await rows()).map((row) => row.amount_cents).sort();
  assert.deepEqual(amounts, [-1234, 8450, Number.MAX_SAFE_INTEGER].sort());
});

test("SQL in merchant is stored as plain text", async () => {
  const merchant = "'); DROP TABLE transactions; --";
  assert.equal((await post(appAs(1), newBody({ merchant }))).status, 201);
  assert.equal((await rows())[0]?.merchant, merchant);
});

test("400 returns a specific code and stores nothing", async () => {
  const cases: [unknown, string][] = [
    ["{not json", "INVALID_JSON"],
    ["", "INVALID_JSON"],
    [[], "INVALID_REQUEST"],
    ["null", "INVALID_REQUEST"],
    [newBody({ transaction_id: "x" }), "INVALID_TRANSACTION_ID"],
    [newBody({ date_timestamp: "x" }), "INVALID_DATE_TIMESTAMP"],
    [newBody({ merchant: " " }), "INVALID_MERCHANT"],
    [newBody({ amount: "0" }), "INVALID_AMOUNT"],
    [newBody({ amount: undefined }), "INVALID_AMOUNT"],
    [newBody({ user_id: 2 }), "UNEXPECTED_FIELD"],
  ];
  for (const [body, code] of cases) assertFailure(await post(appAs(1), body), 400, code);
  assert.deepEqual(await rows(), []);
});

test("200 for an identical or equivalent retry", async () => {
  const body = newBody();
  const first = await post(appAs(1), body);
  const equivalent = {
    transaction_id: body.transaction_id.toUpperCase(),
    date_timestamp: "2026-12-23T22:30:00.000Z",
    merchant: " Target ",
    amount: "084.5",
  };
  for (const retry of [body, equivalent]) {
    assert.deepEqual(await post(appAs(1), retry), {
      status: 200,
      json: { success: true, data: first.json.data, message: "Transaction already registered" },
    });
  }
  assert.equal((await rows()).length, 1);
});

test("409 when any field differs, keeping the original", async () => {
  const body = newBody();
  await post(appAs(1), body);
  const original = await rows();
  for (const change of [
    { amount: "84.51" }, { amount: "-84.50" }, { merchant: "target" },
    { date_timestamp: "2026-12-23T22:30:01Z" },
  ]) {
    assertFailure(await post(appAs(1), { ...body, ...change }), 409, "TRANSACTION_CONFLICT");
  }
  assert.deepEqual(await rows(), original);
});

test("409 for another user's UUID reveals nothing about it", async () => {
  const body = newBody({ merchant: "Secret Shop" });
  await post(appAs(1), body);
  const sameData = await post(appAs(2), body);
  const otherData = await post(appAs(2), { ...body, merchant: "Guess" });
  const ownConflict = await post(appAs(1), { ...body, merchant: "Guess" });
  assertFailure(sameData, 409, "TRANSACTION_CONFLICT");
  assert.deepEqual(sameData, otherData);
  assert.deepEqual(sameData, ownConflict);
  assert.doesNotMatch(JSON.stringify(sameData), /Secret|8450|test-user/);
});

test("concurrent identical requests insert once", async () => {
  const body = newBody();
  const results = await Promise.all(Array.from({ length: 20 }, () => post(appAs(1), body)));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 200).length, 19);
  assert.equal((await rows()).length, 1);
});

test("concurrent conflicting requests keep only the winner", async () => {
  const body = newBody();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => post(appAs(1 + (i % 2)), { ...body, amount: `${i + 1}` })),
  );
  const winners = results.filter((r) => r.status === 201);
  assert.equal(winners.length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 19);
  const stored = await rows();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.amount_cents, winners[0]?.json.data.amount_cents);
});

const failingDb = (error: unknown) =>
  ({ prepare() { throw error; } }) as unknown as D1Database;

test("503 only for documented temporary D1 errors", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const message of [
    "D1_ERROR: Network connection lost.",
    "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
    "D1_ERROR: D1 DB is overloaded. Too many requests queued.",
    "D1_ERROR: D1 DB reset because its code was updated.",
    "D1_ERROR: Internal error while starting up D1 DB storage caused object to be reset.",
    "D1_ERROR: Internal error in D1 DB storage caused object to be reset.",
    "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
    "D1_ERROR: Replica disconnected from primary.",
    "D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.",
  ]) {
    const result = await post(appAs(1), newBody(), { db: failingDb(new Error(message)) });
    assertFailure(result, 503, "DATABASE_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(result), /D1|reset|overloaded|lost/);
  }
});

test("500 for unexpected or unclassified errors", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const error of [
    new Error("D1_ERROR: no such table: transactions: SQLITE_ERROR"),
    new Error("D1_ERROR: Exceeded maximum DB size."),
    new Error("D1_ERROR: some future message"),
    new TypeError("secret internal detail"),
    "a thrown string",
  ]) {
    const result = await post(appAs(1), newBody(), { db: failingDb(error) });
    assertFailure(result, 500, "INTERNAL_ERROR");
    assert.doesNotMatch(JSON.stringify(result), /D1|SQLITE|table|secret|string/);
  }
  // A real constraint failure: this user does not exist.
  assertFailure(await post(appAs(999), newBody()), 500, "INTERNAL_ERROR");
  assert.deepEqual(await rows(), []);
});

test("503 on the follow-up query leaves the original intact and is retryable", async (t) => {
  t.mock.method(console, "error", () => {});
  const body = newBody();
  await post(appAs(1), body);
  const db = {
    prepare(sql: string) {
      if (sql.startsWith("SELECT")) throw new Error("D1_ERROR: Network connection lost.");
      return DB.prepare(sql);
    },
  } as unknown as D1Database;
  assertFailure(await post(appAs(1), body, { db }), 503, "DATABASE_UNAVAILABLE");
  assert.equal((await post(appAs(1), body)).status, 200);
  assert.equal((await rows()).length, 1);
});

test("production app fails closed without an identity", async () => {
  const headers = { "X-User-Id": "1", userId: "1", Authorization: "Bearer 1" };
  assertFailure(await post(productionApp, newBody()), 401, "UNAUTHORIZED");
  assertFailure(await post(productionApp, newBody(), { headers }), 401, "UNAUTHORIZED");
  assertFailure(await post(productionApp, "{not json"), 401, "UNAUTHORIZED");
  assert.deepEqual(await rows(), []);
});

test("production app keeps GET /health", async (t) => {
  const healthy = await productionApp.request("/health", {}, { DB });
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { status: "ok", database: "connected" });
  t.mock.method(console, "error", () => {});
  const down = await productionApp.request("/health", {}, { DB: failingDb(new Error("down")) });
  assert.equal(down.status, 503);
});
