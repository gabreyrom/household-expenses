import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { revokeSessionsSql } from "../scripts/credentials.ts";
import { hashToken } from "../src/crypto.ts";
import { bearer, cookie, issueToken, login, request, setPasswords } from "./auth-helpers.ts";
import { assertFailure, DB, newBody } from "./helpers.ts";
import { as, capturePushes, env, newDevice, subscriptions, VAPID_KEYS } from "./push-helpers.ts";

beforeEach(setPasswords);
const owners = async () => (await subscriptions()).map(({ user_id }) => user_id);

test("a device opts in, is recognized, and opts out", async () => {
  const token = await login(1);
  const [me, device] = [as(token), await newDevice()];
  assert.deepEqual((await me("GET", "/push/key")).json.data, { public_key: VAPID_KEYS.split(".")[0] });
  assert.equal((await me("POST", "/push/subscriptions/sync", { endpoint: device.endpoint })).json.data.enabled, false);

  const saved = await me("POST", "/push/subscriptions", device.subscription);
  assert.deepEqual([saved.status, saved.json.data], [200, { enabled: true }]); // no subscription data in answers
  const [row] = await subscriptions();
  assert.deepEqual({ ...row, created_at: "" }, {
    endpoint: device.endpoint, user_id: 1, session_hash: await hashToken(token), ...device.subscription.keys, created_at: "",
  });
  await me("POST", "/push/subscriptions", device.subscription); // repeating is harmless
  assert.equal((await subscriptions()).length, 1);
  assert.deepEqual((await me("POST", "/push/subscriptions/sync", { endpoint: device.endpoint })).json.data, { enabled: true });

  assert.equal((await me("DELETE", "/push/subscriptions", { endpoint: device.endpoint })).status, 200);
  assert.deepEqual(await subscriptions(), []);
  assert.equal((await me("DELETE", "/push/subscriptions", { endpoint: device.endpoint })).status, 200);
});

test("several devices per person are independent, up to ten", async () => {
  const tokens: string[] = [];
  for (let i = 0; i < 11; i++) tokens.push(await login(1)); // in turn: parallel logins count as attempts
  const devices = await Promise.all(tokens.map(() => newDevice()));
  await as(await login(2))("POST", "/push/subscriptions", (await newDevice()).subscription);
  for (const [i, token] of tokens.entries()) {
    assert.equal((await as(token)("POST", "/push/subscriptions", devices[i]!.subscription)).status, 200);
    await new Promise((done) => setTimeout(done, 2)); // distinct creation times
  }
  const stored = (await subscriptions()).filter(({ user_id }) => user_id === 1).map(({ endpoint }) => endpoint);
  assert.deepEqual(stored.sort(), devices.slice(1).map(({ endpoint }) => endpoint).sort()); // the oldest was replaced
  assert.equal((await owners()).filter((id) => id === 2).length, 1);
  await as(tokens[5]!)("DELETE", "/push/subscriptions", { endpoint: devices[5]!.endpoint });
  assert.equal((await owners()).length, 10);
});

test("a device keeps only its latest subscription, and a withdrawn permission removes it", async () => {
  const me = as(await login(1));
  const [old, current] = [await newDevice(), await newDevice()];
  await me("POST", "/push/subscriptions", old.subscription);
  await me("POST", "/push/subscriptions", current.subscription);
  assert.deepEqual((await subscriptions()).map(({ endpoint }) => endpoint), [current.endpoint]);
  // The browser no longer has any subscription.
  assert.deepEqual((await me("POST", "/push/subscriptions/sync", { endpoint: null })).json.data, { enabled: false });
  assert.deepEqual(await subscriptions(), []);
});

test("signing out ends notifications on that device only", async (t) => {
  const sent = capturePushes(t);
  const [phone, laptop, other] = [await login(1), await login(1), await login(2)];
  const [a, b] = [await newDevice(), await newDevice()];
  await as(phone)("POST", "/push/subscriptions", a.subscription);
  await as(laptop)("POST", "/push/subscriptions", b.subscription);
  await as(phone)("POST", "/auth/logout");
  assert.equal((await as(other)("POST", "/transactions", newBody())).status, 201);
  assert.deepEqual(sent.map(({ url }) => url), [b.endpoint]);
});

test("signing out also works after signing in again on the same device", async () => {
  const first = await login(1);
  const device = await newDevice();
  await as(first)("POST", "/push/subscriptions", device.subscription);
  await DB.prepare("DELETE FROM sessions").run(); // it expired: notifications continue
  assert.deepEqual(await owners(), [1]);
  const second = await login(1);
  await as(second)("POST", "/push/subscriptions/sync", { endpoint: device.endpoint }); // what the app does at startup
  await as(second)("POST", "/auth/logout");
  assert.deepEqual(await subscriptions(), []);
});

test("another person signing in on the device ends the first person's notifications", async () => {
  const device = await newDevice();
  await as(await login(1))("POST", "/push/subscriptions", device.subscription);
  const second = as(await login(2));
  assert.deepEqual((await second("POST", "/push/subscriptions/sync", { endpoint: device.endpoint })).json.data, { enabled: false });
  assert.deepEqual(await subscriptions(), []); // and it is not switched on for the second person
  await second("POST", "/push/subscriptions", device.subscription);
  assert.deepEqual(await owners(), [2]);
});

test("nobody can remove or claim the other person's devices without their address", async () => {
  const [mine, theirs] = [await newDevice(), await newDevice()];
  const me = as(await login(1));
  await me("POST", "/push/subscriptions", mine.subscription);
  await as(await login(2))("POST", "/push/subscriptions", theirs.subscription);
  await me("DELETE", "/push/subscriptions", { endpoint: theirs.endpoint });
  assert.deepEqual(await owners(), [2]); // only its own device was removed
});

test("enabling while signing out never leaves a subscription behind", async () => {
  for (let i = 0; i < 5; i++) {
    const me = as(await login(1));
    const { subscription } = await newDevice();
    await Promise.all([me("POST", "/push/subscriptions", subscription), me("POST", "/auth/logout")]);
    assert.deepEqual(await subscriptions(), []);
  }
});

test("a password reset or revoked sessions also end notifications for that person", async () => {
  for (const user of [1, 2]) await as(await login(user))("POST", "/push/subscriptions", (await newDevice()).subscription);
  await DB.batch(revokeSessionsSql(1).split(";").filter((sql) => sql.trim()).map((sql) => DB.prepare(sql)));
  assert.deepEqual(await owners(), [2]);
});

test("invalid subscriptions are refused and never repeated back", async () => {
  const me = as(await login(1));
  const { subscription, endpoint } = await newDevice();
  const { keys } = subscription;
  for (const [body, code] of [
    ["{", "INVALID_JSON"], [[], "INVALID_REQUEST"], [{ keys }, "INVALID_ENDPOINT"],
    [{ endpoint: "https://evil.example/push", keys }, "INVALID_ENDPOINT"],
    [{ endpoint: "https://127.0.0.1/", keys }, "INVALID_ENDPOINT"],
    [{ endpoint: `https://web.push.apple.com/${"a".repeat(1024)}`, keys }, "INVALID_ENDPOINT"],
    [{ endpoint }, "INVALID_KEYS"], [{ endpoint, keys: { ...keys, auth: "short" } }, "INVALID_KEYS"],
    [{ endpoint, keys: { ...keys, p256dh: `B${"A".repeat(86)}` } }, "INVALID_KEYS"],
    [{ ...subscription, user_id: 2 }, "UNEXPECTED_FIELD"],
  ] as const) {
    const result = await me("POST", "/push/subscriptions", body);
    assertFailure(result, 400, code);
    assert.doesNotMatch(JSON.stringify(result.json), /evil|apple/);
  }
  for (const [method, path] of [["POST", "/push/subscriptions/sync"], ["DELETE", "/push/subscriptions"]] as const) {
    assertFailure(await me(method, path, { endpoint: "https://evil.example/" }), 400, "INVALID_ENDPOINT");
    assertFailure(await me(method, path, {}), 400, "INVALID_ENDPOINT");
    assertFailure(await me(method, path, "{"), 400, "INVALID_JSON");
  }
  assert.deepEqual(await subscriptions(), []);
});

test("subscriptions need a dashboard session from the same origin", async () => {
  const { subscription } = await newDevice();
  const token = await login(1);
  const send = (headers: Record<string, string>) =>
    request("POST", "/push/subscriptions", { headers, body: subscription, env });
  assertFailure(await send({}), 401, "UNAUTHORIZED");
  assertFailure(await send(bearer(await issueToken(1))), 403, "FORBIDDEN");
  assertFailure(await send({ ...cookie(token), Origin: "https://evil.example" }), 403, "CSRF_REJECTED");
  assertFailure(await send({ ...cookie(token), "Sec-Fetch-Site": "cross-site" }), 403, "CSRF_REJECTED");
  assert.deepEqual(await subscriptions(), []);
});

test("changes are limited per person, and missing keys are reported without details", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const me = as(await login(1));
  const { subscription } = await newDevice();
  const keysSeen: string[] = [];
  const PUSH_RATE_LIMITER = { limit: async ({ key }: { key: string }) => { keysSeen.push(key); return { success: false }; } };
  const limited = await me("POST", "/push/subscriptions", subscription, { PUSH_RATE_LIMITER });
  assertFailure(limited, 429, "TOO_MANY_REQUESTS");
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.deepEqual(keysSeen, ["user-1"]);
  for (const VAPID_KEYS of [undefined, "", "secret-but-malformed"]) {
    assertFailure(await me("GET", "/push/key", undefined, { VAPID_KEYS }), 503, "PUSH_NOT_CONFIGURED");
  }
  assert.deepEqual([...new Set(log.mock.calls.map(({ arguments: [line] }) => line))],
    ["PUSH_RATE_LIMITED POST /push/subscriptions", "PUSH_NOT_CONFIGURED GET /push/key"]);
});
