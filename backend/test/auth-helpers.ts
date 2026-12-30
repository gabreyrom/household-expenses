import { beforeEach } from "node:test";
import { hashToken } from "../src/crypto.ts";
import app from "../src/index.ts";
import { derivePasswordKey, PASSWORD_ITERATIONS } from "../src/password-key.ts";
import { createPasswordVerifier, secretKey } from "../src/password-verifier.ts";
import { newShortcutToken } from "../src/shortcut-tokens.ts";
import { DB, executionContext } from "./helpers.ts";

export { app };

export const SECRETS = { PASSWORD_HMAC_KEY: "5".repeat(64), LOGIN_SALT_KEY: "6".repeat(64) };
const LOGIN_RATE_LIMITER = { limit: async () => ({ success: true }) };
const PUSH_RATE_LIMITER = LOGIN_RATE_LIMITER;

// Synthetic accounts. The salt and verifier are placeholders until a test sets a password.
beforeEach(async () => {
  await DB.batch([
    DB.prepare("DELETE FROM sessions"),
    DB.prepare("DELETE FROM credentials"),
    ...[1, 2].map((id) =>
      DB.prepare("INSERT INTO credentials (user_id, username, password_salt, password_verifier) VALUES (?, ?, ?, ?)")
        .bind(id, `synthetic.${id}`, String(id).repeat(32), String(id).repeat(64))),
  ]);
});

export async function request(
  method: string, path: string,
  { headers = {}, body, env = {} }: { headers?: Record<string, string>; body?: unknown; env?: object } = {},
) {
  const { context, finished } = executionContext();
  const response = await app.request(
    path,
    { method, headers, ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }) },
    { DB, ...SECRETS, LOGIN_RATE_LIMITER, PUSH_RATE_LIMITER, ...env }, context,
  );
  await finished();
  return { status: response.status, json: (await response.json()) as any, headers: response.headers };
}

export const setToken = async (userId: number, token: string | null) =>
  DB.prepare("UPDATE credentials SET shortcut_token_hash = ? WHERE user_id = ?")
    .bind(token && await hashToken(token), userId).run();

export async function issueToken(userId: number) {
  const token = newShortcutToken();
  await setToken(userId, token);
  return token;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// --- Dashboard ---

export const SAME_ORIGIN = { "Sec-Fetch-Site": "same-origin", Origin: "http://localhost" };
export const PASSWORDS: Record<number, string> = { 1: "synthetic password one", 2: "synthetic password two" };
export const username = (userId: number) => `synthetic.${userId}`;

const derived = new Map<string, Promise<string>>(); // 600,000 iterations, so once per password and salt
export function passwordKey(password: string, salt: string) {
  const id = `${salt} ${password}`;
  if (!derived.has(id)) derived.set(id, derivePasswordKey(password, { salt, iterations: PASSWORD_ITERATIONS }));
  return derived.get(id)!;
}

export const verifierFor = async (userId: number, password: string) =>
  createPasswordVerifier(
    await secretKey(SECRETS.PASSWORD_HMAC_KEY), await passwordKey(password, String(userId).repeat(32)),
  );

/** Stores the synthetic password of both users. */
export async function setPasswords() {
  for (const id of [1, 2]) {
    await DB.prepare("UPDATE credentials SET password_verifier = ? WHERE user_id = ?")
      .bind(await verifierFor(id, PASSWORDS[id]!), id).run();
  }
}

type Options = { headers?: Record<string, string>; env?: object };

/** Only the second login request, with the key that this account's salt produces. */
export const tryLogin = async (userId: number, password = PASSWORDS[userId]!, { headers, env }: Options = {}) =>
  request("POST", "/auth/login", {
    headers: { ...SAME_ORIGIN, ...headers }, env,
    body: { username: username(userId), password_key: await passwordKey(password, String(userId).repeat(32)) },
  });

/** Logs in and returns the token from the cookie. */
export async function login(userId: number) {
  const result = await tryLogin(userId);
  if (result.status !== 200) throw new Error(`Login failed: ${JSON.stringify(result.json)}`);
  return result.headers.get("Set-Cookie")!.match(/^__Host-session=([0-9a-f]{64});/)![1]!;
}

export const cookie = (token: string) => ({ ...SAME_ORIGIN, Cookie: `__Host-session=${token}` });

export const me = (token: string) => request("GET", "/auth/me", { headers: cookie(token) });

export const attempts = (userId: number) =>
  DB.prepare("SELECT failed_attempts, locked_until FROM credentials WHERE user_id = ?")
    .bind(userId).first<{ failed_attempts: number; locked_until: string | null }>();
