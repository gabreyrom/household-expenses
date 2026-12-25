import assert from "node:assert/strict";
import { test } from "node:test";
import { bearer, cookie, issueToken, login, request, setPasswords, setToken } from "./auth-helpers.ts";
import { appAs, assertFailure, call, dashboard, DB, newSettlement, register, rows, settle, settlementRows } from "./helpers.ts";
import { transactionSchema } from "../src/transaction-schema.ts";

const prepare = (headers: Record<string, string> = {}, options: { body?: unknown; env?: object } = {}) =>
  request("POST", "/transactions/prepare", { headers, ...options });

test("each user's token gets a valid ID and the current UTC time", async () => {
  for (const userId of [1, 2]) {
    const headers = bearer(await issueToken(userId));
    const before = Date.now();
    const result = await prepare(headers);
    const after = Date.now();
    assert.equal(result.status, 200);
    const { transaction_id, date_timestamp } = result.json.data;
    assert.deepEqual(result.json, {
      success: true, data: { transaction_id, date_timestamp }, message: "Transaction prepared",
    });
    assert.match(transaction_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(date_timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(before <= Date.parse(date_timestamp) && Date.parse(date_timestamp) <= after);
    assert.equal(result.headers.get("Cache-Control"), "no-store");

    // POST /transactions accepts both values and stores them unchanged.
    const parsed = transactionSchema.parse({ ...result.json.data, merchant: "Target", amount: "1", paid_by: 1 });
    assert.deepEqual([parsed.transaction_id, parsed.date_timestamp], [transaction_id, date_timestamp]);
  }
});

test("missing, invalid and revoked tokens are rejected", async () => {
  const token = await issueToken(1);
  assertFailure(await prepare(), 401, "UNAUTHORIZED");
  for (const authorization of ["", "Bearer", token, `Bearer ${token}0`, `Bearer hhx_${"0".repeat(64)}`]) {
    assertFailure(await prepare({ Authorization: authorization }), 401, "UNAUTHORIZED");
  }
  assert.equal((await prepare(bearer(token))).status, 200);
  await setToken(1, null);
  assertFailure(await prepare(bearer(token)), 401, "UNAUTHORIZED");
});

test("dashboard and unknown identities are rejected", async () => {
  await setPasswords();
  for (const userId of [1, 2]) {
    assertFailure(await prepare(cookie(await login(userId))), 403, "FORBIDDEN");
    assertFailure(await call(dashboard(userId), "POST", "/transactions/prepare"), 403, "FORBIDDEN");
  }
  assertFailure(await call(appAs(1, null), "POST", "/transactions/prepare"), 403, "FORBIDDEN");
});

test("every call returns a different ID, with or without a body", async () => {
  const headers = bearer(await issueToken(1));
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) => prepare(headers, i % 2 ? { body: i % 4 === 1 ? {} : "{not json" } : {})),
  );
  assert.ok(results.every(({ status }) => status === 200));
  assert.equal(new Set(results.map(({ json }) => json.data.transaction_id)).size, 50);
});

test("preparing only looks up the token and changes nothing", async () => {
  await register();
  assert.equal((await settle(newSettlement(2, 1, "5"))).status, 201);
  const before = [await rows(), await settlementRows()];
  const headers = bearer(await issueToken(1));
  const statements: string[] = [];
  const recording = { prepare: (sql: string) => { statements.push(sql); return DB.prepare(sql); } };
  assert.equal((await prepare(headers, { env: { DB: recording } })).status, 200);
  assert.deepEqual(statements, ["SELECT user_id FROM credentials WHERE shortcut_token_hash = ?"]);
  assert.deepEqual([await rows(), await settlementRows()], before);
});

test("prepare, register, and retry with the same values saves one transaction", async () => {
  const headers = bearer(await issueToken(2));
  const { data } = (await prepare(headers)).json;
  const body = { ...data, merchant: "Target", amount: "84.50", paid_by: 1 };
  const send = (changes = {}) => request("POST", "/transactions", { headers, body: { ...body, ...changes } });

  const first = await send();
  assert.equal(first.status, 201);
  const retry = await send();
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.json.data, first.json.data);
  assertFailure(await send({ amount: "85" }), 409, "TRANSACTION_CONFLICT");
  assert.deepEqual(await rows(), [{ ...data, user_id: 2, paid_by: 1, merchant: "Target", amount_cents: 8450 }]);
});

test("concurrent submissions of one prepared transaction save it once", async () => {
  const headers = bearer(await issueToken(1));
  const body = { ...(await prepare(headers)).json.data, merchant: "Target", amount: "10", paid_by: 1 };
  const results = await Promise.all(
    Array.from({ length: 10 }, () => request("POST", "/transactions", { headers, body })),
  );
  assert.deepEqual(results.map(({ status }) => status).sort(), [...Array(9).fill(200), 201]);
  assert.equal((await rows()).length, 1);
});
