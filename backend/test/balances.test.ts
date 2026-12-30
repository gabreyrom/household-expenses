import assert from "node:assert/strict";
import { test } from "node:test";
import productionApp from "../src/index.ts";
import {
  appAs, assertFailure, call, dashboard, DB, expectStatus, failingDb, getBalances,
  newBody, newSettlement, settle, spend,
} from "./helpers.ts";

// Every expected value in this file is a literal worked out by hand, in cents.

/** Checks both balances and the invariants that must hold for any data. */
async function expectBalances(gabriel: number, conner: number) {
  const data = await getBalances();
  const [one, two] = data.users;
  assert.deepEqual([one.user_id, two.user_id], [1, 2]);
  assert.deepEqual([one.balance_cents, two.balance_cents], [gabriel, conner]);
  assert.equal(one.balance_cents + two.balance_cents, 0);
  assert.equal(one.allocated_share_cents + two.allocated_share_cents, data.total_expenses_cents);
  assert.equal(one.settlements_sent_cents, two.settlements_received_cents);
  assert.equal(two.settlements_sent_cents, one.settlements_received_cents);
  assert.deepEqual(await getBalances(), data); // repeating the calculation changes nothing
  return data;
}

const pay = (from: number, to: number, amount: string, confirmed_overpayment_cents = 0) =>
  expectStatus(201, settle(newSettlement(from, to, amount, { confirmed_overpayment_cents })));

test("an empty household is settled", async () => {
  const { status, json, headers } = await call(dashboard(1), "GET", "/balances");
  assert.equal(status, 200);
  assert.equal(headers.get("Cache-Control"), "no-store");
  const user = {
    expenses_paid_cents: 0, allocated_share_cents: 0, settlements_sent_cents: 0,
    settlements_received_cents: 0, balance_cents: 0,
  };
  assert.deepEqual(json, {
    success: true,
    data: { total_expenses_cents: 0, equally_split_cents: 0, users: [{ user_id: 1, ...user }, { user_id: 2, ...user }], outstanding: null },
    message: "Balances calculated",
  });
});

test("the approved cumulative scenario matches at every step", async (t) => {
  const steps: [event: string, action: () => Promise<unknown>, gabriel: number, conner: number, total: number][] = [
    ["Initial state", async () => {}, 0, 0, 0],
    ["Gabriel spends 200", () => spend(1, "200"), 10000, -10000, 20000],
    ["Conner spends 100", () => spend(2, "100"), 5000, -5000, 30000],
    ["Conner pays Gabriel 30", () => pay(2, 1, "30"), 2000, -2000, 30000],
    ["Conner pays Gabriel 20", () => pay(2, 1, "20"), 0, 0, 30000],
    ["Conner pays Gabriel 15", () => pay(2, 1, "15", 1500), -1500, 1500, 30000],
    ["Gabriel spends 50", () => spend(1, "50"), 1000, -1000, 35000],
  ];
  for (const [event, action, gabriel, conner, total] of steps) {
    await action();
    const { total_expenses_cents, users } = await expectBalances(gabriel, conner);
    assert.equal(total_expenses_cents, total); // settlements never change spending
    t.diagnostic(`${event} | expected ${gabriel}/${conner} | actual ${users[0].balance_cents}/${users[1].balance_cents}`);
  }
});

test("the response explains the calculation", async () => {
  await spend(1, "200");
  await spend(2, "100");
  await pay(2, 1, "30");
  assert.deepEqual(await getBalances(), {
    total_expenses_cents: 30000,
    equally_split_cents: 30000,
    users: [
      { user_id: 1, expenses_paid_cents: 20000, allocated_share_cents: 15000, settlements_sent_cents: 0, settlements_received_cents: 3000, balance_cents: 2000 },
      { user_id: 2, expenses_paid_cents: 10000, allocated_share_cents: 15000, settlements_sent_cents: 3000, settlements_received_cents: 0, balance_cents: -2000 },
    ],
    outstanding: { from_user_id: 2, to_user_id: 1, amount_cents: 2000 },
  });
});

const independent: [name: string, setup: () => Promise<unknown>, gabriel: number, conner: number, shares: [number, number]][] = [
  ["Gabriel pays 100.01", () => spend(1, "100.01"), 5000, -5000, [5001, 5000]],
  ["Conner pays 100.01", () => spend(2, "100.01"), -5001, 5001, [5001, 5000]],
  ["Gabriel pays 100, then gets a 20 refund", async () => { await spend(1, "100"); await spend(1, "-20"); }, 4000, -4000, [4000, 4000]],
  ["Gabriel registers 100 paid by Conner", () => spend(2, "100", 1), -5000, 5000, [5000, 5000]],
  ["Gabriel refunded 1.01 with no spending", () => spend(1, "-1.01"), -50, 50, [-51, -50]],
  ["Conner refunded 1.01 with no spending", () => spend(2, "-1.01"), 51, -51, [-51, -50]],
  ["One cent paid by Gabriel", () => spend(1, "0.01"), 0, 0, [1, 0]],
  ["One cent paid by Conner", () => spend(2, "0.01"), -1, 1, [1, 0]],
  // Rounding each expense separately would give 3/0 instead.
  ["Three one-cent expenses round once, together", async () => { for (let i = 0; i < 3; i++) await spend(1, "0.01"); }, 1, -1, [2, 1]],
  ["Refund larger than spending", async () => { await spend(2, "10"); await spend(1, "-30"); }, -2000, 2000, [-1000, -1000]],
];
for (const [name, setup, gabriel, conner, shares] of independent) {
  test(`balance: ${name}`, async (t) => {
    await setup();
    const { users } = await expectBalances(gabriel, conner);
    assert.deepEqual(users.map((user: any) => user.allocated_share_cents), shares);
    t.diagnostic(`${name} | expected ${gabriel}/${conner} | actual ${users[0].balance_cents}/${users[1].balance_cents}`);
  });
}

test("corrections to payer and amount change the balance", async () => {
  const id = await spend(1, "100");
  await expectBalances(5000, -5000);
  await expectStatus(200, call(dashboard(1), "PATCH", `/transactions/${id}`, { paid_by: 2 }));
  assert.deepEqual((await expectBalances(-5000, 5000)).outstanding, { from_user_id: 1, to_user_id: 2, amount_cents: 5000 });
  await expectStatus(200, call(dashboard(2), "PATCH", `/transactions/${id}`, { amount: "60" }));
  await expectBalances(-3000, 3000);
});

test("deleted transactions and settlements never count, and return when restored", async () => {
  const id = await spend(1, "100");
  await spend(2, "40");
  const settlement = await pay(2, 1, "10");
  await expectBalances(2000, -2000);
  await expectStatus(200, call(dashboard(2), "DELETE", `/transactions/${id}`));
  assert.equal((await expectBalances(-3000, 3000)).total_expenses_cents, 4000);
  await expectStatus(200, call(dashboard(1), "DELETE", `/settlements/${settlement.settlement_id}`));
  await expectBalances(-2000, 2000);
  await expectStatus(200, call(dashboard(2), "POST", `/settlements/${settlement.settlement_id}/restore`));
  await expectBalances(-3000, 3000);
  await expectStatus(200, call(dashboard(1), "POST", `/transactions/${id}/restore`));
  await expectBalances(2000, -2000);
});

test("duplicate requests never change balances", async () => {
  const transaction = newBody({ amount: "100" });
  const settlement = newSettlement(2, 1, "20");
  for (let i = 0; i < 3; i++) {
    await expectStatus(i ? 200 : 201, call(dashboard(1), "POST", "/transactions", transaction));
    await expectStatus(i ? 200 : 201, settle(settlement));
    await expectBalances(3000, -3000);
  }
});

test("balances cover all history, not one page", async () => {
  await DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
     INSERT INTO transactions SELECT 'id' || i, '2000-01-01T00:00:00.000Z', 2, 1, 'Shop', 200, NULL, NULL, 50 FROM n`,
  ).run();
  await expectBalances(150000, -150000);
});

test("the largest safe amount is exact, and larger totals are refused", async (t) => {
  t.mock.method(console, "error", () => {});
  await spend(1, "90071992547409.91");
  await expectBalances(4503599627370495, -4503599627370495);
  await pay(2, 1, "45035996273704.95");
  await expectBalances(0, 0);
  const extra = await spend(1, "90071992547409.91");
  assertFailure(await call(dashboard(1), "GET", "/balances"), 500, "INTERNAL_ERROR");
  await expectStatus(200, call(dashboard(1), "DELETE", `/transactions/${extra}`));
  await expectBalances(0, 0);

  // Beyond 64 bits, where SQLite itself reports an overflow.
  await DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
     INSERT INTO transactions SELECT 'id' || i, 't', 1, 1, 'Shop', 9007199254740991, NULL, NULL, 50 FROM n`,
  ).run();
  assertFailure(await call(dashboard(1), "GET", "/balances"), 500, "INTERNAL_ERROR");
});

test("balances stay consistent while data changes", async () => {
  await spend(1, "100");
  const [reads] = await Promise.all([
    Promise.all(Array.from({ length: 20 }, () => getBalances())),
    ...Array.from({ length: 10 }, (_, i) => spend(1 + (i % 2), `${i + 1}.01`)),
    settle(newSettlement(2, 1, "5")),
  ]);
  for (const { users, total_expenses_cents: total } of reads) {
    assert.equal(users[0].balance_cents + users[1].balance_cents, 0);
    assert.equal(users[0].expenses_paid_cents + users[1].expenses_paid_cents, total);
  }
  // Gabriel paid 100 + 1.01+3.01+5.01+7.01+9.01 = 125.05; Conner 2.01+...+10.01 = 30.05.
  // Total 155.10, shares 77.55, and Gabriel received 5.00.
  await expectBalances(4250, -4250);
});

test("GET /balances requires the dashboard and hides database errors", async (t) => {
  assertFailure(await call(productionApp, "GET", "/balances"), 401, "UNAUTHORIZED");
  assertFailure(await call(appAs(1, "shortcut"), "GET", "/balances"), 403, "FORBIDDEN");
  assertFailure(await call(appAs(1, null), "GET", "/balances"), 403, "FORBIDDEN");
  t.mock.method(console, "error", () => {});
  const lost = failingDb(new Error("D1_ERROR: Network connection lost."));
  assertFailure(await call(dashboard(1), "GET", "/balances", undefined, lost), 503, "DATABASE_UNAVAILABLE");
  const broken = failingDb(new Error("secret detail"));
  assertFailure(await call(dashboard(1), "GET", "/balances", undefined, broken), 500, "INTERNAL_ERROR");
});

// --- Household configuration (safeguard B) ---

test("an invalid household blocks every financial operation without changes", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const id = "550e8400-e29b-41d4-a716-446655440000";
  const deletedId = "650e8400-e29b-41d4-a716-446655440000";
  const changeUsers = (...sql: string[]) => DB.batch(sql.map((statement) => DB.prepare(statement)));
  const snapshot = async () => (await DB.batch([
    DB.prepare("SELECT * FROM settlements"), DB.prepare("SELECT * FROM transactions"),
  ])).map(({ results }) => results);
  const invalid: [name: string, before: string[], after: string[]][] = [
    ["unexpected third user", ["INSERT INTO users VALUES (3, 'extra')"], []],
    ["wrong second user", ["INSERT INTO users VALUES (3, 'extra')", "DELETE FROM users WHERE user_id = 2"],
      ["INSERT INTO users VALUES (2, 'test-user-2')"]],
    ["one missing user", ["DELETE FROM users WHERE user_id = 2"], ["INSERT INTO users VALUES (2, 'test-user-2')"]],
    ["no users", ["DELETE FROM users"], ["INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')"]],
  ];
  for (const [name, before, after] of invalid) {
    await changeUsers(...before);
    if (before[0]!.startsWith("INSERT")) { // foreign keys allow a stored settlement in these cases
      await DB.prepare(
        `INSERT INTO settlements VALUES
           (?, 't', 1, 3, 500, 'cash', 1, 't', NULL, NULL), (?, 't', 1, 3, 500, 'cash', 1, 't', 't', 1)`,
      ).bind(id, deletedId).run();
    }
    const stored = await snapshot();
    for (const [method, path, body] of [
      ["GET", "/balances"], ["POST", "/settlements", newSettlement(2, 1, "5")],
      ["POST", "/settlements", newSettlement(2, 1, "5", { confirmed_overpayment_cents: 500 })],
      ["DELETE", `/settlements/${id}`], ["POST", `/settlements/${deletedId}/restore`],
    ] as const) {
      const result = await call(dashboard(1), method, path, body);
      assertFailure(result, 500, "INVALID_HOUSEHOLD_CONFIGURATION");
      assert.doesNotMatch(JSON.stringify(result.json), /users table|SELECT|user ID/, name);
      assert.deepEqual(await snapshot(), stored, `${name}: ${method} ${path}`);
    }
    await changeUsers("DELETE FROM settlements", "DELETE FROM users WHERE user_id = 3", ...after);
  }
  assert.ok(log.mock.callCount() > 0);
  await expectBalances(0, 0); // valid again
});
