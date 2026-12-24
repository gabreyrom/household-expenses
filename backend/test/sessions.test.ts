import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { hashToken } from "../src/crypto.ts";
import {
  bearer, cookie, issueToken, login, me, request, SAME_ORIGIN, setPasswords, tryLogin,
} from "./auth-helpers.ts";
import { assertFailure, DB, newBody, newSettlement, rows } from "./helpers.ts";

const [SECOND, MINUTE, HOUR] = [1000, 60_000, 3_600_000];
const START = Date.parse("2026-12-24T12:00:00.000Z");
const stored = async () => (await DB.prepare("SELECT * FROM sessions ORDER BY created_at").all<any>()).results;

beforeEach(setPasswords);

test("a session gives full dashboard access as its own user", async () => {
  const token = await login(2);
  const { status, json } = await me(token);
  assert.equal(status, 200);
  assert.deepEqual([json.data.user_id, json.data.user_name], [2, "test-user-2"]);
  const headers = cookie(token);
  assert.equal((await request("POST", "/transactions", { headers, body: newBody({ paid_by: 1 }) })).status, 201);
  assert.equal((await rows())[0]!.user_id, 2);
  const settled = await request("POST", "/settlements", {
    headers, body: newSettlement(2, 1, "10", { confirmed_overpayment_cents: 1000 }),
  });
  assert.equal(settled.status, 201);
  assert.equal(settled.json.data.created_by, 2);
  for (const path of ["/transactions", "/settlements", "/users", "/balances"]) {
    assert.equal((await request("GET", path, { headers })).status, 200);
  }
});

test("only the hash of a session token is stored", async () => {
  const token = await login(1);
  const [session] = await stored();
  assert.equal(session.token_hash, await hashToken(token));
  assert.ok(!JSON.stringify(session).includes(token));
  assertFailure(await me(session.token_hash), 401, "UNAUTHORIZED"); // a stolen hash is useless
});

test("unknown and malformed session tokens are rejected", async () => {
  await login(1);
  for (const token of ["", "0".repeat(64), "undefined", "' OR 1=1 --"]) {
    assertFailure(await me(token), 401, "UNAUTHORIZED");
  }
  // Without the exact prefixed name it is not our cookie.
  const token = await login(1);
  for (const name of ["session", "__Secure-session", "__host-session", "x__Host-session"]) {
    const headers = { ...SAME_ORIGIN, Cookie: `${name}=${token}` };
    assertFailure(await request("GET", "/auth/me", { headers }), 401, "UNAUTHORIZED");
  }
});

// --- Expiration ---

test("inactivity ends a session after 24 hours", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const [used, unused] = [await login(1), await login(1)];
  t.mock.timers.setTime(START + 24 * HOUR - 1);
  assert.equal((await me(used)).status, 200);
  t.mock.timers.setTime(START + 24 * HOUR);
  assertFailure(await me(unused), 401, "UNAUTHORIZED");
  assert.equal((await me(used)).status, 200); // its activity started a new 24 hours
  t.mock.timers.setTime(START + 48 * HOUR - 1);
  assertFailure(await me(used), 401, "UNAUTHORIZED");
});

test("tracking activity shortens the inactivity limit by at most one minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const token = await login(1);
  t.mock.timers.setTime(START + 59 * SECOND);
  await me(token); // too soon to be saved
  assert.equal((await stored())[0].last_seen_at, new Date(START).toISOString());
  t.mock.timers.setTime(START + MINUTE);
  await me(token);
  assert.equal((await stored())[0].last_seen_at, new Date(START + MINUTE).toISOString());
  t.mock.timers.setTime(START + MINUTE + 24 * HOUR - 1);
  assert.equal((await me(token)).status, 200);
});

test("constant activity never extends the absolute limit of 7 days", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const token = await login(1);
  const end = START + 7 * 24 * HOUR;
  for (let time = START; time < end; time += 12 * HOUR) {
    t.mock.timers.setTime(time);
    const { status, json } = await me(token);
    assert.equal(status, 200);
    assert.equal(json.data.expires_at, new Date(end).toISOString());
  }
  t.mock.timers.setTime(end - 1);
  assert.equal((await me(token)).status, 200);
  t.mock.timers.setTime(end);
  assertFailure(await me(token), 401, "UNAUTHORIZED");
});

test("a login removes every expired session and keeps active ones", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  await login(1);
  t.mock.timers.setTime(START + 20 * HOUR);
  const active = await login(2);
  t.mock.timers.setTime(START + 24 * HOUR);
  await login(1);
  assert.equal((await stored()).length, 2);
  assert.equal((await me(active)).status, 200);
});

// --- Revocation ---

test("logout ends only the current device's session", async () => {
  const [phone, laptop, other] = [await login(1), await login(1), await login(2)];
  assert.equal(new Set([phone, laptop, other]).size, 3);
  const result = await request("POST", "/auth/logout", { headers: cookie(phone) });
  assert.equal(result.status, 200);
  assert.match(result.headers.get("Set-Cookie")!, /^__Host-session=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assertFailure(await me(phone), 401, "UNAUTHORIZED");
  assertFailure(await request("POST", "/auth/logout", { headers: cookie(phone) }), 401, "UNAUTHORIZED");
  assert.equal((await me(laptop)).status, 200);
  assert.equal((await me(other)).json.data.user_id, 2);
});

test("logging in again on a device replaces its old session", async () => {
  const [old, laptop] = [await login(1), await login(1)];
  assert.equal((await tryLogin(2, undefined, { headers: cookie(old) })).status, 200);
  assertFailure(await me(old), 401, "UNAUTHORIZED");
  assert.equal((await me(laptop)).status, 200);
});

// --- Ambiguous credentials ---

test("conflicting credentials are rejected even when each is valid", async () => {
  const [session, second, shortcut] = [await login(1), await login(1), await issueToken(1)];
  const both = { ...cookie(session), ...bearer(shortcut) };
  for (const headers of [
    both, { ...cookie(session), Authorization: "" }, { ...cookie(session), Authorization: "Bearer x" },
    { ...SAME_ORIGIN, Cookie: `__Host-session=${session}; __Host-session=${second}` },
    { ...SAME_ORIGIN, Cookie: `__Host-session=${session}; a=b;__Host-session=${session}` },
  ]) {
    assertFailure(await request("GET", "/auth/me", { headers }), 400, "AMBIGUOUS_CREDENTIALS");
    assertFailure(await request("POST", "/transactions", { headers, body: newBody() }), 400, "AMBIGUOUS_CREDENTIALS");
  }
  assert.deepEqual(await rows(), []);
  // Unrelated cookies are not credentials.
  const headers = { ...bearer(shortcut), Cookie: "theme=dark" };
  assert.equal((await request("POST", "/transactions", { headers, body: newBody() })).status, 201);
});

// --- CSRF ---

test("changes must come from the same origin", async () => {
  const token = await login(1);
  const Cookie = `__Host-session=${token}`;
  const rejected: Record<string, string>[] = [
    {}, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }, { "Sec-Fetch-Site": "none" },
    { "Sec-Fetch-Site": "" }, { Origin: "https://evil.example" }, { Origin: "null" }, { Origin: "" },
    { Origin: "http://localhost:9999" }, { Origin: "https://localhost" }, { Origin: "http://localhost.evil.example" },
    { "Sec-Fetch-Site": "same-origin", Origin: "https://evil.example" },
    { "Sec-Fetch-Site": "cross-site", Origin: "http://localhost" }, { Referer: "http://localhost/" },
  ];
  const id = crypto.randomUUID();
  for (const headers of rejected) {
    for (const [method, path] of [
      ["POST", "/transactions"], ["PATCH", `/transactions/${id}`], ["DELETE", `/transactions/${id}`],
      ["POST", "/settlements"], ["POST", "/auth/logout"],
    ] as const) {
      const result = await request(method, path, { headers: { ...headers, Cookie }, body: newBody() });
      assertFailure(result, 403, "CSRF_REJECTED");
    }
    for (const path of ["/auth/login/start", "/auth/login"]) { // login needs it even without a cookie
      assertFailure(await request("POST", path, { headers, body: {} }), 403, "CSRF_REJECTED");
    }
  }
  assert.deepEqual(await rows(), []);
  assert.equal((await me(token)).status, 200);
  const accepted: Record<string, string>[] = [{ "Sec-Fetch-Site": "same-origin" }, { Origin: "http://localhost" }];
  for (const headers of accepted) {
    const result = await request("POST", "/transactions", { headers: { ...headers, Cookie }, body: newBody() });
    assert.equal(result.status, 201);
  }
});

test("reads with a session are refused when another site sends them", async () => {
  const Cookie = `__Host-session=${await login(1)}`;
  const read = (headers: object) => request("GET", "/balances", { headers: { ...headers, Cookie } });
  for (const site of ["cross-site", "same-site"]) {
    assertFailure(await read({ "Sec-Fetch-Site": site }), 403, "CSRF_REJECTED");
  }
  assertFailure(await read({ Origin: "https://evil.example" }), 403, "CSRF_REJECTED");
  for (const headers of [{}, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }]) {
    assert.equal((await read(headers)).status, 200);
  }
});

test("Shortcut requests need no browser headers", async () => {
  const headers = bearer(await issueToken(1));
  assert.equal((await request("POST", "/transactions", { headers, body: newBody() })).status, 201);
});
