import assert from "node:assert/strict";
import { test } from "node:test";
import { MERCHANT_NAMES, normalizeMerchant, OTHER } from "../src/merchants.ts";
import { appAs, assertFailure, call, dashboard, DB, expectStatus, newBody, post, register, rows } from "./helpers.ts";

const VARIANTS: [input: string, expected: string][] = [
  ["trader joes", "Trader Joe's"], ["Trader Joe’s", "Trader Joe's"], ["TRADER JOE'S", "Trader Joe's"],
  ["trader joe`s", "Trader Joe's"], ["Trader Joeʼs", "Trader Joe's"], ["Trader\u00a0Joe‘s", "Trader Joe's"],
  ["whole foods", "Whole Foods"], ["Whole Foods Market", "Whole Foods"], ["  WHOLE  foods   market ", "Whole Foods"],
  ["TARGET", "Target"], ["cvs", "CVS"], ["CVS Pharmacy", "CVS"], ["cvs  pharmacy", "CVS"],
  ["duane reade", "Duane Reade"], ["  Duane   Reade  ", "Duane Reade"],
];
// Similar, but not the same merchant: only the spaces are cleaned.
const CUSTOM: [input: string, expected: string][] = [
  ["Target Optical", "Target Optical"], ["Super Target", "Super Target"], ["Targets", "Targets"],
  ["Whole Foods Café", "Whole Foods Café"], ["CVS Minute Clinic", "CVS Minute Clinic"], ["Trader", "Trader"],
  ["  joe’s   PIZZA ", "joe’s PIZZA"], ["McDonald's", "McDonald's"], ["Another Shop", "Another Shop"],
];
const editMerchant = (id: string, merchant: string) => call(dashboard(1), "PATCH", `/transactions/${id}`, { merchant });

test("the menu has exactly the approved merchants, in order", () => {
  assert.deepEqual([...MERCHANT_NAMES, OTHER], ["Trader Joe's", "Whole Foods", "Target", "CVS", "Duane Reade", "Other"]);
});

test("known spellings become canonical, other names only lose extra spaces", () => {
  for (const [input, expected] of [...VARIANTS, ...CUSTOM]) {
    assert.equal(normalizeMerchant(input), expected, input);
    assert.equal(normalizeMerchant(expected), expected); // stable when repeated
  }
});

test("registering and editing store the normalized name from either source", async () => {
  for (const [input, expected] of [...VARIANTS, ...CUSTOM]) {
    for (const source of ["shortcut", "dashboard"] as const) {
      const { status, json } = await post(appAs(1, source), newBody({ merchant: input }));
      assert.equal(status, 201);
      assert.equal(json.data.merchant, expected);
    }
    const { transaction_id } = await register(1, { merchant: "Before" });
    assert.equal((await editMerchant(transaction_id, input)).json.data.merchant, expected);
  }
  const allowed = new Set([...VARIANTS, ...CUSTOM].map(([, expected]) => expected));
  assert.ok((await rows()).every(({ merchant }) => allowed.has(merchant as string)));
});

test("the menu option Other is never stored as a merchant", async () => {
  const { transaction_id } = await register(1, { merchant: "Kept" });
  for (const merchant of ["Other", " other ", "OTHER"]) {
    assertFailure(await post(appAs(1), newBody({ merchant })), 400, "INVALID_MERCHANT");
    assertFailure(await editMerchant(transaction_id, merchant), 400, "INVALID_MERCHANT");
  }
  assert.equal((await post(appAs(1), newBody({ merchant: "Other Half Brewing" }))).status, 201);
});

test("normalization does not relax validation", async () => {
  for (const merchant of ["", "   ", "Tar\nget", "Target\tStore", "x".repeat(101), `Target${" ".repeat(95)}x`, 5, null]) {
    assertFailure(await post(appAs(1), newBody({ merchant })), 400, "INVALID_MERCHANT");
  }
});

test("a retry with another spelling is the same transaction; another merchant is a conflict", async () => {
  const body = newBody({ merchant: "trader joes" });
  assert.equal((await post(appAs(1), body)).status, 201);
  for (const merchant of ["trader joes", "Trader Joe’s", " TRADER  JOE'S "]) {
    const retry = await post(appAs(1), { ...body, merchant });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.data.merchant, "Trader Joe's");
  }
  assertFailure(await post(appAs(1), { ...body, merchant: "Target" }), 409, "TRANSACTION_CONFLICT");
  assertFailure(await post(appAs(2), { ...body }), 409, "TRANSACTION_CONFLICT");
  assert.equal((await rows()).length, 1);
});

// Rows saved before normalization existed.
const historical = async (...names: string[]) => {
  const bodies = names.map((merchant) => newBody({ merchant }));
  await DB.batch(bodies.map((body) => DB.prepare(
    `INSERT INTO transactions (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents)
     VALUES (?, '2026-12-23T22:30:00.000Z', 1, 1, ?, 8450)`).bind(body.transaction_id, body.merchant)));
  return bodies;
};

test("a late retry matches a historical spelling without rewriting it", async () => {
  const [body] = await historical("trader  joe’s");
  assert.equal((await post(appAs(1), body)).status, 200);
  assertFailure(await post(appAs(1), { ...body, merchant: "Target" }), 409, "TRANSACTION_CONFLICT");
  await call(dashboard(1), "DELETE", `/transactions/${body!.transaction_id}`);
  assertFailure(await post(appAs(1), body), 409, "TRANSACTION_DELETED");
  assert.equal((await rows())[0]!.merchant, "trader  joe’s");
});

test("the merchant filter finds every spelling", async () => {
  await historical("trader joes", "Trader Joe’s", "Trader  Joe's", "Whole Foods Market", "Whole Foods", "O'Neil", "100% Juice");
  const find = async (merchant: string) =>
    (await expectStatus(200, call(dashboard(1), "GET", `/transactions?${new URLSearchParams({ merchant })}`)))
      .transactions.map((row: any) => row.merchant).sort();
  const joes = ["Trader  Joe's", "Trader Joe’s", "trader joes"];
  for (const search of ["trader joes", "Trader Joe's", "TRADER JOE’S", "joe's", "joes"]) {
    assert.deepEqual(await find(search), joes, search);
  }
  assert.deepEqual(await find("whole foods market"), ["Whole Foods", "Whole Foods Market"]);
  assert.deepEqual(await find("'"), ["O'Neil", "Trader  Joe's"]); // literal
  assert.deepEqual(await find("%"), ["100% Juice"]);
  assert.deepEqual(await find("nothing"), []);
});
