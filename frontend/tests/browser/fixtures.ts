import { type APIRequestContext, type BrowserContext, expect, type Page, test as base } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { derivePasswordKey, PASSWORD_ITERATIONS } from "../../../backend/src/password-key.ts";
import { createPasswordVerifier, secretKey } from "../../../backend/src/password-verifier.ts";

export { expect, type Page };

const BACKEND = resolve(import.meta.dirname, "../../../backend");
const MIGRATIONS = resolve(BACKEND, "../database/migrations");
const HMAC_KEY = "5".repeat(64);
const VAPID_KEYS = execFileSync(process.execPath, [join(BACKEND, "scripts/vapid-keys.ts")], { encoding: "utf8" });
export const PASSWORD = "synthetic test password";
export const USERNAME = "blue-heron";
const SALT = "1".repeat(32);

type Statement = [sql: string, ...values: unknown[]];
export type Expense = {
  id?: string; at?: string; by?: number; paid_by?: number; merchant?: string; cents?: number; percent?: number; deleted?: boolean;
};
export type Payment = {
  id?: string; at?: string; created?: string; from?: number; cents?: number; method?: string; deleted?: boolean;
};

export class Server {
  readonly url: string;
  readonly request: APIRequestContext;
  constructor(url: string, request: APIRequestContext) {
    this.url = url;
    this.request = request;
  }

  async sql(...statements: Statement[]): Promise<any[][]> {
    const results: any[][] = [];
    for (let i = 0; i < statements.length; i += 90) {
      const response = await this.request.post(`${this.url}/__test`, { data: statements.slice(i, i + 90) });
      if (!response.ok()) throw new Error(await response.text());
      results.push(...(await response.json()));
    }
    return results;
  }

  rows = async (table: "transactions" | "settlements" | "sessions" | "push_subscriptions") => (await this.sql([`SELECT * FROM ${table}`]))[0]!;

  expenses = (...items: Expense[]) => this.sql(...items.map((item): Statement => [
    "INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    item.id ?? randomUUID(), item.at ?? "2026-12-10T17:00:00.000Z", item.by ?? 1, item.paid_by ?? 1,
    item.merchant ?? "Target", item.cents ?? 1000,
    item.deleted ? "2026-12-11T00:00:00.000Z" : null, item.deleted ? 1 : null, item.percent ?? 50,
  ]));

  payments = (...items: Payment[]) => this.sql(...items.map((item): Statement => [
    "INSERT INTO settlements VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
    item.id ?? randomUUID(), item.at ?? "2026-12-10T17:00:00.000Z", item.from ?? 2, 3 - (item.from ?? 2),
    item.cents ?? 1000, item.method ?? "zelle", item.created ?? "2026-12-10T17:00:00.000Z",
    item.deleted ? "2026-12-11T00:00:00.000Z" : null, item.deleted ? 1 : null,
  ]));

  /** Addresses of the push messages since the last call. The test Worker never really sends them. */
  pushes = async (): Promise<string[]> => (await this.request.get(`${this.url}/__pushes`)).json();

  /** Gives this browser a real session, without repeating the slow password step in every test. */
  async signIn(context: BrowserContext, userId = 1) {
    const token = randomBytes(32).toString("hex");
    const now = new Date().toISOString();
    await this.sql(["INSERT INTO sessions VALUES (?, ?, ?, ?)", createHash("sha256").update(token).digest("hex"), userId, now, now]);
    await context.addCookies([
      { name: "__Host-session", value: token, url: this.url, secure: true, httpOnly: true, sameSite: "Strict" },
    ]);
  }
}

/** The real Worker, assets and headers over HTTPS, with its own temporary database. */
export const test = base.extend<{ server: Server; problems: string[] }, { started: Server }>({
  started: [async ({ playwright }, use, worker) => {
    const directory = mkdtempSync(join(tmpdir(), "duoexpenses-test-"));
    const port = 8900 + worker.parallelIndex;
    const config = JSON.parse(readFileSync(join(BACKEND, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    delete config.build; // "npm run test:browser" has just built it
    delete config.$schema;
    config.main = resolve(import.meta.dirname, "test-worker.ts");
    // Wrangler restarts whenever its assets change, even if only a file synchronizer touched them.
    cpSync(resolve(BACKEND, config.assets.directory), join(directory, "assets"), { recursive: true });
    config.assets.directory = join(directory, "assets");
    for (const { simple } of config.ratelimits) simple.limit = 1000;
    writeFileSync(join(directory, "wrangler.json"), JSON.stringify(config));
    writeFileSync(join(directory, ".dev.vars"), `PASSWORD_HMAC_KEY=${HMAC_KEY}\nLOGIN_SALT_KEY=${"6".repeat(64)}\nVAPID_KEYS=${VAPID_KEYS}\n`);
    const wrangler = spawn(join(BACKEND, "node_modules/.bin/wrangler"), [
      "dev", "--local-protocol", "https", "--port", String(port), "--inspector-port", String(9400 + worker.parallelIndex),
      "--config", join(directory, "wrangler.json"), "--persist-to", join(directory, "state"),
    ], { cwd: directory, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    let log = "";
    for (const stream of [wrangler.stdout, wrangler.stderr]) stream.on("data", (text) => { log += text; });

    const request = await playwright.request.newContext({ ignoreHTTPSErrors: true });
    const server = new Server(`https://localhost:${port}`, request);
    try {
      for (let i = 0; ; i++) {
        if (wrangler.exitCode !== null || i > 120) throw new Error(`The test server did not start:\n${log}`);
        if (await request.get(`${server.url}/health`).then((response) => response.ok(), () => false)) break;
        await new Promise((done) => setTimeout(done, 250));
      }
      for (const file of readdirSync(MIGRATIONS).sort()) {
        const sql = readFileSync(join(MIGRATIONS, file), "utf8").replace(/^--.*$/gm, "");
        await server.sql(...sql.split(";").filter((part) => part.trim()).map((part): Statement => [part]));
      }
      const key = await derivePasswordKey(PASSWORD, { salt: SALT, iterations: PASSWORD_ITERATIONS });
      const verifier = await createPasswordVerifier(await secretKey(HMAC_KEY), key);
      await server.sql(
        ["INSERT INTO users VALUES (1, 'Gabriel'), (2, 'Conner')"],
        ["INSERT INTO credentials (user_id, username, password_salt, password_verifier) VALUES (1, ?, ?, ?), (2, 'grey-otter', ?, ?)",
          USERNAME, SALT, verifier, SALT, verifier],
      );
      await use(server);
    } finally {
      await request.dispose();
      if (wrangler.exitCode === null) {
        const closed = new Promise((done) => wrangler.once("exit", done));
        wrangler.kill();
        await closed;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }, { scope: "worker", timeout: 60_000 }],

  server: async ({ started }, use) => {
    await started.sql(
      ["DELETE FROM transactions"], ["DELETE FROM settlements"], ["DELETE FROM sessions"], ["DELETE FROM push_subscriptions"],
      ["UPDATE credentials SET failed_attempts = 0, locked_until = NULL"],
    );
    await use(started);
  },

  // Every test also fails on script errors and security policy violations.
  problems: [async ({ page }, use) => {
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    page.on("console", (message) => {
      if (/Content.Security.Policy|Trusted ?Type|Refused to/i.test(message.text())) problems.push(message.text());
    });
    await use(problems);
    expect(problems).toEqual([]);
  }, { auto: true }],
});

/** Opens the application signed in, and waits until its data is shown. */
export async function openApp(page: Page, server: Server, { user = 1, tab = "home" } = {}) {
  await server.signIn(page.context(), user);
  await page.goto(`${server.url}/#${tab}`);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
}

export const sheet = (page: Page) => page.locator("dialog");
export const field = (page: Page, name: string) => sheet(page).locator(`[name=${name}]`);
export const notice = (page: Page) => page.locator("#notice");
export const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: true });
/** Lets a test decide what happens to one kind of request. */
export const isCall = (method: string, path: string) => (request: { method(): string; url(): string }) =>
  request.method() === method && new URL(request.url()).pathname === path;
