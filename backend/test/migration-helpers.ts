import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export const read = (name: string) => readFileSync(`../database/migrations/${name}`, "utf8");

export const env = { ...process.env, CI: "1", WRANGLER_HIDE_BANNER: "true" };
const DATABASE = "household-expenses-db";

/** A temporary local database with these migrations really applied by Wrangler, plus data. */
export function populatedDatabase(t: TestContext, migrations: string[], seed: string) {
  const dir = mkdtempSync(join(tmpdir(), "household-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = join(dir, "migrations");
  mkdirSync(files);
  for (const name of migrations) cpSync(`../database/migrations/${name}`, join(files, name));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "test", compatibility_date: "2026-12-01",
    d1_databases: [{ binding: "DB", database_name: DATABASE,
      database_id: readFileSync("wrangler.jsonc", "utf8").match(/"database_id": "(.+?)"/)![1],
      migrations_dir: files }],
  }));
  const state = join(dir, "state");
  const wrangler = (...args: string[]) =>
    spawnSync("node_modules/.bin/wrangler", ["d1", ...args, "--local", "--persist-to", state, "--config", config],
      { encoding: "utf8", env });
  const applyTestFiles = () => wrangler("migrations", "apply", DATABASE);
  const query = (sql: string) => {
    const result = wrangler("execute", DATABASE, "--json", `--command=${sql}`);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout).at(-1).results;
  };
  assert.equal(applyTestFiles().status, 0);
  query(seed);
  return { files, state, applyTestFiles, query };
}
