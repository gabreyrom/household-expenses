import assert from "node:assert/strict";
import { test } from "node:test";
import productionApp from "../src/index.ts";
import {
  appAs, assertFailure, call, dashboard, DB, deletionState, failingDb, post, register, rows, send,
} from "./helpers.ts";

const edit = (id: string, body: unknown, app = dashboard(1), db = DB) =>
  call(app, "PATCH", `/transactions/${id}`, body, db);

test("each field can be edited alone, keeping everything else", async () => {
  const { transaction_id: id } = await register(1);
  let expected: any = {
    transaction_id: id, date_timestamp: "2026-12-23T22:30:00.000Z", user_id: 1, paid_by: 1,
    merchant: "Target", amount_cents: 8450, user_1_percent: 50, deleted_at: null, deleted_by: null,
  };
  for (const [body, stored] of [
    [{ merchant: "  Trader Joe's " }, { merchant: "Trader Joe's" }],
    [{ amount: "-091.2" }, { amount_cents: -9120 }],
    [{ date_timestamp: "2020-01-01T00:00:00Z" }, { date_timestamp: "2020-01-01T00:00:00.000Z" }],
    [{ paid_by: 2 }, { paid_by: 2 }],
    [{ merchant: "A", amount: "1", paid_by: 1 }, { merchant: "A", amount_cents: 100, paid_by: 1 }],
  ] as const) {
    expected = { ...expected, ...stored };
    const { status, json } = await edit(id.toUpperCase(), body, dashboard(2));
    assert.equal(status, 200);
    assert.deepEqual(json, { success: true, data: expected, message: "Transaction updated" });
  }
  const { deleted_at, deleted_by, user_1_percent, ...row } = expected;
  assert.deepEqual(await rows(), [row]);
});

test("invalid edits change nothing", async () => {
  const { transaction_id: id } = await register();
  const before = await rows();
  for (const [body, code] of [
    [{}, "EMPTY_UPDATE"], [[], "INVALID_REQUEST"], [null, "INVALID_REQUEST"],
    [{ merchant: "" }, "INVALID_MERCHANT"], [{ merchant: null }, "INVALID_MERCHANT"],
    [{ amount: "0" }, "INVALID_AMOUNT"], [{ amount: 5 }, "INVALID_AMOUNT"], [{ amount: "1.234" }, "INVALID_AMOUNT"],
    [{ date_timestamp: "2999-01-01T00:00:00Z" }, "INVALID_DATE_TIMESTAMP"],
    [{ paid_by: 999 }, "INVALID_PAID_BY"], [{ paid_by: "2" }, "INVALID_PAID_BY"], [{ paid_by: null }, "INVALID_PAID_BY"],
    [{ merchant: "OK", amount: "bad" }, "INVALID_AMOUNT"],
    [{ transaction_id: id }, "UNEXPECTED_FIELD"], [{ merchant: "OK", user_id: 2 }, "UNEXPECTED_FIELD"],
    [{ deleted_at: null }, "UNEXPECTED_FIELD"], [{ deleted_by: 1 }, "UNEXPECTED_FIELD"],
    [{ amount_cents: 1 }, "UNEXPECTED_FIELD"], [{ user_1_percent: 70 }, "UNEXPECTED_FIELD"],
  ] as const) {
    assertFailure(await edit(id, body), 400, code);
  }
  const malformed = await dashboard(1).request(`/transactions/${id}`, { method: "PATCH", body: "{" }, { DB });
  assert.equal(((await malformed.json()) as any).error.code, "INVALID_JSON");
  assertFailure(await edit("bad-id", { merchant: "A" }), 400, "INVALID_TRANSACTION_ID");
  assertFailure(await edit(crypto.randomUUID(), { merchant: "A" }), 404, "TRANSACTION_NOT_FOUND");
  assert.deepEqual(await rows(), before);
});

test("SQL in an edit is stored as plain text", async () => {
  const { transaction_id: id } = await register();
  const merchant = "x', amount_cents = 0; DROP TABLE transactions; --";
  assert.equal((await edit(id, { merchant })).json.data.merchant, merchant);
  assert.equal((await rows())[0]?.amount_cents, 8450);
});

test("a deleted transaction can be edited only after restoration", async () => {
  const { transaction_id: id } = await register();
  await send(dashboard(1), "delete", id);
  const before = [await rows(), await deletionState(id)];
  assertFailure(await edit(id, { merchant: "New" }), 409, "TRANSACTION_DELETED");
  assert.deepEqual([await rows(), await deletionState(id)], before);
  await send(dashboard(1), "restore", id);
  assert.equal((await edit(id, { merchant: "New" })).status, 200);
});

test("registration retries never overwrite an edit", async () => {
  const body = await register();
  const id = body.transaction_id;
  for (const change of [{ merchant: "New" }, { amount: "1" }, { paid_by: 2 }]) {
    await edit(id, change);
    const edited = await rows();
    assertFailure(await post(appAs(1), body), 409, "TRANSACTION_CONFLICT");
    assert.deepEqual(await rows(), edited);
    await edit(id, { merchant: body.merchant, amount: body.amount, paid_by: 1 });
    assert.equal((await post(appAs(1), body)).status, 200); // edited back to the original
  }
  await edit(id, { merchant: "New" });
  await send(dashboard(1), "delete", id);
  assertFailure(await post(appAs(1), body), 409, "TRANSACTION_CONFLICT");
});

test("concurrent edits of different fields are all kept", async () => {
  const { transaction_id: id } = await register();
  const results = await Promise.all([
    edit(id, { merchant: "New" }), edit(id, { amount: "5" }), edit(id, { paid_by: 2 }, dashboard(2)),
  ]);
  assert.ok(results.every(({ status }) => status === 200));
  const [row] = await rows();
  assert.deepEqual([row?.merchant, row?.amount_cents, row?.paid_by], ["New", 500, 2]);
});

test("concurrent edits of one field leave one complete edit", async () => {
  const { transaction_id: id } = await register();
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    edit(id, { merchant: `Shop ${i + 1}`, amount: `${i + 1}` })));
  const [row] = await rows();
  assert.equal(row?.merchant, `Shop ${Number(row?.amount_cents) / 100}`);
});

test("edits racing a deletion never change a deleted row afterwards", async () => {
  const { transaction_id: id } = await register();
  const [deletion, ...edits] = await Promise.all([
    send(dashboard(1), "delete", id),
    ...Array.from({ length: 10 }, (_, i) => edit(id, { amount: `${i + 1}` })),
  ]);
  assert.equal(deletion.status, 200);
  for (const result of edits) {
    if (result.status !== 200) assertFailure(result, 409, "TRANSACTION_DELETED");
  }
  assert.equal((await deletionState(id))?.deleted_by, 1);
});

test("PATCH requires the dashboard", async () => {
  const { transaction_id: id } = await register();
  const before = await rows();
  assertFailure(await edit(id, { amount: "1" }, productionApp), 401, "UNAUTHORIZED");
  assertFailure(await edit(id, { amount: "1" }, appAs(1, "shortcut")), 403, "FORBIDDEN");
  assertFailure(await edit(id, { amount: "1" }, appAs(1, null)), 403, "FORBIDDEN");
  assert.deepEqual(await rows(), before);
});

test("PATCH hides database errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const id = crypto.randomUUID();
  const lost = failingDb(new Error("D1_ERROR: Network connection lost."));
  assertFailure(await edit(id, { amount: "1" }, dashboard(1), lost), 503, "DATABASE_UNAVAILABLE");
  const broken = failingDb(new Error("secret detail"));
  const result = await edit(id, { amount: "1" }, dashboard(1), broken);
  assertFailure(result, 500, "INTERNAL_ERROR");
  assert.doesNotMatch(JSON.stringify(result.json), /secret/);
});
