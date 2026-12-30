import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  app, bearer, cookie, issueToken, login, passwordKey, PASSWORDS, request, SAME_ORIGIN, SECRETS, setPasswords,
  tryLogin,
} from "./auth-helpers.ts";
import { assertFailure, DB, failingDb, newBody, newSettlement, rows } from "./helpers.ts";

beforeEach(setPasswords);

// [endpoint, no credential, Shortcut, dashboard]; without the last, any status other than a denial.
const MATRIX: [endpoint: string, anonymous: number, shortcut: number, dashboard?: number][] = [
  ["GET /health", 200, 200],
  ["POST /auth/login/start", 403, 403], // without browser headers: CSRF
  ["POST /auth/login", 403, 403],
  ["POST /auth/logout", 401, 403],
  ["GET /auth/me", 401, 403],
  ["POST /transactions/prepare", 401, 200, 403],
  ["POST /transactions", 401, 400], // 400: allowed in, but the body is empty
  ["GET /transactions", 401, 403],
  ["PATCH /transactions/:id", 401, 403],
  ["PUT /transactions/:id/split", 401, 403],
  ["DELETE /transactions/:id", 401, 403],
  ["POST /transactions/:id/restore", 401, 403],
  ["GET /users", 401, 403],
  ["GET /balances", 401, 403],
  ["POST /settlements", 401, 403],
  ["GET /settlements", 401, 403],
  ["DELETE /settlements/:id", 401, 403],
  ["POST /settlements/:id/restore", 401, 403],
  ["GET /push/key", 401, 403],
  ["POST /push/subscriptions", 401, 403],
  ["POST /push/subscriptions/sync", 401, 403],
  ["DELETE /push/subscriptions", 401, 403],
];

test("every registered endpoint is in the authorization matrix and obeys it", async () => {
  const registered = new Set(
    app.routes.filter(({ method }) => method !== "ALL").map(({ method, path }) => `${method} ${path}`),
  );
  assert.deepEqual([...registered].sort(), MATRIX.map(([endpoint]) => endpoint).sort());

  const shortcut = bearer(await issueToken(1));
  for (const [endpoint, anonymous, viaShortcut, viaDashboard] of MATRIX) {
    const [method, path] = endpoint.replace(":id", crypto.randomUUID()).split(" ") as [string, string];
    assert.equal((await request(method, path)).status, anonymous, `${endpoint} anonymous`);
    assert.equal((await request(method, path, { headers: shortcut })).status, viaShortcut, `${endpoint} Shortcut`);
    const session = cookie(await login(1)); // a new one each time, because one endpoint logs out
    const { status } = await request(method, path, { headers: session });
    if (viaDashboard) assert.equal(status, viaDashboard, `${endpoint} dashboard`);
    else assert.ok(![401, 403].includes(status), `${endpoint} dashboard: ${status}`);
  }
});

test("unknown paths and methods are denied before anything else", async () => {
  for (const [method, path] of [
    ["GET", "/"], ["GET", "/nothing"], ["POST", "/health"], ["GET", "/health/"], ["GET", "//health"],
    ["GET", "/HEALTH"], ["GET", "/auth/login"], ["PUT", "/transactions"], ["OPTIONS", "/transactions"],
    ["GET", "/%62alances"],
  ] as const) {
    assertFailure(await request(method, path), 401, "UNAUTHORIZED");
  }
  assertFailure(await request("GET", "/nothing", { headers: cookie(await login(1)) }), 404, "NOT_FOUND");
});

test("every response, including errors, is uncacheable and hardened, without CORS access", async (t) => {
  t.mock.method(console, "error", () => {});
  const session = cookie(await login(1));
  const responses = {
    200: await request("GET", "/balances", { headers: session }),
    400: await request("POST", "/transactions", { headers: session, body: "{" }),
    401: await request("GET", "/balances", { headers: { Origin: "https://evil.example" } }),
    403: await request("GET", "/balances", { headers: { ...session, Origin: "https://evil.example" } }),
    404: await request("GET", "/nothing", { headers: session }),
    413: await request("POST", "/transactions", { headers: session, body: "x".repeat(20_000) }),
    500: await request("GET", "/balances", { headers: session, env: { DB: failingDb(new Error("x")) } }),
  };
  for (const [status, { status: actual, headers }] of Object.entries(responses)) {
    assert.equal(actual, Number(status));
    assert.equal(headers.get("Cache-Control"), "no-store", status);
    assert.equal(headers.get("Content-Security-Policy"), "default-src 'none'; frame-ancestors 'none'");
    assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(headers.get("X-Frame-Options"), "DENY");
    assert.equal(headers.get("Referrer-Policy"), "no-referrer");
    assert.match(headers.get("Strict-Transport-Security")!, /max-age=\d{7,}/);
    assert.equal(headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(headers.get("Access-Control-Allow-Credentials"), null);
  }
});

test("plain HTTP is refused except on this computer", async () => {
  const headers = bearer(await issueToken(1));
  for (const [origin, status] of [
    ["http://household.example", 403], ["http://localhost.evil.example", 403],
    ["https://household.example", 201], ["http://localhost:8787", 201], ["http://127.0.0.1:8787", 201],
  ] as const) {
    const result = await request("POST", `${origin}/transactions`, { headers, body: newBody() });
    assert.equal(result.status, status, origin);
  }
});

test("body limits are 1 KiB for authentication and 16 KiB elsewhere, exactly", async (t) => {
  t.mock.method(console, "error", () => {});
  const session = cookie(await login(1));
  const padded = (body: object, size: number) => JSON.stringify(body).padEnd(size, " ");
  const send = (path: string, body: string) => request("POST", path, { headers: session, body });
  assert.equal((await send("/transactions", padded(newBody(), 16_384))).status, 201);
  assertFailure(await send("/transactions", padded(newBody(), 16_385)), 413, "BODY_TOO_LARGE");
  assert.equal((await send("/auth/login/start", padded({ username: "nobody" }, 1024))).status, 200);
  for (const path of ["/auth/login/start", "/auth/login"]) {
    assertFailure(await send(path, padded({ username: "nobody" }, 1025)), 413, "BODY_TOO_LARGE");
  }
  // A declared size is refused without reading the body.
  const headers = { ...session, "Content-Length": "99999999" };
  assertFailure(await request("POST", "/transactions", { headers, body: "{}" }), 413, "BODY_TOO_LARGE");
  // The largest legitimate request, 100 confirmed duplicates, still fits.
  const confirmed_duplicate_ids = Array.from({ length: 100 }, () => crypto.randomUUID());
  const settlement = newSettlement(2, 1, "5", { confirmed_duplicate_ids, confirmed_overpayment_cents: 500 });
  assert.equal((await send("/settlements", JSON.stringify(settlement))).status, 201);
  // Without a credential, the size does not matter.
  assertFailure(await request("POST", "/transactions", { body: "x".repeat(20_000) }), 401, "UNAUTHORIZED");
  assert.equal((await rows()).length, 1);
});

test("logs contain only predefined codes, never credentials, finances or error details", async (t) => {
  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...values: unknown[]) => { logged.push(values.map(String).join(" ")); });
  }
  const token = await login(1);
  const shortcut = await issueToken(1);
  const session = cookie(token);
  const key = await passwordKey(PASSWORDS[1]!, "1".repeat(32));
  const id = crypto.randomUUID();
  const responses: string[] = [];
  const send = async (...parameters: Parameters<typeof request>) =>
    responses.push(JSON.stringify((await request(...parameters)).json));

  for (const message of [
    `D1_ERROR: near "SecretShop": syntax error ${key} ${token}`, `boom ${shortcut} ${PASSWORDS[1]}`,
    "D1_ERROR: Network connection lost. SecretShop",
  ]) {
    const env = { DB: failingDb(new Error(message)) };
    await send("GET", "/transactions?merchant=SecretShop", { headers: session, env });
    await send("POST", "/transactions", { headers: bearer(shortcut), body: newBody({ merchant: "SecretShop" }), env });
    await send("POST", "/auth/login", { headers: SAME_ORIGIN, body: { username: "synthetic.1", password_key: key }, env });
    await send("GET", "/health", { env });
    // Past authentication, so that a private route itself fails.
    const failsLater = { prepare: (sql: string) => {
      if (sql.includes("sessions")) return DB.prepare(sql);
      throw new Error(message);
    } };
    await send("PATCH", `/transactions/${id}`, { headers: session, body: { merchant: "SecretShop" }, env: { DB: failsLater } });
    await send("GET", "/transactions?merchant=SecretShop", { headers: session, env: { DB: failsLater } });
  }
  await tryLogin(1, "synthetic wrong password");
  await tryLogin(1, undefined, { env: { PASSWORD_HMAC_KEY: "" } });
  await tryLogin(1, undefined, { env: { LOGIN_RATE_LIMITER: { limit: async () => ({ success: false }) } } });

  const allowed = new Set([
    "DATABASE_ERROR", "DATABASE_UNAVAILABLE", "UNEXPECTED_ERROR", "HEALTH_CHECK_FAILED",
    "LOGIN_FAILED", "LOGIN_RATE_LIMITED", "AUTH_NOT_CONFIGURED",
  ]);
  const seen = new Set<string>();
  for (const line of logged) {
    const match = line.match(/^([A-Z_]+) (GET|POST|PATCH|DELETE) (\/[a-z/:*]*)$/);
    assert.ok(match && allowed.has(match[1]!), `Unexpected log line: ${line}`);
    seen.add(match[1]!);
  }
  assert.deepEqual([...seen].sort(), [...allowed].sort());
  assert.ok(logged.includes("DATABASE_ERROR PATCH /transactions/:id"), logged.join("\n"));
  for (const secret of [key, token, shortcut, PASSWORDS[1]!, "SecretShop", "synthetic.1", id, ...Object.values(SECRETS)]) {
    for (const text of [...logged, ...responses]) assert.ok(!text.includes(secret), text);
  }
});

test("error responses never reveal stored financial data", async () => {
  const headers = cookie(await login(1));
  await request("POST", "/transactions", { headers, body: newBody({ merchant: "SecretShop", amount: "777.77" }) });
  const shortcut = bearer(await issueToken(2));
  const transaction_id = (await rows())[0]!.transaction_id;
  for (const attempt of [
    await request("GET", "/transactions"), await request("GET", "/transactions", { headers: shortcut }),
    await request("GET", "/balances", { headers: shortcut }),
    await request("DELETE", `/transactions/${transaction_id}`, { headers: shortcut }),
    await request("POST", "/transactions", { headers: shortcut, body: newBody({ transaction_id }) }), // conflict
  ]) {
    assert.ok(attempt.status >= 400);
    assert.doesNotMatch(JSON.stringify(attempt.json), /SecretShop|777|test-user/);
  }
});
