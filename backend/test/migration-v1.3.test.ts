import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { findProblems, migrationFiles, SCHEMA_QUERY, type SchemaObject } from "../scripts/migrate.ts";
import { env, populatedDatabase, read } from "./migration-helpers.ts";

const V12_FILES = ["0001_schema_v1.0.sql", "0002_soft_delete.sql", "0003_shared_finances.sql"];
const V13_FILES = [...V12_FILES, "0004_authentication.sql"];
const hex = (digit: string, length = 64) => `'${digit.repeat(length)}'`;

function v13() {
  const db = new DatabaseSync(":memory:");
  for (const file of V13_FILES) db.exec(read(file));
  db.exec("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')");
  return db;
}

function inserter(db: DatabaseSync, table: string, valid: Record<string, string>) {
  return (changes: object = {}) => {
    const row = { ...valid, ...changes };
    db.exec(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.values(row)})`);
  };
}

const CREDENTIAL = {
  user_id: "1", username: "'synthetic.one'", password_salt: hex("a", 32), password_verifier: hex("b"),
};

test("credentials enforces every rule", () => {
  const db = v13();
  const insert = inserter(db, "credentials", CREDENTIAL);
  insert({ shortcut_token_hash: hex("c") });
  assert.deepEqual(
    { ...db.prepare("SELECT failed_attempts, locked_until FROM credentials").get() },
    { failed_attempts: 0, locked_until: null },
  );
  const second = { user_id: "2", username: "'synthetic.two'" };
  const invalid: [object, RegExp][] = [
    [{ username: "'synthetic.two'" }, /UNIQUE/],
    [{ user_id: "9" }, /FOREIGN KEY/],
    [{ username: CREDENTIAL.username }, /UNIQUE/],
    [{ shortcut_token_hash: hex("c") }, /UNIQUE/],
    [{ shortcut_token_hash: "'hhx_raw'" }, /CHECK/],
    [{ failed_attempts: "-1" }, /CHECK/],
    ...["NULL", "'ab'", "'UPPER'", "'with space'", hex("a", 33)].map(
      (username): [object, RegExp] => [{ username }, /CHECK|NOT NULL/]),
    ...["NULL", hex("a", 31), hex("A", 32), hex("g", 32)].map(
      (password_salt): [object, RegExp] => [{ password_salt }, /CHECK|NOT NULL/]),
    ...["NULL", hex("a", 63), hex("A"), "'a plaintext password'"].map(
      (password_verifier): [object, RegExp] => [{ password_verifier }, /CHECK|NOT NULL/]),
  ];
  for (const [changes, error] of invalid) {
    const row = "username" in changes && changes.username === "'synthetic.two'" ? changes : { ...second, ...changes };
    assert.throws(() => insert(row), error, JSON.stringify(changes));
  }
  insert(second); // two accounts without a token may coexist
});

test("sessions enforces every rule", () => {
  const db = v13();
  inserter(db, "credentials", CREDENTIAL)();
  const insert = inserter(db, "sessions", {
    token_hash: hex("d"), user_id: "1", created_at: "'2026-01-01'", last_seen_at: "'2026-01-01'",
  });
  insert();
  insert({ token_hash: hex("e") }); // several devices
  const invalid: [object, RegExp][] = [
    [{}, /UNIQUE/],
    [{ token_hash: "NULL" }, /NOT NULL/], [{ token_hash: "'raw-token'" }, /CHECK/],
    [{ token_hash: hex("f"), user_id: "2" }, /FOREIGN KEY/], // a user without credentials
    [{ token_hash: hex("f"), user_id: "NULL" }, /NOT NULL/],
    [{ token_hash: hex("f"), created_at: "NULL" }, /NOT NULL/],
    [{ token_hash: hex("f"), last_seen_at: "NULL" }, /NOT NULL/],
    [{ token_hash: hex("f"), last_seen_at: "'2025-01-01'" }, /CHECK/],
  ];
  for (const [changes, error] of invalid) {
    assert.throws(() => insert(changes), error, JSON.stringify(changes));
  }
});

test("preflight rejects altered v1.3 schemas", () => {
  const objects = v13().prepare(SCHEMA_QUERY).all() as SchemaObject[];
  assert.deepEqual(findProblems(objects, V13_FILES), []);
  for (const [table, from, to] of [
    ["credentials", "username TEXT NOT NULL UNIQUE", "username TEXT NOT NULL"],
    ["credentials", "PRIMARY KEY REFERENCES users(user_id)", "PRIMARY KEY"],
    ["sessions", "REFERENCES credentials(user_id)", ""],
    ["sessions", "CHECK (last_seen_at >= created_at)", "CHECK (1)"],
  ] as const) {
    const altered = objects.map((object) => {
      if (object.name !== table) return object;
      assert.ok(object.sql?.includes(from), `${table}: ${from}`);
      return { ...object, sql: object.sql!.replace(from, to) };
    });
    assert.match(findProblems(altered, V13_FILES).join(), new RegExp(`^Different table ${table}`));
  }
  for (const table of ["credentials", "sessions"]) {
    const missing = objects.filter(({ name }) => name !== table);
    assert.deepEqual(findProblems(missing, V13_FILES), [`Missing table ${table}`]);
  }
});

// --- Real Wrangler migrations against temporary local databases ---

const SEED = `INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2');
  INSERT INTO transactions VALUES
    ('a', '2026-01-01T00:00:00.000Z', 1, 2, 'Café 🎉', 9007199254740991, NULL, NULL),
    ('b', '2026-01-02T00:00:00.000Z', 2, 1, 'Deleted', -500, '2026-01-03T00:00:00.000Z', 1);
  INSERT INTO settlements VALUES
    ('s', '2026-01-04T00:00:00.000Z', 2, 1, 3000, 'zelle', 1, '2026-01-05T00:00:00.000Z', NULL, NULL),
    ('d', '2026-01-04T00:00:00.000Z', 1, 2, 1, 'cash', 2, '2026-01-05T00:00:00.000Z', '2026-01-06T00:00:00.000Z', 2);`;
const TABLES = ["users", "transactions", "settlements"];

test("v1.2 to v1.3 preserves every existing record and definition", (t) => {
  const { state, query } = populatedDatabase(t, V12_FILES, SEED);
  const snapshot = () => [
    ...TABLES.map((table) => query(`SELECT * FROM ${table} ORDER BY 1`)),
    query("SELECT name, sql FROM sqlite_master WHERE name IN ('users', 'transactions', 'settlements') ORDER BY name"),
  ];
  const before = snapshot();
  assert.deepEqual(before.slice(0, 3).map((rows) => rows.length), [2, 2, 2]);
  const output = execFileSync(
    process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", state], { encoding: "utf8", env },
  );
  assert.match(output, /Pending migrations: 0004_authentication\.sql/);
  assert.match(output, /resulting schema verified/);
  // v1.4, applied in the same run, adds one column to transactions and nothing else to these tables.
  const [users, transactions, settlements, definitions] = snapshot();
  assert.deepEqual([users, settlements], [before[0], before[2]]);
  assert.deepEqual(transactions, before[1].map((row: any) => ({ ...row, user_1_percent: 50 })));
  const others = (rows: any[]) => rows.filter(({ name }) => name !== "transactions");
  assert.deepEqual(others(definitions), others(before[3]));
  assert.deepEqual(query("SELECT * FROM credentials"), []);
  assert.deepEqual(query("SELECT * FROM sessions"), []);
  assert.deepEqual(query("PRAGMA foreign_key_check"), []);
  assert.deepEqual(findProblems(query(SCHEMA_QUERY), migrationFiles()), []);
});

test("a failing v1.3 migration rolls back completely", (t) => {
  const { files, applyTestFiles, query } = populatedDatabase(t, V12_FILES, SEED);
  const before = [query(SCHEMA_QUERY), ...TABLES.map((table) => query(`SELECT * FROM ${table}`))];
  writeFileSync(join(files, V13_FILES[3]!), `${read(V13_FILES[3]!)}\nINSERT INTO missing_table VALUES (1);`);
  assert.notEqual(applyTestFiles().status, 0);
  assert.deepEqual([query(SCHEMA_QUERY), ...TABLES.map((table) => query(`SELECT * FROM ${table}`))], before);
  assert.deepEqual(query("SELECT name FROM d1_migrations ORDER BY id").map((row: any) => row.name), V12_FILES);
});
