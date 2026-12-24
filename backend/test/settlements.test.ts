import assert from "node:assert/strict";
import { test } from "node:test";
import productionApp from "../src/index.ts";
import {
  appAs, assertFailure, assertWarning, call, dashboard, DB, expectStatus, failingDb, getBalances,
  newSettlement, settle, settlementRows, spend,
} from "./helpers.ts";

const balance = async () => (await getBalances()).users[0].balance_cents;
const remove = (id: string, user = 1) => call(dashboard(user), "DELETE", `/settlements/${id}`);
const restore = (id: string, user = 1) => call(dashboard(user), "POST", `/settlements/${id}/restore`);

// --- Registration ---

test("201 stores and returns the normalized settlement", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "030.5", { payment_method: "bank_transfer" });
  const start = new Date().toISOString();
  const { status, json } = await settle({ ...body, settlement_id: body.settlement_id.toUpperCase() }, dashboard(2));
  assert.equal(status, 201);
  const { created_at, ...data } = json.data;
  assert.deepEqual(data, {
    settlement_id: body.settlement_id, date_timestamp: "2026-12-24T18:00:00.000Z", from_user_id: 2,
    to_user_id: 1, amount_cents: 3050, payment_method: "bank_transfer", created_by: 2,
  });
  assert.equal(json.message, "Settlement registered successfully");
  assert.ok(created_at >= start && created_at <= new Date().toISOString());
  assert.deepEqual(await settlementRows(), [{ ...json.data, deleted_at: null, deleted_by: null }]);
});

test("either user can register a payment in either direction", async () => {
  await spend(1, "100");
  assert.equal((await expectStatus(201, settle(newSettlement(2, 1, "10"), dashboard(1)))).created_by, 1);
  assert.equal((await expectStatus(201, settle(newSettlement(2, 1, "11"), dashboard(2)))).created_by, 2);
  await spend(2, "200");
  await expectStatus(201, settle(newSettlement(1, 2, "12"), dashboard(1)));
  await expectStatus(201, settle(newSettlement(1, 2, "13"), dashboard(2)));
});

test("invalid settlements are rejected and nothing is stored", async () => {
  for (const [changes, code] of [
    [{ settlement_id: "x" }, "INVALID_SETTLEMENT_ID"],
    [{ date_timestamp: "2026-12-24" }, "INVALID_DATE_TIMESTAMP"], [{ date_timestamp: "2999-01-01T00:00:00Z" }, "INVALID_DATE_TIMESTAMP"],
    [{ from_user_id: 3 }, "INVALID_FROM_USER_ID"], [{ from_user_id: "2" }, "INVALID_FROM_USER_ID"], [{ from_user_id: undefined }, "INVALID_FROM_USER_ID"],
    [{ to_user_id: 0 }, "INVALID_TO_USER_ID"], [{ to_user_id: null }, "INVALID_TO_USER_ID"],
    [{ to_user_id: 2 }, "SAME_USER"],
    ...["0", "0.00", "-5", "1.234", "", 5, "1e3", "90071992547409.92"].map((amount) => [{ amount }, "INVALID_AMOUNT"] as const),
    [{ payment_method: "check" }, "INVALID_PAYMENT_METHOD"], [{ payment_method: "Cash" }, "INVALID_PAYMENT_METHOD"], [{ payment_method: undefined }, "INVALID_PAYMENT_METHOD"],
    [{ confirmed_overpayment_cents: "5" }, "INVALID_CONFIRMED_OVERPAYMENT"], [{ confirmed_overpayment_cents: -1 }, "INVALID_CONFIRMED_OVERPAYMENT"],
    [{ confirmed_overpayment_cents: true }, "INVALID_CONFIRMED_OVERPAYMENT"], [{ confirmed_overpayment_cents: 1.5 }, "INVALID_CONFIRMED_OVERPAYMENT"],
    [{ confirmed_duplicate_ids: "x" }, "INVALID_CONFIRMED_DUPLICATES"], [{ confirmed_duplicate_ids: ["x"] }, "INVALID_CONFIRMED_DUPLICATES"],
    [{ confirmed_duplicate_ids: true }, "INVALID_CONFIRMED_DUPLICATES"],
    [{ created_by: 2 }, "UNEXPECTED_FIELD"], [{ created_at: "2026-01-01T00:00:00Z" }, "UNEXPECTED_FIELD"], [{ amount_cents: 5 }, "UNEXPECTED_FIELD"],
  ] as const) {
    assertFailure(await settle(newSettlement(2, 1, "5", changes)), 400, code);
  }
  assertFailure(await settle([]), 400, "INVALID_REQUEST");
  assert.deepEqual(await settlementRows(), []);
});

// --- UUID idempotency ---

test("identical retries return 200 with the original record and no new warning", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "50");
  const first = await expectStatus(201, settle(body));
  // The debt is now zero, so this would be an overpayment if it were a new payment.
  const { status, json } = await settle({ ...body, amount: "050.00" });
  assert.equal(status, 200);
  assert.deepEqual(json, { success: true, data: first, message: "Settlement already registered" });
  assert.equal((await settlementRows()).length, 1);
});

test("a reused UUID with any difference is a conflict", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "10");
  await expectStatus(201, settle(body));
  const stored = await settlementRows();
  for (const change of [
    { amount: "11" }, { payment_method: "zelle" }, { date_timestamp: "2026-12-24T18:00:01Z" },
    { from_user_id: 1, to_user_id: 2 },
  ]) assertFailure(await settle({ ...body, ...change }), 409, "SETTLEMENT_CONFLICT");
  assertFailure(await settle(body, dashboard(2)), 409, "SETTLEMENT_CONFLICT");
  assert.deepEqual(await settlementRows(), stored);
});

test("retries of a deleted settlement never restore it", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "10");
  await expectStatus(201, settle(body));
  await expectStatus(200, remove(body.settlement_id));
  const stored = await settlementRows();
  assertFailure(await settle(body), 409, "SETTLEMENT_DELETED");
  assertFailure(await settle({ ...body, amount: "9" }), 409, "SETTLEMENT_CONFLICT");
  assert.deepEqual(await settlementRows(), stored);
  await restore(body.settlement_id);
  await expectStatus(200, settle(body));
});

test("concurrent copies of one request save once", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "50");
  const results = await Promise.all(Array.from({ length: 20 }, () => settle(body)));
  assert.equal(results.filter(({ status }) => status === 201).length, 1);
  assert.equal(results.filter(({ status }) => status === 200).length, 19);
  assert.equal(await balance(), 0);
});

// --- Overpayments ---

test("partial payments and exact payoff need no confirmation", async () => {
  await spend(1, "100");
  for (const [amount, remaining] of [["20", 3000], ["10.50", 1950], ["19.50", 0]] as const) {
    await expectStatus(201, settle(newSettlement(2, 1, amount)));
    assert.equal(await balance(), remaining);
  }
});

test("an overpayment is saved only after confirming its amount", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "65");
  const details = assertWarning(await settle(body), "OVERPAYMENT_CONFIRMATION_REQUIRED");
  assert.deepEqual(details, { owed_cents: 5000, overpayment_cents: 1500 });
  assertWarning(await settle({ ...body, confirmed_overpayment_cents: 1499 }), "OVERPAYMENT_CONFIRMATION_REQUIRED");
  assert.deepEqual(await settlementRows(), []);
  const confirmed = { ...body, confirmed_overpayment_cents: 1500 };
  await expectStatus(201, settle(confirmed));
  assert.equal(await balance(), -1500);
  await expectStatus(200, settle(confirmed));
  await expectStatus(200, settle(body)); // the confirmation is not part of the record
  assert.equal((await settlementRows()).length, 1);
});

test("paying when nothing is owed, or in the wrong direction, is all overpayment", async () => {
  const nothing = await settle(newSettlement(1, 2, "5"));
  assert.deepEqual(assertWarning(nothing, "OVERPAYMENT_CONFIRMATION_REQUIRED"), { owed_cents: 0, overpayment_cents: 500 });
  await spend(1, "100");
  const wrongWay = await settle(newSettlement(1, 2, "5"));
  assert.deepEqual(assertWarning(wrongWay, "OVERPAYMENT_CONFIRMATION_REQUIRED"), { owed_cents: 0, overpayment_cents: 500 });
});

test("a balance change after the warning is checked again", async () => {
  await spend(1, "100");
  const body = newSettlement(2, 1, "60", { confirmed_overpayment_cents: 1000 });
  await spend(2, "20"); // the debt falls from 50 to 40
  const details = assertWarning(await settle(body), "OVERPAYMENT_CONFIRMATION_REQUIRED");
  assert.deepEqual(details, { owed_cents: 4000, overpayment_cents: 2000 });
  await spend(1, "30"); // the debt rises to 55, so the excess is now below the confirmed 10
  await expectStatus(201, settle(body));
  assert.equal(await balance(), -500);
});

test("concurrent payments cannot jointly overpay", async () => {
  await spend(1, "200"); // Conner owes 100; any two of these payments exceed it
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => settle(newSettlement(2, 1, `60.${i + 10}`), dashboard(1 + (i % 2)))),
  );
  assert.equal(results.filter(({ status }) => status === 201).length, 1);
  for (const result of results) {
    if (result.status !== 201) assertWarning(result, "OVERPAYMENT_CONFIRMATION_REQUIRED");
  }
  assert.equal((await settlementRows()).length, 1);
  assert.ok((await balance()) > 0);
});

// --- Potential duplicates (safeguard A) ---

test("two people registering the same payment triggers a warning", async () => {
  await spend(1, "200");
  const first = await expectStatus(201, settle(newSettlement(2, 1, "30"), dashboard(1)));
  // Registered by the other person, with a different and much older payment time.
  const second = newSettlement(2, 1, "30", { date_timestamp: "2020-01-01T00:00:00Z" });
  const details = assertWarning(await settle(second, dashboard(2)), "POTENTIAL_DUPLICATE_SETTLEMENT");
  assert.deepEqual(details, {
    matching_settlements: [{
      settlement_id: first.settlement_id, date_timestamp: first.date_timestamp, created_by: 1, created_at: first.created_at,
    }],
    overpayment: null,
  });
  assert.equal((await settlementRows()).length, 1);
  assert.equal(await balance(), 7000);
});

test("a legitimate repeated payment is saved after confirmation, with the same UUID", async () => {
  await spend(1, "200");
  const first = await expectStatus(201, settle(newSettlement(2, 1, "30")));
  const body = newSettlement(2, 1, "30");
  assertWarning(await settle(body), "POTENTIAL_DUPLICATE_SETTLEMENT");
  const confirmed = { ...body, confirmed_duplicate_ids: [first.settlement_id.toUpperCase()] };
  await expectStatus(201, settle(confirmed));
  assert.equal(await balance(), 4000);
  await expectStatus(200, settle(confirmed)); // retries need no further confirmation
  await expectStatus(200, settle(body));
  assert.equal((await settlementRows()).length, 2);
});

test("a new match after the warning needs another confirmation", async () => {
  await spend(1, "400");
  const a = await expectStatus(201, settle(newSettlement(2, 1, "30")));
  const b = await expectStatus(201, settle(newSettlement(2, 1, "30", { confirmed_duplicate_ids: [a.settlement_id] })));
  const body = newSettlement(2, 1, "30", { confirmed_duplicate_ids: [a.settlement_id] });
  const details = assertWarning(await settle(body), "POTENTIAL_DUPLICATE_SETTLEMENT");
  assert.deepEqual(details.matching_settlements.map((m: any) => m.settlement_id).sort(), [a.settlement_id, b.settlement_id].sort());
  assertWarning(await settle({ ...body, confirmed_duplicate_ids: [crypto.randomUUID()] }), "POTENTIAL_DUPLICATE_SETTLEMENT");
  await expectStatus(201, settle({ ...body, confirmed_duplicate_ids: [a.settlement_id, b.settlement_id] }));
});

test("a different method, amount or direction is not a duplicate", async () => {
  await spend(1, "200");
  await expectStatus(201, settle(newSettlement(2, 1, "30")));
  await expectStatus(201, settle(newSettlement(2, 1, "30", { payment_method: "zelle" })));
  await expectStatus(201, settle(newSettlement(2, 1, "30.01")));
  await expectStatus(201, settle(newSettlement(1, 2, "30", { confirmed_overpayment_cents: 3000 })));
});

test("the window is five minutes of registration time, inclusive", async (t) => {
  await spend(1, "200");
  const now = Date.parse("2026-12-25T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const first = await expectStatus(201, settle(newSettlement(2, 1, "30")));
  assert.equal(first.created_at, "2026-12-25T12:00:00.000Z");
  t.mock.timers.setTime(now + 5 * 60 * 1000);
  assertWarning(await settle(newSettlement(2, 1, "30")), "POTENTIAL_DUPLICATE_SETTLEMENT");
  t.mock.timers.setTime(now + 5 * 60 * 1000 + 1);
  // The payment times are equal, but only the registration time matters.
  await expectStatus(201, settle(newSettlement(2, 1, "30")));
});

test("deleted settlements are not duplicates, but restored ones are", async () => {
  await spend(1, "200");
  const first = await expectStatus(201, settle(newSettlement(2, 1, "30")));
  await remove(first.settlement_id);
  const second = await expectStatus(201, settle(newSettlement(2, 1, "30")));
  await restore(first.settlement_id);
  const details = assertWarning(await settle(newSettlement(2, 1, "30")), "POTENTIAL_DUPLICATE_SETTLEMENT");
  assert.deepEqual(
    details.matching_settlements.map((m: any) => m.settlement_id).sort(),
    [first.settlement_id, second.settlement_id].sort(),
  );
});

test("concurrent duplicates save once", async () => {
  await spend(1, "2000"); // enough debt that overpayment is not involved
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => settle(newSettlement(2, 1, "30"), dashboard(1 + (i % 2)))),
  );
  assert.equal(results.filter(({ status }) => status === 201).length, 1);
  for (const result of results) {
    if (result.status !== 201) assertWarning(result, "POTENTIAL_DUPLICATE_SETTLEMENT");
  }
  assert.equal(await balance(), 97000);

  // Two people confirming against the same match: the second must confirm again.
  const [{ settlement_id }] = await settlementRows();
  const confirmed = await Promise.all(Array.from({ length: 10 }, () =>
    settle(newSettlement(2, 1, "30", { confirmed_duplicate_ids: [settlement_id] }))));
  assert.equal(confirmed.filter(({ status }) => status === 201).length, 1);
  assert.equal(await balance(), 94000);
});

test("duplicate and overpayment confirmations are independent", async () => {
  await spend(1, "100");
  const first = await expectStatus(201, settle(newSettlement(2, 1, "40"))); // 10 still owed
  const body = newSettlement(2, 1, "40");
  const overpayment = { owed_cents: 1000, overpayment_cents: 3000 };
  const ids = { confirmed_duplicate_ids: [first.settlement_id] };
  const cents = { confirmed_overpayment_cents: 3000 };

  const both = assertWarning(await settle(body), "POTENTIAL_DUPLICATE_SETTLEMENT");
  assert.equal(both.matching_settlements.length, 1);
  assert.deepEqual(both.overpayment, overpayment);
  assert.deepEqual(assertWarning(await settle({ ...body, ...ids }), "OVERPAYMENT_CONFIRMATION_REQUIRED"), overpayment);
  const onlyCents = assertWarning(await settle({ ...body, ...cents }), "POTENTIAL_DUPLICATE_SETTLEMENT");
  assert.equal(onlyCents.overpayment, null);
  assert.equal((await settlementRows()).length, 1);

  await expectStatus(201, settle({ ...body, ...ids, ...cents }));
  assert.equal(await balance(), -3000);
  await expectStatus(200, settle(body));
});

// --- Deletion and restoration ---

test("either user can delete and restore, and repeats keep the first details", async () => {
  await spend(1, "100");
  const { settlement_id: id } = await expectStatus(201, settle(newSettlement(2, 1, "10"), dashboard(1)));
  const deleted = await expectStatus(200, remove(id.toUpperCase(), 2));
  assert.deepEqual(deleted, { settlement_id: id, deleted_at: deleted.deleted_at, deleted_by: 2 });
  assert.match(deleted.deleted_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(await expectStatus(200, remove(id, 1)), deleted);
  assert.equal((await settlementRows()).length, 1); // never physically removed
  const active = { settlement_id: id, deleted_at: null, deleted_by: null };
  assert.deepEqual(await expectStatus(200, restore(id, 1)), active);
  assert.deepEqual(await expectStatus(200, restore(id, 2)), active);
});

test("restoring needs no confirmation, even if it overpays", async () => {
  await spend(1, "100");
  const { settlement_id: id } = await expectStatus(201, settle(newSettlement(2, 1, "50")));
  await remove(id);
  await expectStatus(201, settle(newSettlement(2, 1, "50")));
  await expectStatus(200, restore(id));
  assert.equal(await balance(), -5000);
});

test("invalid and unknown settlement IDs", async () => {
  for (const change of [remove, restore]) {
    assertFailure(await change("1"), 400, "INVALID_SETTLEMENT_ID");
    assertFailure(await change(crypto.randomUUID()), 404, "SETTLEMENT_NOT_FOUND");
  }
});

test("concurrent deletions and restorations stay consistent", async () => {
  await spend(1, "100");
  const { settlement_id: id } = await expectStatus(201, settle(newSettlement(2, 1, "10")));
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? remove(id) : restore(id))));
  assert.ok(results.every(({ status }) => status === 200));
  const [row] = await settlementRows();
  assert.equal(row.deleted_at === null, row.deleted_by === null);
});

// --- Listing ---

const seed = (...rows: [id: string, at: string, from: number, method: string, deleted?: boolean][]) =>
  DB.batch(rows.map(([id, at, from, method, deleted]) =>
    DB.prepare("INSERT INTO settlements VALUES (?, ?, ?, ?, 100, ?, 1, '2026-01-01T00:00:00.000Z', ?, ?)")
      .bind(id, at, from, 3 - from, method, deleted ? "t" : null, deleted ? 1 : null)));

const list = async (params: Record<string, string> = {}) =>
  expectStatus(200, call(dashboard(1), "GET", `/settlements?${new URLSearchParams(params)}`));
const ids = async (params: Record<string, string> = {}) =>
  (await list(params)).settlements.map((row: any) => row.settlement_id).join("");

test("GET /settlements filters, orders and paginates", async () => {
  const { json, headers } = await call(dashboard(1), "GET", "/settlements");
  assert.deepEqual(json, { success: true, data: { settlements: [], next_cursor: null }, message: "Settlements retrieved" });
  assert.equal(headers.get("Cache-Control"), "no-store");

  await seed(
    ["a", "2026-11-01T03:59:59.999Z", 1, "cash"], // 31 October in New York
    ["b", "2026-11-01T04:00:00.000Z", 1, "zelle"],
    ["c", "2026-11-02T04:59:59.999Z", 2, "cash"], // still 1 November, a 25-hour day
    ["d", "2026-11-02T05:00:00.000Z", 2, "venmo"],
    ["e", "2026-11-02T05:00:00.000Z", 2, "cash", true],
    ["f", "2026-11-02T05:00:00.000Z", 1, "cash"],
  );
  assert.equal(await ids(), "fdcba");
  assert.equal(await ids({ status: "deleted" }), "e");
  assert.equal(await ids({ status: "all" }), "fedcba");
  assert.equal(await ids({ from_user_id: "2" }), "dc");
  assert.equal(await ids({ to_user_id: "2" }), "fba");
  assert.equal(await ids({ payment_method: "cash" }), "fca");
  assert.equal(await ids({ start_date: "2026-11-01", end_date: "2026-11-01" }), "cb");
  assert.equal(await ids({ from_user_id: "1", to_user_id: "2", payment_method: "cash", end_date: "2026-10-31" }), "a");
  const pages: string[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await list({ limit: "2", status: "all", ...(cursor && { cursor }) });
    pages.push(page.settlements.map((row: any) => row.settlement_id).join(""));
    cursor = page.next_cursor;
  } while (cursor);
  assert.deepEqual(pages, ["fe", "dc", "ba"]);
  assert.deepEqual((await list({ status: "deleted" })).settlements, [{
    settlement_id: "e", date_timestamp: "2026-11-02T05:00:00.000Z", from_user_id: 2, to_user_id: 1, amount_cents: 100,
    payment_method: "cash", created_by: 1, created_at: "2026-01-01T00:00:00.000Z", deleted_at: "t", deleted_by: 1,
  }]);
});

test("GET /settlements rejects invalid parameters", async () => {
  for (const [query, code] of [
    ["from_user_id=x", "INVALID_FROM_USER_ID"], ["to_user_id=0", "INVALID_TO_USER_ID"],
    ["payment_method=check", "INVALID_PAYMENT_METHOD"], ["payment_method='%20OR%201=1", "INVALID_PAYMENT_METHOD"],
    ["start_date=x", "INVALID_START_DATE"], ["start_date=2026-01-02&end_date=2026-01-01", "INVALID_DATE_RANGE"],
    ["status=x", "INVALID_STATUS"], ["limit=0", "INVALID_LIMIT"], ["cursor=x", "INVALID_CURSOR"],
    ["merchant=x", "INVALID_QUERY"], ["limit=1&limit=2", "INVALID_QUERY"],
  ] as const) assertFailure(await call(dashboard(1), "GET", `/settlements?${query}`), 400, code);
});

// --- Authorization and failures ---

test("every settlement endpoint requires the dashboard", async () => {
  await spend(1, "100");
  const { settlement_id: id } = await expectStatus(201, settle(newSettlement(2, 1, "10")));
  const stored = await settlementRows();
  for (const [method, path, body] of [
    ["POST", "/settlements", newSettlement(2, 1, "5")], ["GET", "/settlements"],
    ["DELETE", `/settlements/${id}`], ["POST", `/settlements/${id}/restore`],
  ] as const) {
    assertFailure(await call(productionApp, method, path, body), 401, "UNAUTHORIZED");
    assertFailure(await call(appAs(1, "shortcut"), method, path, body), 403, "FORBIDDEN");
    assertFailure(await call(appAs(1, null), method, path, body), 403, "FORBIDDEN");
  }
  assert.deepEqual(await settlementRows(), stored);
});

test("settlement endpoints hide database errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const id = crypto.randomUUID();
  for (const [message, status, code] of [
    ["D1_ERROR: Network connection lost.", 503, "DATABASE_UNAVAILABLE"],
    ["D1_ERROR: no such table: settlements: SQLITE_ERROR", 500, "INTERNAL_ERROR"],
  ] as const) {
    for (const [method, path, body] of [
      ["POST", "/settlements", newSettlement(2, 1, "5")], ["GET", "/settlements"],
      ["DELETE", `/settlements/${id}`], ["POST", `/settlements/${id}/restore`],
    ] as const) {
      const result = await call(dashboard(1), method, path, body, failingDb(new Error(message)));
      assertFailure(result, status, code);
      assert.doesNotMatch(JSON.stringify(result.json), /D1|SQLITE|table/);
    }
  }
});
