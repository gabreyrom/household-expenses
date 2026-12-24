import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Member, MEMBERS_QUERY, passwordProblem, revokeSessionsSql, setPasswordSql, setTokenSql, usernameProblem,
} from "../scripts/credentials.ts";
import { derivePasswordKey } from "../src/password-key.ts";
import { newShortcutToken } from "../src/shortcut-tokens.ts";
import { attempts, bearer, cookie, me, request, SAME_ORIGIN, SECRETS } from "./auth-helpers.ts";
import { assertFailure, DB, newBody } from "./helpers.ts";

/** Runs the script's SQL as Wrangler does: all statements in one batch. */
const run = async (sql: string) =>
  DB.batch(sql.split(";").filter((part) => part.trim()).map((part) => DB.prepare(part)));

const provision = async (userId: number, username: string, password: string) =>
  run(await setPasswordSql(userId, username, password, SECRETS.PASSWORD_HMAC_KEY));

/** What the browser does: ask for the salt, derive, log in. */
async function browserLogin(username: string, password: string) {
  const start = await request("POST", "/auth/login/start", { headers: SAME_ORIGIN, body: { username } });
  const password_key = await derivePasswordKey(password, start.json.data);
  const result = await request("POST", "/auth/login", { headers: SAME_ORIGIN, body: { username, password_key } });
  return { result, token: result.headers.get("Set-Cookie")?.slice(15, 79) ?? "" };
}

test("a provisioned password works through the browser flow", async () => {
  await DB.prepare("DELETE FROM credentials").run();
  await provision(1, "synthetic.new", "contraseña sintética 🎉");
  const { result, token } = await browserLogin("synthetic.new", "contraseña sintética 🎉");
  assert.equal(result.status, 200);
  assert.equal((await me(token)).json.data.user_id, 1);
  assertFailure((await browserLogin("synthetic.new", "contraseña sintetica 🎉")).result, 401, "LOGIN_FAILED");
});

test("a reset ends that user's sessions, unlocks, and keeps the token and the other user", async () => {
  await provision(1, "synthetic.a", "synthetic first password");
  await provision(2, "synthetic.b", "synthetic other password");
  const token = newShortcutToken();
  await run(await setTokenSql(1, token));
  const [phone, laptop, other] = [
    await browserLogin("synthetic.a", "synthetic first password"),
    await browserLogin("synthetic.a", "synthetic first password"),
    await browserLogin("synthetic.b", "synthetic other password"),
  ].map((login) => login.token);
  await DB.prepare("UPDATE credentials SET failed_attempts = 9, locked_until = '2999' WHERE user_id = 1").run();
  const salts = async () => (await DB.prepare("SELECT password_salt FROM credentials ORDER BY user_id").all<any>()).results;
  const before = await salts();

  await provision(1, "synthetic.renamed", "synthetic second password");
  assertFailure(await me(phone!), 401, "UNAUTHORIZED");
  assertFailure(await me(laptop!), 401, "UNAUTHORIZED");
  assert.equal((await me(other!)).status, 200);
  assert.deepEqual(await attempts(1), { failed_attempts: 0, locked_until: null });
  assert.equal((await browserLogin("synthetic.renamed", "synthetic second password")).result.status, 200);
  assertFailure((await browserLogin("synthetic.renamed", "synthetic first password")).result, 401, "LOGIN_FAILED");
  assertFailure((await browserLogin("synthetic.a", "synthetic second password")).result, 401, "LOGIN_FAILED");
  assert.equal((await request("POST", "/transactions", { headers: bearer(token), body: newBody() })).status, 201);
  const after = await salts();
  assert.notEqual(after[0].password_salt, before[0].password_salt);
  assert.notEqual(after[0].password_salt, after[1].password_salt);
  assert.equal(after[1].password_salt, before[1].password_salt);
});

test("tokens and sessions can be revoked separately", async () => {
  await provision(1, "synthetic.a", "synthetic first password");
  const { token: session } = await browserLogin("synthetic.a", "synthetic first password");
  const shortcut = newShortcutToken();
  assert.equal((await run(await setTokenSql(1, shortcut)))[0]!.results.length, 1);
  const register = () => request("POST", "/transactions", { headers: bearer(shortcut), body: newBody() });

  await run(revokeSessionsSql(1));
  assertFailure(await request("GET", "/balances", { headers: cookie(session) }), 401, "UNAUTHORIZED");
  assert.equal((await register()).status, 201);
  await run(await setTokenSql(1, null));
  assertFailure(await register(), 401, "UNAUTHORIZED");
  assert.equal((await browserLogin("synthetic.a", "synthetic first password")).result.status, 200);
});

test("the generated SQL never contains the password, derived key, secret or token", async () => {
  const [password, token] = ["synthetic secret password", newShortcutToken()];
  const sql = await setPasswordSql(1, "synthetic.a", password, SECRETS.PASSWORD_HMAC_KEY) + await setTokenSql(1, token);
  const salt = sql.match(/'([0-9a-f]{32})'/)![1]!;
  const passwordKey = await derivePasswordKey(password, { salt, iterations: 600_000 });
  for (const secret of [password, passwordKey, SECRETS.PASSWORD_HMAC_KEY, token, token.slice(4)]) {
    assert.ok(!sql.includes(secret));
  }
});

test("weak passwords, bad secrets and guessable usernames are refused", async () => {
  assert.equal(passwordProblem("x".repeat(15)), null);
  assert.equal(passwordProblem("🎉".repeat(15)), null);
  for (const password of ["", "x".repeat(14), "🎉".repeat(14), "x".repeat(129)]) assert.ok(passwordProblem(password));
  await assert.rejects(setPasswordSql(1, "synthetic.a", "synthetic first password", "not hex"));

  const { results: members } = await DB.prepare(MEMBERS_QUERY).all<Member>();
  assert.deepEqual(members.map(({ user_id, username }) => [user_id, username]), [[1, "synthetic.1"], [2, "synthetic.2"]]);
  assert.equal(usernameProblem("blue-heron.42", members), null);
  for (const username of ["", "ab", "x".repeat(33), "has space", "quote'", "UPPER", "test-user-1", "my.test-user-2"]) {
    assert.ok(usernameProblem(username, members), username);
  }
});

test("the script refuses unclear targets, arguments and redirected input", () => {
  for (const [args, message] of [
    [["set-password", "--user", "1"], /--local or --remote/],
    [["set-password", "--user", "1", "--local", "--remote"], /--local or --remote/],
    [["set-password", "--local"], /--user 1/], [["set-password", "--local", "--user", "3"], /--user 1/],
    [["unknown", "--local", "--user", "1"], /exactly one command/],
    [["set-password", "a-password", "--local", "--user", "1"], /exactly one command/],
    [["set-password", "--password", "x", "--local", "--user", "1"], /Unknown option/],
    [["new-token", "--local", "--user", "1"], /directly in a terminal/], // stdin is not a terminal here
  ] as const) {
    const result = spawnSync(process.execPath, ["scripts/credentials.ts", ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

const EXPECT = "/usr/bin/expect"; // part of macOS; provides a real terminal

test("in a real terminal, hidden answers are never displayed", { skip: !existsSync(EXPECT) }, (t) => {
  const state = mkdtempSync(join(tmpdir(), "household-test-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const env = { ...process.env, CI: "1" };
  const wrangler = (...args: string[]) => JSON.parse(execFileSync("node_modules/.bin/wrangler", [
    "d1", "execute", "household-expenses-db", "--local", "--persist-to", state, "--json", "--command", ...args,
  ], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] })).at(-1).results;
  execFileSync(process.execPath, ["scripts/migrate.ts", "--local", "--persist-to", state], { env, stdio: "ignore" });
  wrangler("INSERT INTO users VALUES (1, 'test-user-1'), (2, 'test-user-2')");

  const run = (command: string, answers: [question: string, answer: string][] = []) => {
    const dialog = answers.map(([question, answer]) => `expect "${question}"; send "${answer}\\r"`).join("\n");
    const result = spawnSync(EXPECT, ["-c", `set timeout 30
      spawn ${process.execPath} scripts/credentials.ts ${command} --user 1 --local --persist-to ${state}
      ${dialog}
      expect eof`], { encoding: "utf8", env });
    return result.stdout;
  };
  const [password, secret] = ["synthetic terminal password", "ab".repeat(32)];
  const output = run("set-password", [
    ["Username", "blue-heron"], ["New password", password], ["Repeat", password], ["PASSWORD_HMAC_KEY", secret],
  ]);
  assert.match(output, /Password saved/);
  assert.ok(!output.includes(password) && !output.includes(secret), "a hidden answer was displayed");

  const token = run("new-token").match(/hhx_[0-9a-f]{64}/g)!;
  assert.equal(token.length, 1);
  const [stored] = wrangler("SELECT * FROM credentials");
  assert.equal(stored.username, "blue-heron");
  assert.match(stored.shortcut_token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(stored).includes(token[0]!.slice(4)));
  assert.match(run("revoke-token"), /revoked/);
  assert.equal(wrangler("SELECT * FROM credentials")[0].shortcut_token_hash, null);
  assert.match(run("revoke-sessions"), /sessions of this user were ended/);
});
