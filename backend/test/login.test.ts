import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { senderKey } from "../src/auth.ts";
import { derivePasswordKey } from "../src/password-key.ts";
import {
  attempts, bearer, cookie, issueToken, login, me, passwordKey, PASSWORDS, request, SAME_ORIGIN, SECRETS,
  setPasswords, tryLogin, username, verifierFor,
} from "./auth-helpers.ts";
import { assertFailure, DB, failingDb, newBody } from "./helpers.ts";

const WRONG = "synthetic wrong password";
const MINUTE = 60_000;
const START = Date.parse("2026-12-24T12:00:00.000Z");
const headers = SAME_ORIGIN;

mock.method(console, "error", () => {}); // log contents are checked in privacy.test.ts
beforeEach(setPasswords);

const start = (name: unknown, env = {}) =>
  request("POST", "/auth/login/start", { headers, body: { username: name }, env });

test("the browser flow logs each person in as themselves", async () => {
  for (const id of [1, 2]) {
    const { json } = await start(` ${username(id).toUpperCase()} `);
    assert.deepEqual(json.data, { salt: String(id).repeat(32), iterations: 600_000 });
    const password_key = await derivePasswordKey(PASSWORDS[id]!, json.data);
    const result = await request("POST", "/auth/login", { headers, body: { username: username(id), password_key } });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.json.data), ["user_id", "user_name", "expires_at"]);
    assert.equal(result.json.data.user_id, id);
    assert.equal(result.json.data.user_name, `test-user-${id}`);
    const setCookie = result.headers.get("Set-Cookie")!;
    assert.match(setCookie, /^__Host-session=[0-9a-f]{64}; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    assert.ok(!JSON.stringify(result.json).includes(setCookie.slice(15, 79)));
  }
});

test("wrong, unknown, unprovisioned and locked accounts fail identically", async () => {
  const wrong = await tryLogin(1, WRONG);
  assertFailure(wrong, 401, "LOGIN_FAILED");
  assert.equal(wrong.headers.get("Set-Cookie"), null);
  const unknown = await request("POST", "/auth/login", {
    headers, body: { username: "nobody", password_key: await passwordKey(PASSWORDS[1]!, "1".repeat(32)) },
  });
  await DB.prepare("UPDATE credentials SET locked_until = '2999-01-01T00:00:00.000Z' WHERE user_id = 1").run();
  const locked = await tryLogin(1);
  await DB.prepare("DELETE FROM credentials WHERE user_id = 2").run();
  const unprovisioned = await tryLogin(2);
  for (const other of [unknown, locked, unprovisioned]) {
    assert.deepEqual([other.status, other.json], [wrong.status, wrong.json]);
    assert.deepEqual([...other.headers], [...wrong.headers]);
  }
});

test("login start does not reveal which usernames exist", async () => {
  const [known, unknown] = [await start(username(1)), await start("nobody")];
  assert.deepEqual([known.status, [...known.headers]], [unknown.status, [...unknown.headers]]);
  assert.deepEqual(Object.keys(known.json.data), Object.keys(unknown.json.data));
  assert.match(unknown.json.data.salt, /^[0-9a-f]{32}$/);
  assert.deepEqual((await start("NOBODY")).json, unknown.json);
  assert.notEqual((await start("nobody2")).json.data.salt, unknown.json.data.salt);
});

test("an all-zero key cannot match the placeholder used for unknown accounts", async () => {
  for (const password_key of ["0".repeat(64), "1".repeat(64)]) {
    const body = { username: "nobody", password_key };
    assertFailure(await request("POST", "/auth/login", { headers, body }), 401, "LOGIN_FAILED");
  }
});

test("malformed login requests are rejected without counting an attempt", async () => {
  const password_key = "a".repeat(64);
  for (const [body, code] of [
    ["{not json", "INVALID_JSON"], ["[]", "INVALID_REQUEST"], [{}, "INVALID_USERNAME"],
    [{ username: "", password_key }, "INVALID_USERNAME"], [{ username: 1, password_key }, "INVALID_USERNAME"],
    [{ username: "x".repeat(65), password_key }, "INVALID_USERNAME"],
    [{ username: username(1) }, "INVALID_PASSWORD_KEY"],
    [{ username: username(1), password_key: PASSWORDS[1] }, "INVALID_PASSWORD_KEY"],
    [{ username: username(1), password_key: "A".repeat(64) }, "INVALID_PASSWORD_KEY"],
    [{ username: username(1), password_key, user_id: 2 }, "UNEXPECTED_FIELD"],
    [{ username: username(1), password: PASSWORDS[1] }, "INVALID_PASSWORD_KEY"],
  ] as const) {
    assertFailure(await request("POST", "/auth/login", { headers, body }), 400, code);
  }
  assert.equal((await attempts(1))!.failed_attempts, 0);
});

test("missing Worker secrets stop logins safely, but not sessions or Shortcuts", async () => {
  const token = await login(1);
  const shortcut = await issueToken(1);
  for (const value of [undefined, "", "not-a-secret"]) {
    assertFailure(await start(username(1), { LOGIN_SALT_KEY: value }), 500, "AUTH_NOT_CONFIGURED");
    const env = { PASSWORD_HMAC_KEY: value };
    assertFailure(await tryLogin(1, PASSWORDS[1], { env }), 500, "AUTH_NOT_CONFIGURED");
  }
  assert.equal((await attempts(1))!.failed_attempts, 0);
  const env = { PASSWORD_HMAC_KEY: undefined, LOGIN_SALT_KEY: undefined };
  assert.equal((await request("GET", "/balances", { headers: cookie(token), env })).status, 200);
  assert.equal((await request("POST", "/transactions", { headers: bearer(shortcut), body: newBody(), env })).status, 201);
  // Rotating the secret invalidates every stored verifier.
  assertFailure(await tryLogin(1, PASSWORDS[1], { env: { PASSWORD_HMAC_KEY: "7".repeat(64) } }), 401, "LOGIN_FAILED");
});

// --- Lockout ---

test("lockout grows 1, 2, 4, 8, 15, 15 minutes and ends exactly on time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  let now = START;
  const at = (time: number) => t.mock.timers.setTime(now = time);
  for (let failures = 1; failures <= 4; failures++) {
    assertFailure(await tryLogin(1, WRONG), 401, "LOGIN_FAILED");
    assert.deepEqual(await attempts(1), { failed_attempts: failures, locked_until: new Date(now).toISOString() });
  }
  for (const [i, minutes] of [1, 2, 4, 8, 15, 15].entries()) {
    assertFailure(await tryLogin(1, WRONG), 401, "LOGIN_FAILED");
    const end = now + minutes * MINUTE;
    assert.deepEqual(await attempts(1), { failed_attempts: 5 + i, locked_until: new Date(end).toISOString() });
    at(end - 1);
    // Even the right password is refused while locked, and nothing is counted.
    assertFailure(await tryLogin(1), 401, "LOGIN_FAILED");
    assert.equal((await attempts(1))!.failed_attempts, 5 + i);
    at(end);
  }
  assert.equal((await tryLogin(1)).status, 200);
  assert.deepEqual(await attempts(1), { failed_attempts: 0, locked_until: null });
});

test("old failures are forgotten after a day, but not sooner", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  for (let i = 0; i < 4; i++) await tryLogin(1, WRONG);
  t.mock.timers.setTime(START + 24 * 60 * MINUTE);
  await tryLogin(1, WRONG);
  assert.equal((await attempts(1))!.failed_attempts, 1);
  t.mock.timers.setTime(START + 48 * 60 * MINUTE - 1);
  await tryLogin(1, WRONG);
  assert.equal((await attempts(1))!.failed_attempts, 2);
});

test("a lockout affects only password login for that one account", async () => {
  const token = await login(1);
  const shortcut = await issueToken(1);
  for (let i = 0; i < 6; i++) await tryLogin(1, WRONG);
  assertFailure(await tryLogin(1), 401, "LOGIN_FAILED");
  assert.equal((await me(token)).status, 200);
  assert.equal((await request("POST", "/transactions", { headers: bearer(shortcut), body: newBody() })).status, 201);
  assert.equal((await tryLogin(2)).status, 200);
});

test("20 parallel attempts cannot get past the limit", async () => {
  await tryLogin(1, WRONG); // derive the keys first, so the requests really overlap
  await login(1);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => tryLogin(1, i === 19 ? PASSWORDS[1] : WRONG)),
  );
  // The correct password is among the later requests, after the account was locked.
  assert.ok(results.every(({ status }) => status === 401));
  assert.equal((await attempts(1))!.failed_attempts, 5);
});

test("unknown usernames change nothing", async () => {
  const before = (await DB.prepare("SELECT * FROM credentials").all()).results;
  const body = { username: "nobody", password_key: "a".repeat(64) };
  for (let i = 0; i < 6; i++) await request("POST", "/auth/login", { headers, body });
  assert.deepEqual((await DB.prepare("SELECT * FROM credentials").all()).results, before);
});

// --- Password reset races ---

test("a reset during a login wins, and no session is created", async () => {
  const newVerifier = await verifierFor(1, "synthetic replacement");
  const racing = {
    prepare: (sql: string) => DB.prepare(sql),
    async batch(statements: D1PreparedStatement[]) {
      const result = await DB.batch(statements);
      // Right after the old password's verifier was read, the reset happens.
      await DB.prepare("UPDATE credentials SET password_verifier = ? WHERE user_id = 1").bind(newVerifier).run();
      return result;
    },
  };
  assertFailure(await tryLogin(1, PASSWORDS[1], { env: { DB: racing } }), 401, "LOGIN_FAILED");
  assert.equal(await DB.prepare("SELECT COUNT(*) AS n FROM sessions").first("n"), 0);
  assert.equal((await tryLogin(1, "synthetic replacement")).status, 200);
});

// --- Rate limiting ---

test("both login endpoints are rate limited before the database is used", async () => {
  const keys: string[] = [];
  const LOGIN_RATE_LIMITER = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
  const env = { LOGIN_RATE_LIMITER, DB: failingDb(new Error("must not be used")) };
  for (const path of ["/auth/login/start", "/auth/login"]) {
    const result = await request("POST", path, {
      headers: { ...headers, "CF-Connecting-IP": "203.0.113.9" }, body: "{not json", env,
    });
    assertFailure(result, 429, "TOO_MANY_REQUESTS");
    assert.equal(result.headers.get("Retry-After"), "60");
  }
  assert.deepEqual(keys, ["203.0.113.9", "203.0.113.9"]);
  assert.equal((await request("GET", "/health", { env: { LOGIN_RATE_LIMITER } })).status, 200);
});

test("one IPv6 network counts as one sender", () => {
  assert.equal(senderKey("203.0.113.9"), "203.0.113.9");
  assert.equal(senderKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2");
  assert.equal(senderKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2");
  assert.equal(senderKey("2001:db8::1"), "2001:db8:0:0");
  assert.equal(senderKey("::1"), "0:0:0:0");
});

test("a broken rate limiter or database never lets anyone in", async () => {
  const LOGIN_RATE_LIMITER = { limit: async () => { throw new Error("limiter down"); } };
  assertFailure(await tryLogin(1, PASSWORDS[1], { env: { LOGIN_RATE_LIMITER } }), 500, "INTERNAL_ERROR");
  assertFailure(await tryLogin(1, PASSWORDS[1], { env: { LOGIN_RATE_LIMITER: undefined } }), 500, "INTERNAL_ERROR");
  const lost = { prepare: (sql: string) => DB.prepare(sql), batch() { throw new Error("D1_ERROR: Network connection lost."); } };
  assertFailure(await tryLogin(1, PASSWORDS[1], { env: { DB: lost } }), 503, "DATABASE_UNAVAILABLE");
});
