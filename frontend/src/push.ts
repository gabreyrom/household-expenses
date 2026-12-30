import { fromBase64Url } from "../../backend/src/crypto.ts";
import { api, SessionEnded } from "./api.ts";

/** What notifications are on this device, for the signed-in person. */
export type PushStatus = "on" | "off" | "blocked" | "unsupported";

const WORKER = "/sw.js";

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const withoutPermission = (): PushStatus => (Notification.permission === "denied" ? "blocked" : "off");

// One at a time, so a slow check can never undo a later choice.
let last: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const result = last.then(work);
  last = result.catch(() => {});
  return result;
}

async function localSubscription() {
  if (!supported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/**
 * Asks the server whether this device's subscription belongs to the signed-in
 * person, and drops it if not. Someone who never turned notifications on has no
 * service worker, so nothing is sent.
 */
export const syncPush = () => inOrder(async (): Promise<PushStatus> => {
  if (!supported()) return "unsupported";
  if (!(await navigator.serviceWorker.getRegistration())) return withoutPermission();
  const subscription = await localSubscription();
  const usable = Notification.permission === "granted" ? subscription : null;
  const { enabled } = await api("POST", "/push/subscriptions/sync", { endpoint: usable?.endpoint ?? null });
  if (enabled) return "on";
  await subscription?.unsubscribe();
  return withoutPermission();
});

/** The security policy only lets a named policy choose which script a service worker runs. */
function workerAddress(): string {
  const { trustedTypes } = window as {
    trustedTypes?: { createPolicy(name: string, rules: { createScriptURL(): string }): { createScriptURL(url: string): string } };
  };
  return trustedTypes?.createPolicy("service-worker", { createScriptURL: () => WORKER }).createScriptURL(WORKER) ?? WORKER;
}
let address: string | undefined;

/** Must be called directly by a tap or click: browsers only then show the permission prompt. */
export function enablePush(publicKey: string): Promise<PushStatus> {
  const permission = Notification.requestPermission();
  return inOrder(async () => {
    if (await permission !== "granted") return withoutPermission();
    await navigator.serviceWorker.register(address ??= workerAddress());
    const { pushManager } = await navigator.serviceWorker.ready;
    await (await pushManager.getSubscription())?.unsubscribe(); // it may use an earlier key
    const subscription = await pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey),
    });
    const { endpoint, keys } = subscription.toJSON();
    try {
      await api("POST", "/push/subscriptions", { endpoint, keys: { p256dh: keys?.p256dh, auth: keys?.auth } });
    } catch (error) {
      await subscription.unsubscribe();
      throw error;
    }
    return "on";
  });
}

export const disablePush = () => inOrder(async (): Promise<PushStatus> => {
  const subscription = await localSubscription();
  try {
    await api("DELETE", "/push/subscriptions", { endpoint: subscription?.endpoint ?? null });
  } catch (error) {
    // Without the browser's subscription nothing can arrive, whatever the server still has.
    if (error instanceof SessionEnded || !(await subscription?.unsubscribe())) throw error;
    return "off";
  }
  await subscription?.unsubscribe();
  return "off";
});

/** After signing out. The server has already forgotten this device; this makes the browser do so too. */
export const forgetDevice = async () => {
  await (await localSubscription())?.unsubscribe();
};
