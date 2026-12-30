import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  findProblems, migrationFiles, SCHEMA_QUERY, type SchemaObject,
} from "../scripts/migrate.ts";

const V1 = readFileSync("../database/schema.sql", "utf8");
const migration = (name: string) => readFileSync(`../database/migrations/${name}`, "utf8");

function objectsFrom(...sql: string[]): SchemaObject[] {
  const db = new DatabaseSync(":memory:");
  for (const statements of sql) db.exec(statements);
  const objects = db.prepare(SCHEMA_QUERY).all() as SchemaObject[];
  db.close();
  return objects;
}

test("preflight accepts fresh, v1.0 and migrated databases", () => {
  const files = migrationFiles();
  assert.deepEqual(findProblems([], []), []);
  assert.deepEqual(findProblems([{ type: "table", name: "_cf_KV", sql: "x" }], []), []);
  assert.deepEqual(findProblems(objectsFrom(V1), []), []);
  assert.deepEqual(findProblems(objectsFrom(V1.replace(/\n */g, "\n\t ")), []), []);
  for (let i = 1; i <= files.length; i++) {
    const applied = files.slice(0, i);
    assert.deepEqual(findProblems(objectsFrom(...applied.map(migration)), applied), []);
  }
});

test("baseline migration creates exactly the v1.0 schema", () => {
  assert.deepEqual(objectsFrom(migration("0001_schema_v1.0.sql")), objectsFrom(V1));
});

const incompatible: [name: string, from: string, to: string][] = [
  ["missing column", ",\n    amount_cents INTEGER NOT NULL", ""],
  ["extra column", "amount_cents INTEGER NOT NULL", "amount_cents INTEGER NOT NULL, note TEXT"],
  ["renamed column", "amount_cents", "amount"],
  ["wrong data type", "amount_cents INTEGER", "amount_cents REAL"],
  ["nullable column", "date_timestamp TEXT NOT NULL", "date_timestamp TEXT"],
  ["missing primary key", "transaction_id TEXT PRIMARY KEY NOT NULL", "transaction_id TEXT NOT NULL"],
  ["missing foreign key", " REFERENCES users(user_id)", ""],
  ["wrong foreign key action", "REFERENCES users(user_id)", "REFERENCES users(user_id) ON DELETE CASCADE"],
  ["missing CHECK", " CHECK (length(trim(merchant)) > 0)", ""],
  ["different CHECK", "> 0)", "> 1)"],
  ["missing UNIQUE", " UNIQUE", ""],
  ["missing STRICT", "amount_cents INTEGER NOT NULL\n) STRICT", "amount_cents INTEGER NOT NULL\n)"],
];
for (const [name, from, to] of incompatible) {
  test(`preflight rejects ${name}`, () => {
    assert.ok(V1.includes(from), "test setup must change the schema");
    const problems = findProblems(objectsFrom(V1.replace(from, to)), []);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /^Different table (users|transactions)\n/);
  });
}

test("preflight rejects missing and unexpected objects", () => {
  const users = V1.slice(0, V1.indexOf("CREATE TABLE transactions"));
  assert.deepEqual(findProblems(objectsFrom(users), []), ["Missing table transactions"]);
  assert.deepEqual(
    findProblems(objectsFrom(V1, "CREATE TABLE extra (x)"), []), ["Unexpected table extra"],
  );
  const trigger = "CREATE TRIGGER t AFTER INSERT ON users BEGIN SELECT 1; END";
  assert.deepEqual(findProblems(objectsFrom(V1, trigger), []), ["Unexpected trigger t"]);
});

test("preflight rejects history that disagrees with the files or schema", () => {
  const files = migrationFiles();
  const latest = objectsFrom(...files.map(migration));
  assert.match(findProblems(latest, [])[0]!, /^Different table transactions/);
  assert.match(findProblems(objectsFrom(V1), files)[0]!, /^Different table transactions/);
  assert.match(findProblems(latest, ["0001_other.sql"])[0]!, /^Migration history/);
  assert.match(findProblems(latest, [...files, "9999_newer.sql"])[0]!, /^Migration history/);
  assert.equal(findProblems([], files.slice(0, 1)).length, 2);
});

// The tests below run the real command against a temporary local D1 database.
function temporaryDatabase(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "household-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CI: "1", WRANGLER_HIDE_BANNER: "true" };
  const query = (sql: string) =>
    JSON.parse(execFileSync("node_modules/.bin/wrangler", [
      "d1", "execute", "household-expenses-db", "--local", "--persist-to", dir, "--json", `--command=${sql}`,
    ], { encoding: "utf8", env })).at(-1).results;
  const migrate = (...args: string[]) =>
    spawnSync(process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", dir, ...args], {
      encoding: "utf8", env,
    });
  return { query, migrate };
}

const ROWS = "SELECT * FROM transactions ORDER BY transaction_id";
const SEED = `
  INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2');
  INSERT INTO transactions VALUES
    ('a', '2026-01-01T00:00:00.000Z', 1, 'Café 🎉', 8450),
    ('b', '1999-01-01T00:00:00.000Z', 2, 'Refund', -1234),
    ('c', '2026-01-02T00:00:00.000Z', 1, 'Largest', 9007199254740991);`;

test("migrating a populated v1.0 database preserves every record", (t) => {
  const { query, migrate } = temporaryDatabase(t);
  query(V1 + SEED);
  const before = query(ROWS);
  const users = query("SELECT * FROM users");
  assert.equal(before.length, 3);

  const check = migrate("--check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Pending migrations: 0001_schema_v1\.0\.sql, 0002_soft_delete\.sql/);
  assert.deepEqual(query(ROWS), before); // --check changes nothing

  const result = migrate();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /resulting schema verified/);
  assert.deepEqual(query(ROWS), before.map((row: any) => (
    { ...row, paid_by: row.user_id, user_1_percent: 50, deleted_at: null, deleted_by: null }
  )));
  assert.deepEqual(query("SELECT * FROM users"), users);

  const again = migrate();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Pending migrations: none/);
});

test("migrating a fresh database initializes the full schema", (t) => {
  const { query, migrate } = temporaryDatabase(t);
  const result = migrate();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(findProblems(query(SCHEMA_QUERY), migrationFiles()), []);
});

test("an incompatible database is left untouched", (t) => {
  const { query, migrate } = temporaryDatabase(t);
  query(V1.replace(" CHECK (length(trim(merchant)) > 0)", "") + SEED);
  const before = [query(SCHEMA_QUERY), query(ROWS)];
  const result = migrate();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Incompatible --local database:\s+Different table transactions/);
  assert.deepEqual([query(SCHEMA_QUERY), query(ROWS)], before); // no d1_migrations table either
});

test("the command requires an explicit target", () => {
  for (const args of [[], ["--local", "--remote"]]) {
    const result = spawnSync(process.execPath, ["scripts/migrate.ts", ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /exactly one of --local or --remote/);
  }
});
