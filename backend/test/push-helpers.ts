import type { TestContext } from "node:test";
import { toBase64Url } from "../src/crypto.ts";
import { cookie, request } from "./auth-helpers.ts";
import { DB } from "./helpers.ts";

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
export const vapidPublicKey = pair.publicKey;
const publicText = toBase64Url(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
export const VAPID_KEYS = `${publicText}.${((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d}`;

export type Device = Awaited<ReturnType<typeof newDevice>>;

/** A synthetic browser: it has real keys, so it can read what it receives. */
export async function newDevice(endpoint = `https://web.push.apple.com/${crypto.randomUUID()}`) {
  const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const receiver = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const subscription = { endpoint, keys: { p256dh: toBase64Url(receiver), auth: toBase64Url(auth) } };
  return { endpoint, subscription, read: (body: Uint8Array) => decrypt(body, keys.privateKey, receiver, auth) };
}

/** RFC 8291 from the receiving side, written separately from the code under test. */
export async function decrypt(body: Uint8Array, privateKey: CryptoKey, receiver: Uint8Array, auth: Uint8Array) {
  const [salt, sender, encrypted] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
  const senderKey = await crypto.subtle.importKey("raw", sender, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: senderKey } as any, privateKey, 256);
  const hkdf = async (secret: ArrayBuffer, salt: Uint8Array, info: Uint8Array, length: number) =>
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]), length * 8,
    );
  const secret = await hkdf(shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), receiver, sender]), 32);
  const key = await crypto.subtle.importKey(
    "raw", await hkdf(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["decrypt"],
  );
  const iv = await hkdf(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const plain = Buffer.from(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, encrypted));
  if (plain.at(-1) !== 2) throw new Error("Missing record delimiter");
  return plain.subarray(0, -1).toString();
}

export type Sent = { url: string; headers: Headers; body: Uint8Array; redirect?: string };

/** Replaces the network. Nothing in these tests can reach a real push service. */
export function capturePushes(t: TestContext, answer: (url: string) => Response | Promise<Response> = () => new Response(null, { status: 201 })) {
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: new Uint8Array(init.body), redirect: init.redirect });
    return answer(String(url));
  });
  return sent;
}

export const env = { VAPID_KEYS };
export const as = (token: string) => (method: string, path: string, body?: unknown, extra: object = {}) =>
  request(method, path, { headers: cookie(token), body, env: { ...env, ...extra } });
export const subscriptions = async () =>
  (await DB.prepare("SELECT * FROM push_subscriptions ORDER BY created_at, endpoint").all<any>()).results;
