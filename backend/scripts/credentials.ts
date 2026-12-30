// Manages dashboard passwords, Shortcut tokens and sessions.
// Usage: npm run credentials -- <command> --user <1|2> (--local | --remote) [--persist-to DIR]
// Commands: set-password, new-token, revoke-token, revoke-sessions
//
// Passwords and secrets are only accepted at a hidden prompt. Only salts and
// one-way hashes reach the wrangler command, the database or the disk.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { hashToken, randomHex } from "../src/crypto.ts";
import { derivePasswordKey, PASSWORD_ITERATIONS } from "../src/password-key.ts";
import { createPasswordVerifier, secretKey } from "../src/password-verifier.ts";
import { newShortcutToken } from "../src/shortcut-tokens.ts";

const BACKEND_DIR = join(import.meta.dirname, "..");
const COMMANDS = ["set-password", "new-token", "revoke-token", "revoke-sessions"];

export type Member = { user_id: number; user_name: string; username: string | null };

export const MEMBERS_QUERY = `SELECT users.user_id, user_name, username
  FROM users LEFT JOIN credentials ON credentials.user_id = users.user_id`;

/** Why this username cannot be used, or null. Display names are public, so they are refused. */
export function usernameProblem(username: string, members: Member[]): string | null {
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    return "Use 3 to 32 characters: lowercase letters, digits, dot, underscore or hyphen.";
  }
  return members.some(({ user_name }) => username.includes(user_name.toLowerCase()))
    ? "Do not include a household member's name: it is public."
    : null;
}

export function passwordProblem(password: string): string | null {
  const length = [...password].length;
  return length < 15 || length > 128 ? "Use 15 to 128 characters." : null;
}

// Every value below is a validated username, a user ID of 1 or 2, or hexadecimal
// text, so none of them can change the meaning of the SQL.

/** Sets the password, unlocks the account and ends its sessions. The Shortcut token is kept. */
export async function setPasswordSql(userId: number, username: string, password: string, secret: string) {
  const key = await secretKey(secret);
  const salt = randomHex(16);
  const passwordKey = await derivePasswordKey(password, { salt, iterations: PASSWORD_ITERATIONS });
  const verifier = await createPasswordVerifier(key, passwordKey);
  // The password changes first. A login that is already running then fails, so
  // no session can appear after the deletion.
  return `INSERT INTO credentials (user_id, username, password_salt, password_verifier)
      VALUES (${userId}, '${username}', '${salt}', '${verifier}')
      ON CONFLICT (user_id) DO UPDATE SET username = excluded.username,
        password_salt = excluded.password_salt, password_verifier = excluded.password_verifier,
        failed_attempts = 0, locked_until = NULL;
    ${revokeSessionsSql(userId)}`;
}

export const setTokenSql = async (userId: number, token: string | null) =>
  `UPDATE credentials SET shortcut_token_hash = ${token ? `'${await hashToken(token)}'` : "NULL"}
    WHERE user_id = ${userId} RETURNING user_id;`;

/** Also stops notifications on every device, which may be lost. */
export const revokeSessionsSql = (userId: number) => `DELETE FROM sessions WHERE user_id = ${userId};
    DELETE FROM push_subscriptions WHERE user_id = ${userId};`;

/** Asks a question in the terminal. Hidden answers are never displayed. */
async function ask(question: string, hidden = false): Promise<string> {
  const output = hidden
    ? new Writable({ write: (_chunk, _encoding, done) => done() })
    : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  // Only now: the line above turned off the terminal's own echo, so even an
  // answer pasted immediately after the question appears is not displayed.
  process.stdout.write(question);
  const answer = await new Promise<string>((answered, cancelled) => {
    terminal.on("SIGINT", () => cancelled(new Error("\nCancelled. Nothing was changed.")));
    terminal.once("line", answered);
  }).finally(() => terminal.close());
  if (hidden) process.stdout.write("\n");
  return answer;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      local: { type: "boolean", default: false },
      remote: { type: "boolean", default: false },
      user: { type: "string" },
      "persist-to": { type: "string" },
    },
  });
  const [command = ""] = positionals;
  if (positionals.length !== 1 || !COMMANDS.includes(command)) {
    throw new Error(`Pass exactly one command: ${COMMANDS.join(", ")}.`);
  }
  if (values.local === values.remote) throw new Error("Pass exactly one of --local or --remote.");
  if (values.user !== "1" && values.user !== "2") throw new Error("Pass --user 1 or --user 2.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Run this directly in a terminal: input and output must not be redirected.");
  }

  const target = [values.local ? "--local" : "--remote"];
  if (values["persist-to"]) target.push("--persist-to", resolve(values["persist-to"]));
  const execute = (sql: string): any[] => {
    try {
      const output = execFileSync(
        join(BACKEND_DIR, "node_modules/.bin/wrangler"),
        ["d1", "execute", "household-expenses-db", "--json", ...target, "--command", sql],
        {
          cwd: BACKEND_DIR,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
        },
      );
      return JSON.parse(output).at(0).results;
    } catch {
      // The original error repeats the whole command, so it is not shown.
      throw new Error(`The ${target[0]} database rejected the operation. Is it on schema v1.4? Is the username taken?`);
    }
  };

  const userId = Number(values.user);
  const members: Member[] = execute(MEMBERS_QUERY);
  const member = members.find(({ user_id }) => user_id === userId);
  if (!member) throw new Error(`User ${userId} does not exist.`);
  if (!member.username && command !== "set-password") throw new Error("This user has no account. Run set-password first.");
  console.log(`${command} for user ${userId} (${member.user_name}) in the ${target[0]!.slice(2)} database`);

  if (command === "set-password") {
    const keep = member.username ? " (Enter keeps the current one)" : "";
    const username = (await ask(`Username${keep}: `)).trim().toLowerCase() || member.username || "";
    const problem = username === member.username ? null : usernameProblem(username, members);
    if (problem) throw new Error(problem);
    const password = await ask("New password (hidden): ", true);
    const weak = passwordProblem(password);
    if (weak) throw new Error(weak);
    if (await ask("Repeat the password (hidden): ", true) !== password) throw new Error("The passwords differ.");
    const secret = (await ask("PASSWORD_HMAC_KEY of this environment (hidden): ", true)).trim();
    const sql = await setPasswordSql(userId, username, password, secret)
      .catch(() => { throw new Error("PASSWORD_HMAC_KEY must be 64 lowercase hexadecimal characters."); });
    execute(sql);
    console.log("Password saved. All sessions of this user were ended. Log in now to check it.");
  } else if (command === "new-token") {
    const token = newShortcutToken();
    if (execute(await setTokenSql(userId, token)).length !== 1) throw new Error("The token was not saved.");
    console.log(`Any earlier token has stopped working. This one is shown only once:\n\n${token}\n`);
  } else if (command === "revoke-token") {
    execute(await setTokenSql(userId, null));
    console.log("The Shortcut token was revoked.");
  } else {
    execute(revokeSessionsSql(userId));
    console.log("All sessions of this user were ended.");
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Failed.");
    process.exitCode = 1;
  }
}
