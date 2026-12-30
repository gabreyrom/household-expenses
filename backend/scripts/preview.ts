// Serves the real application with synthetic data and a new temporary database.
// Usage: npm run preview [-- --port 8790 --local-protocol https]
// Never reads backend/.dev.vars, .wrangler/state or the remote database.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomHex } from "../src/crypto.ts";
import { setPasswordSql } from "./credentials.ts";

const BACKEND = join(import.meta.dirname, "..");
const PASSWORD = "synthetic preview password";
const directory = mkdtempSync(join(tmpdir(), "duoexpenses-preview-"));
const state = join(directory, "state");
const configFile = join(directory, "wrangler.json");
const wrangler = join(BACKEND, "node_modules/.bin/wrangler");
const run = (command: string, args: string[]) =>
  execFileSync(command, args, { cwd: BACKEND, stdio: "pipe", env: { ...process.env, CI: "1" } });

const config = JSON.parse(readFileSync(join(BACKEND, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
delete config.build;
delete config.$schema;
config.main = join(BACKEND, config.main);
const built = resolve(BACKEND, config.assets.directory);
config.assets.directory = join(directory, "assets");
writeFileSync(configFile, JSON.stringify(config));
const secret = randomHex(32);
const vapidKeys = run(process.execPath, ["scripts/vapid-keys.ts"]).toString();
writeFileSync(join(directory, ".dev.vars"),
  `PASSWORD_HMAC_KEY=${secret}\nLOGIN_SALT_KEY=${randomHex(32)}\nVAPID_KEYS=${vapidKeys}\n`);

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const expenses: [merchant: string, cents: number, paidBy: number, percent: number][] = [
  ["Trader Joe''s", 8450, 1, 50], ["Whole Foods", 10000, 2, 70], ["Target", 6425, 1, 100],
  ["CVS", -1999, 1, 50], ["Duane Reade", 1201, 2, 50],
];
const seed = `INSERT INTO users VALUES (1, 'Gabriel'), (2, 'Conner');
  INSERT INTO transactions (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents, user_1_percent) VALUES
  ${expenses.map(([merchant, cents, paidBy, percent], i) =>
    `('${crypto.randomUUID()}', '${daysAgo(i)}', ${paidBy}, ${paidBy}, '${merchant}', ${cents}, ${percent})`).join(", ")};
  ${await setPasswordSql(1, "preview-one", PASSWORD, secret)}
  ${await setPasswordSql(2, "preview-two", PASSWORD, secret)}`;

try {
  run("npm", ["run", "build", "--prefix", "../frontend"]);
  cpSync(built, config.assets.directory, { recursive: true });
  run(process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", state]);
  run(wrangler, ["d1", "execute", "household-expenses-db", "--local", "--persist-to", state, "--config", configFile, "--command", seed]);
  console.log(`\nSign in as preview-one (Gabriel) or preview-two (Conner), password: ${PASSWORD}\n`);
  const server = spawn(wrangler, ["dev", "--port", "8790", "--config", configFile, "--persist-to", state, ...process.argv.slice(2)],
    { cwd: directory, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.kill(signal));
  await new Promise((done) => server.once("exit", done));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
