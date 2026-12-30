// Web Push without a provider or library: message encryption (RFC 8291) and
// server identification, "VAPID" (RFC 8292), with Web Crypto only.
import { fromBase64Url, toBase64Url } from "./crypto.ts";

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type VapidKeys = { publicKey: string; privateKey: string };

const CURVE = { name: "ECDH", namedCurve: "P-256" };
const DAY = 24 * 60 * 60; // seconds
const TIMEOUT = 10_000;

// The push services of Chrome, Edge, Firefox and Safari. Nothing else is ever
// contacted, so a subscription cannot make the Worker call an arbitrary address.
const HOSTS = ["fcm.googleapis.com", "jmt17.google.com", "updates.push.services.mozilla.com"];
const HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

export function isPushService(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  // The normalized address must be the text itself, so no parser can read another host from it.
  return url.href === endpoint && url.protocol === "https:" && !url.port && !url.username && !url.password &&
    !url.hash && (HOSTS.includes(url.hostname) || HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix)));
}

/** VAPID_KEYS is "<public>.<private>", from "npm run vapid-keys". Null if missing or malformed. */
export function vapidKeys(secret: string | undefined): VapidKeys | null {
  const match = secret?.match(/^(B[\w-]{86})\.([\w-]{43})$/);
  return match ? { publicKey: match[1]!, privateKey: match[2]! } : null;
}

const receiverKey = (p256dh: string) =>
  crypto.subtle.importKey("raw", fromBase64Url(p256dh), CURVE, false, []);

/** Whether the browser's key is a real point on the curve. */
export const isPublicKey = (p256dh: string) => receiverKey(p256dh).then(() => true, () => false);

const text = (value: string) => new TextEncoder().encode(value);

function join(...parts: Uint8Array[]) {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let position = 0;
  for (const part of parts) {
    joined.set(part, position);
    position += part.length;
  }
  return joined;
}

async function hkdf(secret: ArrayBuffer | Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

const newSender = () => crypto.subtle.generateKey(CURVE, true, ["deriveBits"]) as Promise<CryptoKeyPair>;

/** Only the browser that created the subscription can read the result. The last two parameters are for tests. */
export async function encrypt(
  message: string, { p256dh, auth }: Pick<PushTarget, "p256dh" | "auth">,
  salt = crypto.getRandomValues(new Uint8Array(16)), sender?: CryptoKeyPair,
) {
  sender ??= await newSender();
  const senderPublic = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey) as ArrayBuffer);
  // Cloudflare's types call this field "$public"; the real name is "public".
  const agreement = { name: "ECDH", public: await receiverKey(p256dh) } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = await crypto.subtle.deriveBits(agreement, sender.privateKey, 256);
  const secret = await hkdf(
    shared, fromBase64Url(auth), join(text("WebPush: info\0"), fromBase64Url(p256dh), senderPublic), 32,
  );
  const key = await crypto.subtle.importKey(
    "raw", await hkdf(secret, salt, text("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["encrypt"],
  );
  const iv = await hkdf(secret, salt, text("Content-Encoding: nonce\0"), 12);
  // The byte 2 marks the last, and only, record.
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, join(text(message), Uint8Array.of(2)));
  const header = join(salt, Uint8Array.of(0, 0, 16, 0, senderPublic.length), senderPublic); // records of 4096 bytes
  return join(header, new Uint8Array(encrypted));
}

async function createToken(audience: string, subject: string, { publicKey, privateKey }: VapidKeys) {
  const point = fromBase64Url(publicKey);
  const key = await crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256", d: privateKey,
    x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33)),
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (value: object) => toBase64Url(text(JSON.stringify(value)));
  const claims = { aud: audience, sub: subject, exp: Math.floor(Date.now() / 1000) + DAY / 2 };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, text(unsigned));
  return `${unsigned}.${toBase64Url(signature)}`;
}

// Apple asks servers not to create a new token more than once an hour.
const tokens = new Map<string, { token: string; until: number }>();

async function tokenFor(audience: string, subject: string, keys: VapidKeys) {
  const id = `${audience} ${subject} ${keys.publicKey}`;
  const known = tokens.get(id);
  if (known && known.until > Date.now()) return known.token;
  const token = await createToken(audience, subject, keys);
  tokens.set(id, { token, until: Date.now() + (DAY / 4) * 1000 });
  return token;
}

/** "gone" means that the subscription will never work again. */
export async function sendPush(
  target: PushTarget, message: string, keys: VapidKeys, subject: string,
): Promise<"sent" | "gone" | "failed"> {
  if (!isPushService(target.endpoint)) return "failed";
  const token = await tokenFor(new URL(target.endpoint).origin, subject, keys);
  const response = await fetch(target.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${token}, k=${keys.publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(DAY),
      Urgency: "high",
    },
    body: await encrypt(message, target),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  await response.body?.cancel();
  if (response.status === 404 || response.status === 410) return "gone";
  return response.ok ? "sent" : "failed";
}
