import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import app from "../src/index.ts";
import { bearer, cookie, issueToken, login, request, SECRETS, setPasswords } from "./auth-helpers.ts";
import { DB, executionContext, newBody, newSettlement, rows } from "./helpers.ts";
import { as, capturePushes, type Device, env, newDevice, type Sent, subscriptions, VAPID_KEYS } from "./push-helpers.ts";

type Client = ReturnType<typeof as>;
let one: Client;
let two: Client;
let devices: [Device, Device];

beforeEach(async () => {
  await setPasswords();
  await DB.batch([[1, "Gabriel"], [2, "Conner"]].map(([id, name]) =>
    DB.prepare("UPDATE users SET user_name = ? WHERE user_id = ?").bind(name, id)));
  [one, two] = [as(await login(1)), as(await login(2))];
  devices = [await newDevice(), await newDevice()];
  await one("POST", "/push/subscriptions", devices[0].subscription);
  await two("POST", "/push/subscriptions", devices[1].subscription);
});

/** What each person's device showed, in order, as "<user>: <text>". Empties the list. */
async function received(sent: Sent[]) {
  return Promise.all(sent.splice(0).map(async ({ url, body }) => {
    const device = devices.findIndex(({ endpoint }) => endpoint === url);
    const message = JSON.parse(await devices[device]!.read(body));
    assert.deepEqual(Object.keys(message), ["title", "body", "tag"]);
    assert.equal(message.title, "DuoExpenses");
    return `${device + 1}: ${message.body}`;
  }));
}

async function saved(client: Client, changes: object = {}) {
  const result = await client("POST", "/transactions", newBody(changes));
  assert.equal(result.status, 201);
  return result.json.data.transaction_id as string;
}

test("expenses and refunds are told to the person who did not register them, whoever paid", async (t) => {
  const sent = capturePushes(t);
  await saved(two, { merchant: "trader joes", amount: "84.50", paid_by: 2 });
  assert.deepEqual(await received(sent), ["1: Conner added $84.50 at Trader Joe's.\nYour share is $42.25."]);
  await saved(two, { amount: "10.01", paid_by: 1 });
  assert.deepEqual(await received(sent), ["1: Conner added $10.01 at Target.\nYour share is $5.01."]);
  await saved(one, { amount: "10.01", paid_by: 2 });
  assert.deepEqual(await received(sent), ["2: Gabriel added $10.01 at Target.\nYour share is $5.00."]);
  await saved(one, { amount: "-1234.56" });
  assert.deepEqual(await received(sent),
    ["2: Gabriel added a $1,234.56 refund at Target.\nYour share of the refund is $617.28."]);
});

test("both Shortcut workflows notify the other person once, and preparing notifies nobody", async (t) => {
  const sent = capturePushes(t);
  for (const [user, text] of [
    [1, "2: Gabriel added $20.00 at CVS.\nYour share is $10.00."], [2, "1: Conner added $20.00 at CVS.\nYour share is $10.00."],
  ] as const) {
    const headers = bearer(await issueToken(user));
    const { json: { data } } = await request("POST", "/transactions/prepare", { headers, env });
    assert.deepEqual(Object.keys(data), ["transaction_id", "date_timestamp"]);
    assert.equal(sent.length, 0);
    const body = { ...data, merchant: "CVS", amount: "20.00", paid_by: user };
    const first = await request("POST", "/transactions", { headers, body, env });
    // The answer that the Shortcut reads is unchanged.
    assert.deepEqual([first.status, first.json], [201, {
      success: true, message: "Transaction registered successfully",
      data: { ...data, merchant: "CVS", amount_cents: 2000, paid_by: user },
    }]);
    assert.equal((await request("POST", "/transactions", { headers, body, env })).status, 200);
    assert.deepEqual(await received(sent), [text]);
  }
});

test("settlements describe the real direction and method", async (t) => {
  const sent = capturePushes(t);
  const settle = async (client: Client, from: number, amount: string, payment_method: string) => {
    const body = newSettlement(from, 3 - from, amount, { payment_method, confirmed_overpayment_cents: 1_000_000 });
    assert.equal((await client("POST", "/settlements", body)).status, 201);
    assert.equal((await client("POST", "/settlements", body)).status, 200); // a retry is not a second payment
  };
  await settle(two, 2, "150", "zelle");
  await settle(two, 1, "150", "venmo");
  await settle(one, 1, "5", "cash");
  await settle(one, 2, "6", "bank_transfer");
  await settle(one, 1, "7", "other");
  assert.deepEqual(await received(sent), [
    "1: Conner recorded a $150.00 payment via Zelle.",
    "1: Conner recorded your $150.00 payment via Venmo.",
    "2: Gabriel recorded a $5.00 payment in cash.",
    "2: Gabriel recorded your $6.00 payment by bank transfer.",
    "2: Gabriel recorded a $7.00 payment.",
  ]);
  // Refused until confirmed, so nothing happened yet.
  assert.equal((await two("POST", "/settlements", newSettlement(2, 1, "9999"))).status, 409);
  assert.equal(sent.length, 0);
});

test("a split notifies only when it really changes", async (t) => {
  const sent = capturePushes(t);
  const id = await saved(two, { amount: "100", paid_by: 2 });
  const refund = await saved(two, { amount: "-10" });
  sent.length = 0;
  const split = (client: Client, id: string, user_1_percent: number) =>
    client("PUT", `/transactions/${id}/split`, { user_1_percent });
  await split(one, id, 65);
  assert.deepEqual(await received(sent), ["2: Gabriel updated the split at Target.\nYour share changed from $50.00 to $35.00."]);
  await split(one, id, 65);
  await split(two, id, 65);
  await split(two, id, 200);
  assert.equal(sent.length, 0);
  await split(two, id, 100);
  await split(two, refund, 0);
  assert.deepEqual(await received(sent), [
    "1: Conner updated the split at Target.\nYour share changed from $65.00 to $100.00.",
    "1: Conner updated the split at Target.\nYour share of the refund changed from $5.00 to $0.00.",
  ]);
});

test("other edits, deletion, restoration, conflicts and refusals notify nobody", async (t) => {
  const sent = capturePushes(t);
  const body = newBody();
  await one("POST", "/transactions", body);
  const settlement = newSettlement(1, 2, "5", { confirmed_overpayment_cents: 500 });
  await one("POST", "/settlements", settlement);
  sent.length = 0;
  const path = `/transactions/${body.transaction_id}`;
  for (const [status, method, target, data] of [
    [200, "POST", "/transactions", body],
    [409, "POST", "/transactions", { ...body, amount: "1" }],
    [400, "POST", "/transactions", { ...body, amount: "0" }],
    [200, "PATCH", path, { amount: "5" }], [200, "PATCH", path, { paid_by: 2, merchant: "CVS" }],
    [200, "DELETE", path], [409, "PUT", `${path}/split`, { user_1_percent: 70 }], [200, "POST", `${path}/restore`],
    [200, "DELETE", `/settlements/${settlement.settlement_id}`],
    [200, "POST", `/settlements/${settlement.settlement_id}/restore`],
  ] as const) assert.equal((await one(method, target, data)).status, status, `${method} ${target}`);
  assert.equal(sent.length, 0);
});

test("simultaneous duplicates and identical split changes notify exactly once", async (t) => {
  const sent = capturePushes(t);
  const body = newBody({ amount: "10" });
  const answers = await Promise.all(Array.from({ length: 10 }, () => one("POST", "/transactions", body)));
  assert.equal(answers.filter(({ status }) => status === 201).length, 1);
  assert.equal(sent.splice(0).length, 1);
  await Promise.all(Array.from({ length: 10 }, () =>
    one("PUT", `/transactions/${body.transaction_id}/split`, { user_1_percent: 70 })));
  assert.deepEqual(await received(sent), ["2: Gabriel updated the split at Target.\nYour share changed from $5.00 to $3.00."]);
});

test("every device of the other person is notified, and expired ones are forgotten", async (t) => {
  const extra = [await newDevice(), await newDevice("https://fcm.googleapis.com/fcm/send/broken")];
  for (const { subscription } of extra) await as(await login(2))("POST", "/push/subscriptions", subscription);
  const log = t.mock.method(console, "error", () => {});
  const sent = capturePushes(t, (url) => new Response(null, { status: url === extra[0]!.endpoint ? 410 : url === extra[1]!.endpoint ? 500 : 201 }));
  await saved(one);
  assert.deepEqual(sent.map(({ url }) => url).sort(), [devices[1], ...extra].map(({ endpoint }) => endpoint).sort());
  // Only the expired one is removed: a server error may be temporary.
  assert.deepEqual((await subscriptions()).map(({ endpoint }) => endpoint).sort(),
    [devices[0], devices[1], extra[1]!].map(({ endpoint }) => endpoint).sort());
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => line), ["PUSH_FAILED POST /transactions"]);
});

test("no notification problem can affect what was saved or its answer", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  let answer: () => Promise<Response> = async () => { throw new Error("network secret"); };
  capturePushes(t, () => answer());
  const headers = cookie(await login(1));
  // The push tables fail, but not the financial ones.
  const brokenDb = {
    prepare(sql: string) {
      if (sql.includes("push_subscriptions")) throw new Error("D1_ERROR: secret");
      return DB.prepare(sql);
    },
    batch: (statements: D1PreparedStatement[]) => DB.batch(statements),
  };
  for (const extra of [{}, { VAPID_KEYS: undefined }, { VAPID_KEYS: "malformed" }, { DB: brokenDb }]) {
    const body = newBody();
    const result = await request("POST", "/transactions", { headers, body, env: { ...env, ...extra } });
    assert.equal(result.status, 201);
    const split = await request("PUT", `/transactions/${body.transaction_id}/split`,
      { headers, body: { user_1_percent: 70 }, env: { ...env, ...extra } });
    assert.deepEqual([split.status, split.json.data.user_1_percent], [200, 70]);
    const settlement = newSettlement(1, 2, "5", { confirmed_overpayment_cents: 1_000_000, date_timestamp: new Date().toISOString() });
    await DB.prepare("DELETE FROM settlements").run();
    assert.equal((await request("POST", "/settlements", { headers, body: settlement, env: { ...env, ...extra } })).status, 201);
  }
  assert.equal((await rows()).length, 4);
  for (const { arguments: [line] } of log.mock.calls) {
    assert.match(line, /^PUSH_(FAILED|NOT_CONFIGURED) (POST|PUT) \/(transactions|settlements)(\/:id\/split)?$/);
  }

  // A push service that never answers: the response does not wait for it.
  let release = () => {};
  answer = () => new Promise((done) => { release = () => done(new Response(null, { status: 201 })); });
  const { context, finished } = executionContext();
  const response = await app.request("/transactions", { method: "POST", headers, body: JSON.stringify(newBody()) },
    { DB, ...SECRETS, VAPID_KEYS }, context);
  assert.equal(response.status, 201);
  while (String(release) === "() => {}") await new Promise((done) => setTimeout(done, 5));
  release();
  await finished();
});

test("nothing is sent when the change was not saved, or when nobody asked for it", async (t) => {
  t.mock.method(console, "error", () => {});
  const sent = capturePushes(t);
  const failing = {
    prepare(sql: string) {
      if (sql.includes("INSERT INTO transactions")) throw new Error("D1_ERROR: Network connection lost.");
      return DB.prepare(sql);
    },
    batch: (statements: D1PreparedStatement[]) => DB.batch(statements),
  };
  assert.equal((await one("POST", "/transactions", newBody(), { DB: failing })).status, 503);
  await two("DELETE", "/push/subscriptions", { endpoint: devices[1].endpoint });
  await saved(one);
  assert.equal(sent.length, 0);
});
