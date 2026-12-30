import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { findProblems, migrationFiles, SCHEMA_QUERY, type SchemaObject } from "../scripts/migrate.ts";
import { BALANCES_CTE } from "../src/balances.ts";
import { env, populatedDatabase, read } from "./migration-helpers.ts";

const V13_FILES = ["0001_schema_v1.0.sql", "0002_soft_delete.sql", "0003_shared_finances.sql", "0004_authentication.sql"];
const V14 = "0005_splits_and_push.sql";
const V14_FILES = [...V13_FILES, V14];

/** The balance calculation of v1.3, copied unchanged from its last commit. */
const V13_BALANCES = `
  ledger AS (
    SELECT user_id,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions
        WHERE deleted_at IS NULL AND paid_by = users.user_id) AS paid,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM settlements
        WHERE deleted_at IS NULL AND from_user_id = users.user_id) AS sent,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM settlements
        WHERE deleted_at IS NULL AND to_user_id = users.user_id) AS received
    FROM users
  ),
  household AS (SELECT SUM(paid) AS total FROM ledger),
  shares AS (
    SELECT ledger.*, total,
      CASE user_id WHEN 1 THEN total - total / 2 ELSE total / 2 END AS share
    FROM ledger, household
  ),
  balances AS (SELECT *, paid - share + sent - received AS balance FROM shares)`;
const figures = (cte: string) => `WITH ${cte} SELECT user_id, total, paid, share, sent, received, balance FROM balances ORDER BY user_id`;

function database(files = V14_FILES) {
  const db = new DatabaseSync(":memory:");
  for (const file of files) db.exec(read(file));
  db.exec("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')");
  return db;
}

test("the split and subscription rules are enforced by the database", () => {
  const db = database();
  // Exactly what v1.3 code runs, so it keeps working after the migration.
  const insert = (id: string, columns = "", values = "") => db.exec(
    `INSERT INTO transactions (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents${columns})
     VALUES ('${id}', 't', 1, 1, 'Shop', 100${values})`);
  insert("default");
  assert.equal(db.prepare("SELECT user_1_percent FROM transactions").get()!.user_1_percent, 50);
  for (let percent = 0; percent <= 100; percent += 5) insert(`p${percent}`, ", user_1_percent", `, ${percent}`);
  for (const value of ["-5", "105", "52", "NULL", "'x'", "50.5"]) {
    assert.throws(() => insert("bad", ", user_1_percent", `, ${value}`), /CHECK|NOT NULL|cannot store/, value);
  }
  const subscribe = (changes: object = {}) => {
    const row = {
      endpoint: "'https://web.push.apple.com/a'", user_id: "1", session_hash: `'${"a".repeat(64)}'`,
      p256dh: `'${"B".repeat(87)}'`, auth: `'${"c".repeat(22)}'`, created_at: "'t'", ...changes,
    };
    db.exec(`INSERT INTO push_subscriptions (${Object.keys(row)}) VALUES (${Object.values(row)})`);
  };
  subscribe(); // no session with this hash exists: it may have expired
  for (const [changes, error] of [
    [{}, /UNIQUE/], [{ endpoint: "'http://a.example'" }, /CHECK/], [{ endpoint: "NULL" }, /NOT NULL/],
    [{ endpoint: "'https://b'", user_id: "9" }, /FOREIGN KEY/],
    [{ endpoint: "'https://b'", session_hash: "'raw-token'" }, /CHECK/],
    [{ endpoint: "'https://b'", p256dh: "'short'" }, /CHECK/], [{ endpoint: "'https://b'", auth: "'short'" }, /CHECK/],
  ] as [object, RegExp][]) assert.throws(() => subscribe(changes), error, JSON.stringify(changes));
});

test("preflight accepts v1.3 and v1.4, and rejects altered v1.4 schemas", () => {
  const objectsOf = (files: string[]) => database(files).prepare(SCHEMA_QUERY).all() as SchemaObject[];
  assert.deepEqual(findProblems(objectsOf(V13_FILES), V13_FILES), []);
  const objects = objectsOf(V14_FILES);
  assert.deepEqual(findProblems(objects, V14_FILES), []);
  assert.notDeepEqual(findProblems(objects, V13_FILES), []);
  for (const [table, from, to] of [
    ["transactions", "DEFAULT 50", "DEFAULT 55"], ["transactions", "AND user_1_percent % 5 = 0", ""],
    ["push_subscriptions", "REFERENCES users(user_id)", ""],
  ] as const) {
    const altered = objects.map((object) => object.name === table ? { ...object, sql: object.sql!.replace(from, to) } : object);
    assert.match(findProblems(altered, V14_FILES).join(), new RegExp(`^Different table ${table}`), from);
  }
  assert.deepEqual(findProblems(objects.filter(({ name }) => name !== "push_subscriptions"), V14_FILES),
    ["Missing table push_subscriptions"]);
});

test("historical balances are identical before and after, for many random households", () => {
  let seed = 7;
  const random = (limit: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % limit; };
  for (let round = 0; round < 50; round++) {
    const db = database(V13_FILES);
    for (let i = 0; i < 1 + random(40); i++) {
      const deleted = random(5) === 0 ? "'t', 1" : "NULL, NULL";
      db.exec(`INSERT INTO transactions VALUES ('t${i}', 't', ${1 + random(2)}, ${1 + random(2)}, 'Shop', ${random(20001) - 7000 || 1}, ${deleted})`);
      const from = 1 + random(2);
      if (random(4) === 0) db.exec(`INSERT INTO settlements VALUES ('s${i}', 't', ${from}, ${3 - from}, ${1 + random(9000)}, 'cash', 1, 't', ${deleted})`);
    }
    const before = db.prepare(figures(V13_BALANCES)).all();
    db.exec(read(V14));
    assert.deepEqual(db.prepare(figures(BALANCES_CTE)).all(), before);
  }
});

// --- Real Wrangler migrations against temporary local databases ---

const HASH = "a".repeat(64);
const SEED = `INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2');
  INSERT INTO transactions VALUES
    ('a', '2026-01-01T00:00:00.000Z', 1, 2, 'Café 🎉', 10001, NULL, NULL),
    ('b', '2026-01-02T00:00:00.000Z', 2, 1, 'Deleted', -500, '2026-01-03T00:00:00.000Z', 1),
    ('c', '2026-01-02T00:00:00.000Z', 2, 1, 'Refund', -333, NULL, NULL);
  INSERT INTO settlements VALUES
    ('s', '2026-01-04T00:00:00.000Z', 2, 1, 3000, 'zelle', 1, '2026-01-05T00:00:00.000Z', NULL, NULL);
  INSERT INTO credentials VALUES (1, 'synthetic.one', '${"b".repeat(32)}', '${HASH}', 0, NULL, '${HASH}');
  INSERT INTO sessions VALUES ('${HASH}', 1, '2026-01-01', '2026-01-02');`;
const TABLES = ["users", "transactions", "settlements", "credentials", "sessions"];
const ALL_ROWS = TABLES.map((table) => `SELECT '${table}' AS source, json_group_array(json_object(
  ${{
    users: "'id', user_id, 'name', user_name",
    transactions: "'id', transaction_id, 'at', date_timestamp, 'by', user_id, 'paid', paid_by, 'shop', merchant, 'cents', amount_cents, 'deleted', deleted_at, 'deleter', deleted_by",
    settlements: "'id', settlement_id, 'at', date_timestamp, 'from', from_user_id, 'to', to_user_id, 'cents', amount_cents, 'how', payment_method, 'by', created_by, 'created', created_at, 'deleted', deleted_at",
    credentials: "'id', user_id, 'name', username, 'salt', password_salt, 'verifier', password_verifier, 'token', shortcut_token_hash",
    sessions: "'hash', token_hash, 'id', user_id, 'created', created_at, 'seen', last_seen_at",
  }[table]})) AS rows FROM ${table}`).join(" UNION ALL ");

test("v1.3 to v1.4 preserves every record and balance, through the real command", (t) => {
  const { state, query } = populatedDatabase(t, V13_FILES, SEED);
  const before = [query(ALL_ROWS), query(figures(V13_BALANCES))];
  const output = execFileSync(
    process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", state], { encoding: "utf8", env },
  );
  assert.match(output, /Pending migrations: 0005_splits_and_push\.sql/);
  assert.match(output, /resulting schema verified/);
  assert.deepEqual([query(ALL_ROWS), query(figures(BALANCES_CTE))], before);
  assert.deepEqual(query("SELECT DISTINCT user_1_percent FROM transactions"), [{ user_1_percent: 50 }]);
  assert.deepEqual(query("SELECT * FROM push_subscriptions"), []);
  assert.deepEqual(findProblems(query(SCHEMA_QUERY), migrationFiles()), []);
});

test("a failing v1.4 migration rolls back completely", (t) => {
  const { files, applyTestFiles, query } = populatedDatabase(t, V13_FILES, SEED);
  const before = [query(SCHEMA_QUERY), query(ALL_ROWS)];
  writeFileSync(join(files, V14), `${read(V14)}\nINSERT INTO missing_table VALUES (1);`);
  assert.notEqual(applyTestFiles().status, 0);
  assert.deepEqual([query(SCHEMA_QUERY), query(ALL_ROWS)], before);
});
