import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, beforeEach } from "node:test";
import type { Hono } from "hono";
import { getPlatformProxy } from "wrangler";
import { createApp } from "../src/app.ts";
import type { AppEnv } from "../src/http.ts";

// In-memory D1: never reads or writes .wrangler/state or the remote database.
const proxy = await getPlatformProxy<Env>({ persist: false, remoteBindings: false });
export const { DB } = proxy.env;
after(() => proxy.dispose());

const migrations = "../database/migrations";
for (const file of readdirSync(migrations).sort()) {
  const statements = readFileSync(`${migrations}/${file}`, "utf8")
    .replace(/^--.*$/gm, "") // comments may contain semicolons
    .split(";");
  await DB.batch(statements.filter((sql) => sql.trim()).map((sql) => DB.prepare(sql)));
}
await DB.prepare("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')").run();
beforeEach(async () => {
  await DB.batch(["transactions", "settlements", "push_subscriptions"].map((table) => DB.prepare(`DELETE FROM ${table}`)));
});

/** Like the real one, but the test can wait for the work that continues after a response. */
export function executionContext() {
  const work: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => { work.push(promise); }, passThroughOnException() {} };
  return { context: context as unknown as ExecutionContext, finished: () => Promise.all(work) };
}

// Test-only identity: the real application, with this instead of authentication.
// null means an identity whose source is missing.
export const appAs = (userId: number, authSource: "dashboard" | "shortcut" | null = "shortcut") =>
  createApp(async (c, next) => {
    c.set("userId", userId);
    c.set("authSource", authSource ?? undefined);
    await next();
  });

export const newBody = (changes: object = {}) => ({
  transaction_id: crypto.randomUUID() as string,
  date_timestamp: "2026-12-23T22:30:00Z",
  paid_by: 1,
  merchant: "Target",
  amount: "84.50",
  ...changes,
});

export async function post(
  app: Hono<AppEnv>,
  body: unknown,
  { db = DB, headers = {} }: { db?: D1Database; headers?: Record<string, string> } = {},
) {
  const { context, finished } = executionContext();
  const response = await app.request(
    "/transactions",
    { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) },
    { DB: db }, context,
  );
  await finished();
  return { status: response.status, json: (await response.json()) as any };
}

export const rows = async () =>
  (await DB.prepare(
    "SELECT transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents FROM transactions",
  ).all()).results;

export function assertFailure(result: Awaited<ReturnType<typeof post>>, status: number, code: string) {
  assert.equal(result.status, status);
  assert.deepEqual(Object.keys(result.json), ["success", "error"]);
  assert.equal(result.json.success, false);
  assert.equal(result.json.error.code, code);
  assert.deepEqual(Object.keys(result.json.error), ["code", "message"]);
}

export const failingDb = (error: unknown) =>
  ({ prepare() { throw error; } }) as unknown as D1Database;

export const dashboard = (userId: number) => appAs(userId, "dashboard");

/** Any request, for example call(dashboard(1), "GET", "/users"). */
export async function call(
  app: Hono<AppEnv>, method: string, path: string, body?: unknown, db: D1Database = DB,
) {
  const { context, finished } = executionContext();
  const response = await app.request(
    path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) }, { DB: db }, context,
  );
  await finished();
  return { status: response.status, json: (await response.json()) as any, headers: response.headers };
}

export const expectStatus = async (status: number, request: ReturnType<typeof call>) => {
  const result = await request;
  assert.equal(result.status, status, JSON.stringify(result.json));
  return result.json.data;
};

export async function send(
  app: Hono<AppEnv>,
  action: "delete" | "restore",
  id: string,
  { db = DB, headers = {} }: { db?: D1Database; headers?: Record<string, string> } = {},
) {
  const [method, path] = action === "delete"
    ? ["DELETE", `/transactions/${id}`]
    : ["POST", `/transactions/${id}/restore`];
  const response = await app.request(path, { method, headers }, { DB: db });
  return { status: response.status, json: (await response.json()) as any };
}

export const deletionState = (id: string) =>
  DB.prepare("SELECT deleted_at, deleted_by FROM transactions WHERE transaction_id = ?")
    .bind(id).first<{ deleted_at: string | null; deleted_by: number | null }>();

export async function register(userId = 1, changes: object = {}) {
  const body = newBody(changes);
  assert.equal((await post(appAs(userId), body)).status, 201);
  return body;
}

// --- Finances ---

/** Registers an expense and returns its ID. */
export const spend = async (paid_by: number, amount: string, registeredBy = paid_by): Promise<string> =>
  (await expectStatus(201, call(dashboard(registeredBy), "POST", "/transactions", newBody({ paid_by, amount }))))
    .transaction_id;

export const newSettlement = (from: number, to: number, amount: string, changes: object = {}) => ({
  settlement_id: crypto.randomUUID() as string,
  date_timestamp: "2026-12-24T18:00:00Z",
  from_user_id: from,
  to_user_id: to,
  amount,
  payment_method: "cash",
  ...changes,
});

export const settle = (body: object, app = dashboard(1), db = DB) => call(app, "POST", "/settlements", body, db);

export const getBalances = () => expectStatus(200, call(dashboard(1), "GET", "/balances"));

/** Settlements as stored, in registration order. */
export const settlementRows = async () =>
  (await DB.prepare("SELECT * FROM settlements ORDER BY created_at, settlement_id").all<any>()).results;

/** Checks a 409 that asks for confirmation, and returns its details. */
export function assertWarning(result: Awaited<ReturnType<typeof call>>, code: string) {
  assert.equal(result.status, 409, JSON.stringify(result.json));
  assert.equal(result.json.error.code, code);
  return result.json.error.details;
}
