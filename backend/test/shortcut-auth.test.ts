import assert from "node:assert/strict";
import { test } from "node:test";
import { bearer, issueToken, request, setToken } from "./auth-helpers.ts";
import { assertFailure, DB, failingDb, newBody, rows } from "./helpers.ts";

const register = (headers: Record<string, string>, changes = {}) =>
  request("POST", "/transactions", { headers, body: newBody(changes) });

test("each token registers transactions as its own user", async () => {
  const tokens = [await issueToken(1), await issueToken(2)];
  assert.match(tokens[0]!, /^hhx_[0-9a-f]{64}$/);
  assert.notEqual(tokens[0], tokens[1]);
  // Swapped paid_by: the registering user must come from the token alone.
  assert.equal((await register(bearer(tokens[0]!), { paid_by: 2 })).status, 201);
  assert.equal((await register({ authorization: `bearer ${tokens[1]}` }, { paid_by: 1 })).status, 201);
  assert.deepEqual((await rows()).map(({ user_id, paid_by }) => [user_id, paid_by]).sort(), [[1, 2], [2, 1]]);
});

test("invalid and malformed tokens are rejected", async () => {
  const token = await issueToken(1);
  const { results } = await DB.prepare("SELECT shortcut_token_hash FROM credentials WHERE user_id = 1").all<any>();
  const hash = results[0].shortcut_token_hash;
  for (const authorization of [
    "", "Bearer", "Bearer ", token, `Basic ${token}`, `Bearer  ${token}`, `Bearer ${token} x`,
    `Bearer ${token}, Bearer ${token}`, `Bearer ${token.toUpperCase()}`, `Bearer ${token.slice(0, -1)}`,
    `Bearer ${token}0`, `Bearer hhx_${"0".repeat(64)}`, `Bearer ${hash}`, `Bearer hhx_${hash}`, "Bearer null",
  ]) {
    assertFailure(await register({ Authorization: authorization }), 401, "UNAUTHORIZED");
  }
  assertFailure(await request("POST", `/transactions?token=${token}`, { body: newBody() }), 401, "UNAUTHORIZED");
  assert.deepEqual(await rows(), []);
});

test("rotation and revocation are immediate and independent", async () => {
  const [old, other] = [await issueToken(1), await issueToken(2)];
  const current = await issueToken(1);
  assertFailure(await register(bearer(old)), 401, "UNAUTHORIZED");
  assert.equal((await register(bearer(current))).status, 201);
  assert.equal((await register(bearer(other))).status, 201);
  await setToken(1, null);
  assertFailure(await register(bearer(current)), 401, "UNAUTHORIZED");
  assert.equal((await register(bearer(other))).status, 201);
});

test("only the hash of a token is stored", async () => {
  const token = await issueToken(1);
  const stored = JSON.stringify((await DB.prepare("SELECT * FROM credentials").all()).results);
  assert.ok(!stored.includes(token) && !stored.includes(token.slice(4)));
});

test("a token cannot use any endpoint except its two POST endpoints and /health", async () => {
  const headers = bearer(await issueToken(1));
  assert.equal((await request("GET", "/health", { headers })).status, 200);
  const id = crypto.randomUUID();
  for (const [method, path] of [
    ["GET", "/transactions"], ["PATCH", `/transactions/${id}`], ["DELETE", `/transactions/${id}`],
    ["PUT", `/transactions/${id}/split`], ["GET", "/push/key"], ["POST", "/push/subscriptions"],
    ["POST", `/transactions/${id}/restore`], ["GET", "/users"], ["GET", "/balances"],
    ["GET", "/settlements"], ["POST", "/settlements"], ["DELETE", `/settlements/${id}`],
    ["POST", `/settlements/${id}/restore`], ["POST", "/transactions/"], ["POST", "/unknown"],
    ["GET", "/transactions/prepare"], ["POST", "/transactions/prepare/"],
  ] as const) {
    assertFailure(await request(method, path, { headers }), 403, "FORBIDDEN");
  }
});

test("identity headers are ignored", async () => {
  const forged = { "X-User-Id": "2", "X-Auth-Source": "dashboard", userId: "2", authSource: "dashboard" };
  assertFailure(await register(forged), 401, "UNAUTHORIZED");
  const token = await issueToken(1);
  assert.equal((await register({ ...forged, ...bearer(token) })).status, 201);
  assert.equal((await rows())[0]!.user_id, 1);
  assertFailure(await request("GET", "/balances", { headers: { ...forged, ...bearer(token) } }), 403, "FORBIDDEN");
});

test("a database failure during verification denies access", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = { DB: failingDb(new Error("D1_ERROR: Network connection lost.")) };
  const headers = bearer(await issueToken(1));
  assertFailure(await request("POST", "/transactions", { headers, body: newBody(), env }), 503, "DATABASE_UNAVAILABLE");
});
