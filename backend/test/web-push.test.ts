import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fromBase64Url, toBase64Url } from "../src/crypto.ts";
import { encrypt, isPublicKey, isPushService, sendPush, vapidKeys } from "../src/web-push.ts";
import { capturePushes, newDevice, VAPID_KEYS, vapidPublicKey } from "./push-helpers.ts";

test("encryption produces exactly the example of RFC 8291, section 5", async () => {
  const d = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
  const publicKey = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
  const point = fromBase64Url(publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33)) };
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const sender = {
    publicKey: await crypto.subtle.importKey("jwk", jwk, curve, true, []),
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d }, curve, true, ["deriveBits"]),
  };
  const result = await encrypt("When I grow up, I want to be a watermelon", {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  }, fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw"), sender);
  assert.equal(toBase64Url(result),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("each message uses new keys, and only the receiver can read it", async () => {
  const [device, other] = [await newDevice(), await newDevice()];
  const { p256dh, auth } = device.subscription.keys;
  const [a, b] = [await encrypt("Café 🎉", { p256dh, auth }), await encrypt("Café 🎉", { p256dh, auth })];
  assert.notDeepEqual(a.slice(0, 86), b.slice(0, 86));
  assert.equal(await device.read(a), "Café 🎉");
  await assert.rejects(other.read(a));
});

test("a message carries a valid VAPID token, reused for the same push service", async (t) => {
  const sent = capturePushes(t);
  const { endpoint, subscription: { keys } } = await newDevice();
  const target = { endpoint, ...keys };
  for (let i = 0; i < 2; i++) {
    assert.equal(await sendPush(target, "x", vapidKeys(VAPID_KEYS)!, "https://household.example"), "sent");
  }
  const [first, second] = sent;
  assert.equal(first!.url, endpoint);
  assert.equal(first!.redirect, "manual");
  assert.equal(first!.headers.get("Content-Encoding"), "aes128gcm");
  assert.equal(first!.headers.get("TTL"), "86400");
  assert.equal(first!.headers.get("Authorization"), second!.headers.get("Authorization"));
  const [, token, key] = first!.headers.get("Authorization")!.match(/^vapid t=([^,]+), k=(.+)$/)!;
  assert.equal(key, VAPID_KEYS.split(".")[0]);
  const [head, claims, signature] = token!.split(".") as [string, string, string];
  assert.ok(await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, vapidPublicKey, fromBase64Url(signature), Buffer.from(`${head}.${claims}`)));
  const { aud, sub, exp } = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.deepEqual([aud, sub], ["https://web.push.apple.com", "https://household.example"]);
  const hours = (exp - Date.now() / 1000) / 3600;
  assert.ok(hours > 6 && hours < 24, String(hours));
});

test("answers of the push service decide whether a subscription is kept", async (t) => {
  let status = 0;
  capturePushes(t, () => new Response(null, { status }));
  const { endpoint, subscription: { keys } } = await newDevice();
  for (const [code, result] of [[201, "sent"], [404, "gone"], [410, "gone"], [403, "failed"], [429, "failed"], [500, "failed"], [302, "failed"]] as const) {
    status = code;
    assert.equal(await sendPush({ endpoint, ...keys }, "x", vapidKeys(VAPID_KEYS)!, "https://a.example"), result, String(code));
  }
});

test("only real push services are ever contacted", async (t) => {
  const sent = capturePushes(t);
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def", "https://web.push.apple.com/QGk",
    "https://updates.push.services.mozilla.com/wpush/v2/abc", "https://wns2-by3p.notify.windows.com/w/?token=a%2b",
  ]) assert.ok(isPushService(endpoint), endpoint);
  const { subscription: { keys } } = await newDevice();
  for (const endpoint of [
    "", "x", "http://fcm.googleapis.com/a", "https://localhost/a", "https://169.254.169.254/a", "https://evil.example/a",
    "https://fcm.googleapis.com.evil.example/a", "https://evilpush.apple.com/a", "https://push.apple.com/a",
    "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com@evil.example/a", "https://a:b@fcm.googleapis.com/a",
    "https://fcm.googleapis.com:8443/a", "https://evil.example#.push.apple.com", "https://web.push.apple.com/a#b",
    "https://evil.example\\.push.apple.com/a", " https://web.push.apple.com/a", "file:///etc/passwd",
  ]) {
    assert.equal(isPushService(endpoint), false, endpoint);
    assert.equal(await sendPush({ endpoint, ...keys }, "x", vapidKeys(VAPID_KEYS)!, "https://a.example"), "failed");
  }
  assert.equal(sent.length, 0);
});

test("missing or malformed keys are recognized, and the generator makes valid ones", async () => {
  for (const secret of [undefined, "", "x", VAPID_KEYS.slice(1), `${VAPID_KEYS}x`, VAPID_KEYS.replace(".", "")]) {
    assert.equal(vapidKeys(secret), null);
  }
  const [one, two] = [0, 1].map(() => execFileSync(process.execPath, ["scripts/vapid-keys.ts"], { encoding: "utf8" }));
  assert.notEqual(one, two);
  const keys = vapidKeys(one)!;
  assert.ok(await isPublicKey(keys.publicKey));
  assert.equal(await isPublicKey(`B${"A".repeat(86)}`), false); // well formed, but not on the curve
  const point = fromBase64Url(keys.publicKey);
  await crypto.subtle.importKey("jwk", { // rejects a private key that does not match the public one
    kty: "EC", crv: "P-256", d: keys.privateKey, x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33)),
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
});
