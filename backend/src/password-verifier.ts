import { fromHex, toHex } from "./crypto.ts";

const SECRET = /^[0-9a-f]{64}$/;

export class MissingSecretError extends Error {}

/** A Worker secret as an HMAC key. Refuses missing or malformed secrets instead of using a weak key. */
export async function secretKey(secret: string | undefined): Promise<CryptoKey> {
  if (!secret || !SECRET.test(secret)) throw new MissingSecretError();
  return crypto.subtle.importKey(
    "raw", fromHex(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );
}

/** What is stored in D1: useless for guessing passwords without PASSWORD_HMAC_KEY. */
export const createPasswordVerifier = async (key: CryptoKey, passwordKey: string) =>
  toHex(await crypto.subtle.sign("HMAC", key, fromHex(passwordKey)));

/** Web Crypto compares in constant time. */
export const checkPasswordKey = (key: CryptoKey, passwordKey: string, verifier: string) =>
  crypto.subtle.verify("HMAC", key, fromHex(verifier), fromHex(passwordKey));

/** The salt shown for a username that does not exist: random-looking, but always the same. */
export const fakeSalt = async (key: CryptoKey, username: string) =>
  toHex((await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(username))).slice(0, 16));
