import assert from "node:assert/strict";
import { test } from "node:test";
import { sharesOf } from "../src/split.ts";
import {
  appAs, assertFailure, call, dashboard, DB, expectStatus, failingDb, getBalances, newBody, newSettlement, post,
  register, send, settle, spend,
} from "./helpers.ts";

const PERCENTAGES = Array.from({ length: 21 }, (_, i) => i * 5);
const setSplit = (id: string, user_1_percent: unknown, app = dashboard(1), db = DB) =>
  call(app, "PUT", `/transactions/${id}/split`, { user_1_percent }, db);
const splitOf = (id: string) =>
  DB.prepare("SELECT user_1_percent FROM transactions WHERE transaction_id = ?").bind(id).first<number>("user_1_percent");
const balance = async () => (await getBalances()).users[0].balance_cents;
const allocated = async () => (await getBalances()).users.map((user: any) => user.allocated_share_cents);

test("shares always add up, round toward zero for user 2, and mirror for refunds", () => {
  for (const percent of PERCENTAGES) {
    for (const cents of [1, 2, 3, 99, 101, 8450, 10001, 33333, Number.MAX_SAFE_INTEGER]) {
      // Independent arithmetic: exact integers of any size, whose division truncates.
      const second = Number(BigInt(cents) * BigInt(100 - percent) / 100n);
      assert.deepEqual(sharesOf(cents, percent), [cents - second, second], `${cents} at ${percent}`);
      assert.deepEqual(sharesOf(-cents, percent), [-(cents - second) || 0, -second || 0], `-${cents} at ${percent}`);
    }
  }
  assert.deepEqual(sharesOf(8450, 70), [5915, 2535]);
  assert.deepEqual(sharesOf(10001, 50), [5001, 5000]);
  assert.deepEqual(sharesOf(-101, 50), [-51, -50]);
  assert.deepEqual(sharesOf(8450, 100), [8450, 0]);
  assert.deepEqual(sharesOf(8450, 0), [0, 8450]);
});

test("the balance follows every percentage, for both payers, odd cents and refunds", async () => {
  for (const [payer, cents] of [[1, 10001], [2, 10001], [1, -3333], [2, -3333], [1, 1], [2, Number.MAX_SAFE_INTEGER]] as const) {
    const amount = `${cents < 0 ? "-" : ""}${BigInt(Math.abs(cents)) / 100n}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
    const id = await spend(payer, amount);
    for (const percent of PERCENTAGES) {
      const { user_1_percent, amount_cents } = await expectStatus(200, setSplit(id, percent));
      assert.deepEqual([user_1_percent, amount_cents], [percent, cents]);
      const shares = sharesOf(cents, percent);
      const { users, total_expenses_cents } = await getBalances();
      assert.equal(total_expenses_cents, cents); // spending never depends on the split
      assert.deepEqual(users.map((user: any) => user.allocated_share_cents), shares);
      assert.equal(users[0].balance_cents, payer === 1 ? shares[1] : -shares[0] || 0);
      assert.equal(users[0].balance_cents + users[1].balance_cents, 0);
    }
    await send(dashboard(1), "delete", id);
  }
});

test("new expenses and refunds are 50/50, and nobody can choose otherwise when registering", async () => {
  for (const source of ["dashboard", "shortcut"] as const) {
    for (const amount of ["84.50", "-20.01"]) {
      const { transaction_id } = await register(1, { amount });
      assert.equal(await splitOf(transaction_id), 50);
    }
    assertFailure(await post(appAs(1, source), newBody({ user_1_percent: 70 })), 400, "UNEXPECTED_FIELD");
  }
});

test("50/50 transactions are still divided together, so odd cents do not accumulate", async () => {
  for (let i = 0; i < 3; i++) await spend(1, "0.01");
  assert.deepEqual(await allocated(), [2, 1]); // as before splits existed; one by one it would be [3, 0]
  const custom = await spend(1, "0.03");
  await setSplit(custom, 65); // 35% of 3 cents is 1.05
  assert.deepEqual(await allocated(), [4, 2]);
  await setSplit(custom, 50);
  assert.deepEqual(await allocated(), [3, 3]); // 6 cents, exactly as if it had never changed
});

test("either person can change any split, whoever registered or paid", async () => {
  const id = await spend(1, "100");
  for (const [user, percent, expected] of [[2, 70, 3000], [1, 0, 10000], [2, 100, 0]] as const) {
    const data = await expectStatus(200, setSplit(id.toUpperCase(), percent, dashboard(user)));
    assert.deepEqual([data.transaction_id, data.user_id, data.paid_by], [id, 1, 1]);
    assert.equal(await balance(), expected);
  }
});

test("other edits keep the percentages, and shares follow the amount and the payer", async () => {
  const id = await spend(1, "100");
  await setSplit(id, 70);
  const edit = (body: object) => expectStatus(200, call(dashboard(2), "PATCH", `/transactions/${id}`, body));
  for (const [body, expected] of [
    [{ merchant: "CVS" }, 3000], [{ date_timestamp: "2020-01-01T00:00:00Z" }, 3000],
    [{ amount: "200.01" }, 6000], // 30% of 200.01 is 60.003
    [{ paid_by: 2 }, -14001], // user 1 still has 70%, now owed to user 2
    [{ amount: "-10" }, 700], [{ paid_by: 1 }, -300],
  ] as const) {
    assert.equal((await edit(body)).user_1_percent, 70);
    assert.equal(await balance(), expected, JSON.stringify(body));
  }
});

test("a split change after a settlement reopens the balance, and settlements are untouched", async () => {
  const id = await spend(1, "100");
  await expectStatus(201, settle(newSettlement(2, 1, "50")));
  assert.equal((await getBalances()).outstanding, null);
  await setSplit(id, 70);
  assert.deepEqual((await getBalances()).outstanding, { from_user_id: 1, to_user_id: 2, amount_cents: 2000 });
  await setSplit(id, 20);
  assert.deepEqual((await getBalances()).outstanding, { from_user_id: 2, to_user_id: 1, amount_cents: 3000 });
  // The overpayment check uses the same balance.
  const refused = await settle(newSettlement(2, 1, "30.01"));
  assert.deepEqual(refused.json.error.details, { owed_cents: 3000, overpayment_cents: 1 });
  await expectStatus(201, settle(newSettlement(2, 1, "30")));
  assert.equal((await getBalances()).outstanding, null);

  const settlement = newSettlement(1, 2, "5", { confirmed_overpayment_cents: 500 });
  await expectStatus(201, settle(settlement));
  assertFailure(await setSplit(settlement.settlement_id, 70), 404, "TRANSACTION_NOT_FOUND");
  assertFailure(await call(dashboard(1), "PUT", `/settlements/${settlement.settlement_id}/split`, {}), 404, "NOT_FOUND");
});

test("a split survives deletion and restoration, and cannot change in between", async () => {
  const id = await spend(1, "100");
  await setSplit(id, 85);
  await send(dashboard(2), "delete", id);
  assert.equal(await balance(), 0);
  assertFailure(await setSplit(id, 10), 409, "TRANSACTION_DELETED");
  const { transactions } = await expectStatus(200, call(dashboard(1), "GET", "/transactions?status=deleted"));
  assert.equal(transactions[0].user_1_percent, 85);
  await send(dashboard(2), "restore", id);
  assert.equal(await splitOf(id), 85);
  assert.equal(await balance(), 1500);
});

test("a registration retry still succeeds and never resets the split", async () => {
  const body = await register();
  await setSplit(body.transaction_id, 70);
  assert.equal((await post(appAs(1), body)).status, 200);
  assert.equal(await splitOf(body.transaction_id), 70);
});

test("invalid splits change nothing", async () => {
  const id = await spend(1, "100");
  for (const value of [-5, 105, 1, 52, 50.5, "70", null, true, undefined]) {
    assertFailure(await setSplit(id, value), 400, "INVALID_SPLIT");
  }
  const put = (body: unknown) => call(dashboard(1), "PUT", `/transactions/${id}/split`, body);
  assertFailure(await put({ user_1_percent: 70, amount: "1" }), 400, "UNEXPECTED_FIELD");
  assertFailure(await put([]), 400, "INVALID_REQUEST");
  assertFailure(await put(undefined), 400, "INVALID_JSON");
  assertFailure(await setSplit("bad-id", 70), 400, "INVALID_TRANSACTION_ID");
  assertFailure(await setSplit(crypto.randomUUID(), 70), 404, "TRANSACTION_NOT_FOUND");
  assertFailure(await setSplit(id, 70, appAs(1, "shortcut")), 403, "FORBIDDEN");
  assert.equal(await splitOf(id), 50);
});

test("concurrent split changes and edits are all kept, ending on one valid split", async () => {
  const id = await spend(1, "100");
  const results = await Promise.all([
    ...PERCENTAGES.map((percent, i) => setSplit(id, percent, dashboard((i % 2) + 1))),
    call(dashboard(2), "PATCH", `/transactions/${id}`, { amount: "200" }),
    call(dashboard(1), "PATCH", `/transactions/${id}`, { paid_by: 2 }),
  ]);
  assert.ok(results.every(({ status }) => status === 200));
  const percent = (await splitOf(id))!;
  assert.ok(PERCENTAGES.includes(percent));
  assert.equal(await balance(), -200 * percent);
});

test("a database failure is hidden", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken = failingDb(new Error("secret detail"));
  assertFailure(await setSplit(crypto.randomUUID(), 70, dashboard(1), broken), 500, "INTERNAL_ERROR");
});
