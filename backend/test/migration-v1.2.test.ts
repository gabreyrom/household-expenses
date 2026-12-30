import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { findProblems, migrationFiles, SCHEMA_QUERY, type SchemaObject } from "../scripts/migrate.ts";
import { env, populatedDatabase, read } from "./migration-helpers.ts";

const V11_FILES = ["0001_schema_v1.0.sql", "0002_soft_delete.sql"];
const V12_FILES = [...V11_FILES, "0003_shared_finances.sql"];

function v12() {
  const db = new DatabaseSync(":memory:");
  for (const file of V12_FILES) db.exec(read(file));
  db.exec("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')");
  return db;
}

// --- Constraints ---

test("transactions requires an existing payer and keeps earlier constraints", () => {
  const db = v12();
  const insert = (values: string) => db.exec(`INSERT INTO transactions VALUES (${values})`);
  insert("'ok', 't', 1, 2, 'M', -5, NULL, NULL");
  insert("'deleted', 't', 1, 2, 'M', 5, 't', 2");
  const invalid: [string, RegExp][] = [
    ["'a', 't', 1, NULL, 'M', 5, NULL, NULL", /NOT NULL constraint failed: transactions.paid_by/],
    ["'a', 't', 1, 9, 'M', 5, NULL, NULL", /FOREIGN KEY/],
    ["'a', 't', 9, 1, 'M', 5, NULL, NULL", /FOREIGN KEY/],
    ["'a', 't', 1, 1, 'M', 5, 't', 9", /FOREIGN KEY/],
    ["'a', 't', 1, 1, '  ', 5, NULL, NULL", /CHECK/],
    ["'a', 't', 1, 1, 'M', 5, 't', NULL", /CHECK/],
    ["'a', 't', 1, 1, 'M', 5, NULL, 1", /CHECK/],
    ["'a', 't', 1, 1, 'M', 5.5, NULL, NULL", /cannot store REAL/],
    ["'ok', 't', 1, 1, 'M', 5, NULL, NULL", /UNIQUE/],
  ];
  for (const [values, error] of invalid) assert.throws(() => insert(values), error, values);
});

test("settlements enforces every rule", () => {
  const db = v12();
  const valid = {
    settlement_id: "'s'", date_timestamp: "'t'", from_user_id: "2", to_user_id: "1", amount_cents: "1",
    payment_method: "'cash'", created_by: "1", created_at: "'t'", deleted_at: "NULL", deleted_by: "NULL",
  };
  const insert = (changes: object) => {
    const row = { ...valid, ...changes };
    db.exec(`INSERT INTO settlements (${Object.keys(row)}) VALUES (${Object.values(row)})`);
  };
  ["cash", "zelle", "venmo", "bank_transfer", "other"].forEach((method, i) =>
    insert({ settlement_id: `'${i}'`, payment_method: `'${method}'` }));
  insert({ settlement_id: "'deleted'", deleted_at: "'t'", deleted_by: "2" });
  const invalid: [object, RegExp][] = [
    [{ settlement_id: "NULL" }, /NOT NULL/], [{ settlement_id: "'1'" }, /UNIQUE/],
    [{ date_timestamp: "NULL" }, /NOT NULL/], [{ created_at: "NULL" }, /NOT NULL/],
    [{ from_user_id: "NULL" }, /NOT NULL/], [{ from_user_id: "9" }, /FOREIGN KEY/],
    [{ to_user_id: "NULL" }, /NOT NULL/], [{ to_user_id: "9" }, /FOREIGN KEY/],
    [{ created_by: "NULL" }, /NOT NULL/], [{ created_by: "9" }, /FOREIGN KEY/],
    [{ to_user_id: "2" }, /CHECK/],
    [{ amount_cents: "0" }, /CHECK/], [{ amount_cents: "-1" }, /CHECK/], [{ amount_cents: "1.5" }, /REAL/],
    [{ payment_method: "'check'" }, /CHECK/], [{ payment_method: "'CASH'" }, /CHECK/],
    [{ payment_method: "NULL" }, /NOT NULL/],
    [{ deleted_at: "'t'" }, /CHECK/], [{ deleted_by: "1" }, /CHECK/],
    [{ deleted_at: "'t'", deleted_by: "9" }, /FOREIGN KEY/],
  ];
  for (const [changes, error] of invalid) {
    assert.throws(() => insert(changes), error, JSON.stringify(changes));
  }
});

// --- Preflight ---

test("preflight rejects altered v1.2 schemas", () => {
  const objects = v12().prepare(SCHEMA_QUERY).all() as SchemaObject[];
  assert.deepEqual(findProblems(objects, V12_FILES), []);
  const changes: [table: string, from: string, to: string][] = [
    ["transactions", "paid_by INTEGER NOT NULL", "paid_by INTEGER"],
    ["transactions", "paid_by INTEGER NOT NULL REFERENCES users(user_id)", "paid_by INTEGER NOT NULL"],
    ["transactions", "CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))", "CHECK (1)"],
    ["transactions", ") STRICT", ")"],
    ["settlements", " CHECK (amount_cents > 0)", ""],
    ["settlements", "CHECK (from_user_id != to_user_id)", "CHECK (1)"],
    ["settlements", ", 'other'", ""],
    ["settlements", "created_at TEXT NOT NULL,", ""],
    ["settlements", "created_by INTEGER NOT NULL REFERENCES users(user_id)", "created_by INTEGER NOT NULL"],
    ["settlements", "CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))", "CHECK (1)"],
  ];
  for (const [table, from, to] of changes) {
    const altered = objects.map((object) => {
      if (object.name !== table) return object;
      assert.ok(object.sql?.includes(from), `${table}: ${from}`);
      return { ...object, sql: object.sql!.replace(from, to) };
    });
    const problems = findProblems(altered, V12_FILES);
    assert.equal(problems.length, 1, from);
    assert.match(problems[0]!, new RegExp(`^Different table ${table}`));
  }
  const missing = objects.filter(({ name }) => name !== "settlements");
  assert.deepEqual(findProblems(missing, V12_FILES), ["Missing table settlements"]);
  assert.notDeepEqual(findProblems(objects, V11_FILES), []); // v1.2 tables, v1.1 history
});

// --- Real Wrangler migrations against temporary local databases ---

const SEED = `INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2');
  INSERT INTO transactions VALUES
    ('a', '2026-01-01T00:00:00.000Z', 1, 'Café 🎉', 9007199254740991, NULL, NULL),
    ('b', '1999-01-01T00:00:00.000Z', 2, 'Refund', -1234, NULL, NULL),
    ('c', '2026-01-02T00:00:00.000Z', 2, 'Deleted', 500, '2026-01-03T00:00:00.000Z', 1);`;
const ROWS = "SELECT * FROM transactions ORDER BY transaction_id";

test("v1.1 to v1.2 preserves active and deleted records", (t) => {
  const { state, query } = populatedDatabase(t, V11_FILES, SEED);
  const before = query(ROWS);
  assert.equal(before.length, 3);
  const output = execFileSync(
    process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", state], { encoding: "utf8", env },
  );
  assert.match(output, /Pending migrations: 0003_shared_finances\.sql/);
  assert.match(output, /resulting schema verified/);
  assert.deepEqual(query(ROWS), before.map((row: any) => ({ ...row, paid_by: row.user_id, user_1_percent: 50 })));
  assert.deepEqual(query("PRAGMA foreign_key_check"), []);
  assert.deepEqual(query("SELECT * FROM settlements"), []);
  assert.deepEqual(findProblems(query(SCHEMA_QUERY), migrationFiles()), []);
});

test("a failing v1.2 migration rolls back completely", (t) => {
  const { files, applyTestFiles, query } = populatedDatabase(t, V11_FILES, SEED);
  const before = [query(SCHEMA_QUERY), query(ROWS)];
  writeFileSync(join(files, V12_FILES[2]!), `${read(V12_FILES[2]!)}\nINSERT INTO missing_table VALUES (1);`);
  assert.notEqual(applyTestFiles().status, 0);
  assert.deepEqual([query(SCHEMA_QUERY), query(ROWS)], before);
  assert.deepEqual(query("SELECT name FROM d1_migrations ORDER BY id").map((row: any) => row.name), V11_FILES);
});
