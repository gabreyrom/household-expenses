import assert from "node:assert/strict";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { test } from "node:test";
import { derivePasswordKey, PASSWORD_ITERATIONS } from "../src/password-key.ts";
import { checkPasswordKey, createPasswordVerifier, fakeSalt, secretKey } from "../src/password-verifier.ts";

const salt = "00112233445566778899aabbccddeeff";
const iterations = PASSWORD_ITERATIONS;

test("derivation is PBKDF2-HMAC-SHA256 with 600,000 iterations", async () => {
  assert.equal(PASSWORD_ITERATIONS, 600_000);
  for (const password of ["synthetic test password", "  spaces kept  ", "contraseña 🎉 数据", "x".repeat(128)]) {
    // An independent implementation: OpenSSL, through Node.
    const expected = pbkdf2Sync(password.normalize("NFKC"), Buffer.from(salt, "hex"), 600_000, 32, "sha256");
    assert.equal(await derivePasswordKey(password, { salt, iterations }), expected.toString("hex"));
  }
});

test("the same characters give the same key however a device encodes them", async () => {
  const [composed, decomposed] = ["caf\u00e9 synthetic pw", "cafe\u0301 synthetic pw"];
  assert.notEqual(composed, decomposed);
  assert.equal(
    await derivePasswordKey(composed, { salt, iterations }), await derivePasswordKey(decomposed, { salt, iterations }),
  );
});

test("the browser refuses weaker or malformed parameters", async () => {
  for (const parameters of [
    { salt, iterations: 599_999 }, { salt, iterations: 1 }, { salt, iterations: NaN },
    { salt: "", iterations }, { salt: "00", iterations }, { salt: salt.toUpperCase(), iterations },
  ]) {
    await assert.rejects(derivePasswordKey("synthetic", parameters), /Unsafe password parameters/);
  }
});

test("the verifier is an HMAC that needs the Worker secret", async () => {
  const [secret, passwordKey] = ["a".repeat(64), "b".repeat(64)];
  const key = await secretKey(secret);
  const verifier = await createPasswordVerifier(key, passwordKey);
  assert.equal(
    verifier, createHmac("sha256", Buffer.from(secret, "hex")).update(Buffer.from(passwordKey, "hex")).digest("hex"),
  );
  assert.equal(await checkPasswordKey(key, passwordKey, verifier), true);
  assert.equal(await checkPasswordKey(key, "c".repeat(64), verifier), false);
  assert.equal(await checkPasswordKey(await secretKey("d".repeat(64)), passwordKey, verifier), false);
});

test("missing or malformed secrets are refused", async () => {
  for (const secret of [undefined, "", "short", "g".repeat(64), "A".repeat(64), "a".repeat(63), "a".repeat(66)]) {
    await assert.rejects(secretKey(secret));
  }
});

test("fake salts look real, never change and differ per username", async () => {
  const key = await secretKey("a".repeat(64));
  assert.match(await fakeSalt(key, "nobody"), /^[0-9a-f]{32}$/);
  assert.equal(await fakeSalt(key, "nobody"), await fakeSalt(key, "nobody"));
  assert.notEqual(await fakeSalt(key, "nobody"), await fakeSalt(key, "nobody2"));
  assert.notEqual(await fakeSalt(key, "nobody"), await fakeSalt(await secretKey("b".repeat(64)), "nobody"));
});
