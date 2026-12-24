// Runs in the browser, in Node and in Workers: it uses only Web Crypto and
// imports nothing, so the future login page can import this file directly.

export const PASSWORD_ITERATIONS = 600_000; // OWASP minimum for PBKDF2-HMAC-SHA256

/**
 * Derives the credential that is sent to POST /auth/login instead of the password.
 * Treat the result exactly like the password: never store or log it.
 */
export async function derivePasswordKey(
  password: string,
  { salt, iterations }: { salt: string; iterations: number },
): Promise<string> {
  // A tampered response must not be able to request a weaker or trivial derivation.
  if (!(iterations >= PASSWORD_ITERATIONS) || !/^[0-9a-f]{32}$/.test(salt)) {
    throw new Error("Unsafe password parameters");
  }
  // The same characters can be typed as different bytes on different devices.
  const bytes = new TextEncoder().encode(password.normalize("NFKC"));
  const key = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: Uint8Array.from(salt.match(/../g)!, (pair) => parseInt(pair, 16)),
      iterations,
    },
    key,
    256,
  );
  return Array.from(new Uint8Array(derived), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
